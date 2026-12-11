import { timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import process from "node:process";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

import Negotiator from "negotiator";
import sirv from "sirv";

const reservedPathPrefixes = [
  "/__internal",
  "/api/agent",
  "/assets",
  "/brand",
  "/collaboration",
  "/healthz",
  "/internal",
  "/install",
  "/readyz",
  "/v0",
];
const supportedContentEncodings = ["br", "gzip", "identity"];
const readyProbeTimeoutMs = 2_000;

// Compatibility redirects for open Web tabs that still request retired
// /agent-avatars/<figure>.svg or .webp paths. The 24 animal names map to the
// music characters TeamHub migration 00922 moved them to, and the 135 names
// retired by migration 00916 reach those through their animal, so cached
// clients never hit 404s.
const curatedAnimalTargets = new Map(
  `
    panther:band_04 pelican:note_03 chameleon:note_11 dandelion:note_16
    hermit_crab:note_27 polar_bear:note_18 giraffe:band_14 fox:beat_27
    stingray:note_20 kiwi:beat_04 lavender:beat_06 moose:beat_21 axolotl:beat_03
    crane:note_14 narwhal:band_25 cotton_boll:note_21 octopus:note_08
    pitcher_plant:beat_01 zebra:note_13 whale:band_06 broccoli:note_01
    meerkat:band_21 starfish:band_03 frog:note_04
  `
    .trim()
    .split(/\s+/)
    .map((entry) => entry.split(":")),
);
const legacyAgentAvatarTargets = new Map([
  ...curatedAnimalTargets,
  ...`
    cat:panther rabbit:cotton_boll penguin:pelican otter:meerkat elephant:polar_bear
    owl:kiwi hedgehog:kiwi deer:moose raccoon:fox bear:polar_bear
    duck:pelican tiger:panther koala:polar_bear seal:narwhal sheep:cotton_boll
    turtle:frog panda:polar_bear squirrel:fox toucan:pelican horse:zebra
    crocodile:chameleon flamingo:crane lion:panther crab:hermit_crab bat:panther
    camel:giraffe bee:dandelion beaver:meerkat snail:hermit_crab rhino:moose
    kangaroo:giraffe dolphin:narwhal goat:moose gorilla:polar_bear sloth:polar_bear
    swan:crane boar:moose wombat:polar_bear hamster:meerkat butterfly:dandelion
    ostrich:crane seahorse:axolotl swordfish:narwhal manta_ray:stingray ferret:meerkat
    capybara:polar_bear monkey:meerkat cardinal:kiwi woodpecker:pelican heron:crane
    cheetah:panther mole:kiwi piranha:whale scorpion:hermit_crab platypus:pelican
    rooster:kiwi anteater:meerkat tapir:moose wolf:fox snake:chameleon
    eagle:crane lynx:panther hippo:polar_bear turkey:kiwi lemur:meerkat
    ibex:moose hyena:fox skunk:meerkat shark:whale mantis:chameleon
    porcupine:kiwi armadillo:hermit_crab llama:giraffe bison:moose peacock:crane
    puffin:pelican badger:meerkat manatee:whale red_panda:fox guinea_pig:meerkat
    okapi:giraffe vulture:crane flying_fish:stingray lobster:hermit_crab iguana:chameleon
    puma:panther mouse:meerkat walrus:narwhal quokka:meerkat yak:moose
    donkey:zebra aardvark:meerkat kingfisher:pelican cockatoo:pelican opossum:meerkat
    chinchilla:cotton_boll quail:kiwi ibis:crane tarantula:octopus eel:stingray
    prairie_dog:meerkat bulldog:fox goldfish:starfish groundhog:meerkat stork:crane
    cuttlefish:octopus dragonfly:lavender cicada:lavender hummingbird:dandelion stag_beetle:hermit_crab
    pigeon:kiwi magpie:crane ant:pitcher_plant caterpillar:broccoli grasshopper:broccoli
    clam:hermit_crab echidna:kiwi dodo:kiwi pufferfish:starfish weasel:meerkat
    cassowary:crane hammerhead:stingray mink:meerkat ladybug:pitcher_plant anglerfish:octopus
    pronghorn:moose hornbill:pelican wolverine:meerkat gazelle:giraffe secretary_bird:crane
    shoebill:pelican sawfish:narwhal frilled_lizard:chameleon tarsier:meerkat numbat:meerkat
  `
    .trim()
    .split(/\s+/)
    .map((entry) => {
      const [figure, animal] = entry.split(":");
      return [figure, curatedAnimalTargets.get(animal)];
    }),
]);

function resolveLegacyAgentAvatar(pathname) {
  const match = /^\/agent-avatars\/([a-z_]+)\.(?:svg|webp)$/.exec(pathname);
  if (!match) return null;
  const target = legacyAgentAvatarTargets.get(match[1]);
  return target ? `/agent-avatars/${target}.svg` : null;
}

function canonicalPath(target) {
  const resolved = resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isLoopbackAddress(address = "") {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
}

function tokenMatches(expected, actual) {
  if (!expected || typeof actual !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function readJsonBody(request, maxBytes = 16 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    request.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectBody(new Error("Payload too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        rejectBody(error);
      }
    });
    request.on("error", rejectBody);
  });
}

function makeSirvHandler(staticRoot) {
  return sirv(staticRoot, {
    brotli: true,
    // sirv's ETag is W/"size-mtime", and the packaged source unpacks every
    // file at the epoch: two releases' index.html of one size share it, so
    // revalidation kept answering 304 with the older page and its assets.
    // Without one, every revalidation sends the current file; fingerprinted
    // assets are immutable and never revalidate.
    etag: false,
    extensions: [],
    gzip: true,
    setHeaders(response, pathname) {
      if (pathname.startsWith("/assets/")) {
        response.setHeader("access-control-allow-origin", "*");
      }
      response.setHeader("cache-control", cacheControlFor(pathname));
    },
  });
}

export function createStaticHost({
  root = process.env.LINGER_WEB_ROOT,
  controlToken = process.env.LINGER_WEB_CONTROL_TOKEN,
  allowedStaticRoot = process.env.LINGER_ALLOWED_WEB_ROOT,
  artifactId = process.env.LINGER_WEB_ARTIFACT_ID,
  teamHubBaseUrl,
} = {}) {
  let activeRoot = resolve(
    root || fileURLToPath(new URL("./dist", import.meta.url)),
  );
  let activeArtifactId = artifactId || "initial";
  let serveFiles = makeSirvHandler(activeRoot);

  return async function staticHost(request, response) {
    let pathname;
    try {
      pathname = decodeURI(
        new URL(request.url ?? "/", "http://localhost").pathname,
      );
    } catch {
      respondNotFound(response);
      return;
    }
    setBrowserSecurityHeaders(response, pathname);

    // V2 zero-downtime Web bundle hot-swap endpoint (loopback + constant-time token).
    if (pathname === "/__internal/reload-static" && request.method === "POST") {
      if (!controlToken) {
        respondNotFound(response);
        return;
      }
      const remote = request.socket?.remoteAddress ?? "";
      if (remote && !isLoopbackAddress(remote)) {
        response.statusCode = 403;
        response.end(JSON.stringify({ ok: false, error: "forbidden" }));
        return;
      }
      const provided = request.headers["x-linger-control-token"];
      if (
        !tokenMatches(
          controlToken,
          Array.isArray(provided) ? provided[0] : provided,
        )
      ) {
        response.statusCode = 401;
        response.setHeader("content-type", "application/json; charset=utf-8");
        response.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      let body;
      try {
        body = await readJsonBody(request);
      } catch {
        response.statusCode = 400;
        response.setHeader("content-type", "application/json; charset=utf-8");
        response.end(JSON.stringify({ ok: false, error: "invalid_json" }));
        return;
      }
      if (!body || typeof body.root !== "string" || body.root.length === 0) {
        response.statusCode = 400;
        response.setHeader("content-type", "application/json; charset=utf-8");
        response.end(JSON.stringify({ ok: false, error: "missing_root" }));
        return;
      }
      const nextRoot = canonicalPath(body.root);
      if (!allowedStaticRoot) {
        response.statusCode = 403;
        response.setHeader("content-type", "application/json; charset=utf-8");
        response.end(
          JSON.stringify({ ok: false, error: "allowed_root_not_configured" }),
        );
        return;
      }
      const base = canonicalPath(allowedStaticRoot);
      const rel = relative(base, nextRoot);
      if (
        rel.startsWith("..") ||
        isAbsolute(rel) ||
        rel === "" ||
        nextRoot === base
      ) {
        response.statusCode = 403;
        response.setHeader("content-type", "application/json; charset=utf-8");
        response.end(
          JSON.stringify({ ok: false, error: "root_outside_allowed_dir" }),
        );
        return;
      }
      if (!existsSync(resolve(nextRoot, "index.html"))) {
        response.statusCode = 400;
        response.setHeader("content-type", "application/json; charset=utf-8");
        response.end(
          JSON.stringify({ ok: false, error: "missing_index_html" }),
        );
        return;
      }
      serveFiles = makeSirvHandler(nextRoot);
      activeRoot = nextRoot;
      activeArtifactId =
        typeof body.artifactId === "string" && body.artifactId.length > 0
          ? body.artifactId
          : activeArtifactId;
      response.statusCode = 200;
      response.setHeader("cache-control", "no-store");
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(
        JSON.stringify({
          ok: true,
          root: activeRoot,
          artifactId: activeArtifactId,
        }),
      );
      return;
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      respondNotFound(response);
      return;
    }

    if (pathname === "/healthz") {
      const body = JSON.stringify({
        ok: true,
        service: "linger-web",
        artifactId: activeArtifactId,
      });

      response.statusCode = 200;
      response.setHeader("cache-control", "no-store");
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(request.method === "HEAD" ? undefined : body);
      return;
    }

    if (pathname === "/readyz") {
      const result = teamHubBaseUrl
        ? await probeTeamHubHealth(teamHubBaseUrl, response)
        : { statusCode: 200, body: { ok: true, service: "linger-web" } };
      if (response.destroyed || response.writableEnded) return;
      response.statusCode = result.statusCode;
      response.setHeader("cache-control", "no-store");
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(
        request.method === "HEAD" ? undefined : JSON.stringify(result.body),
      );
      return;
    }

    const legacyAvatarTarget = resolveLegacyAgentAvatar(pathname);
    if (legacyAvatarTarget) {
      response.statusCode = 302;
      response.setHeader("cache-control", "no-cache");
      response.setHeader("location", legacyAvatarTarget);
      response.end();
      return;
    }

    serveNegotiatedFile(serveFiles, request, response, () => {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      if (!isBrowserNavigation(request, pathname)) {
        respondNotFound(response);
        return;
      }

      const requestUrl = request.url;
      request.url = "/index.html";
      serveNegotiatedFile(serveFiles, request, response, () => {
        respondNotFound(response);
      });
      request.url = requestUrl;
    });
  };
}

export async function probeTeamHubHealth(
  teamHubBaseUrl,
  response,
  { service = "linger-web" } = {},
) {
  let targetUrl;
  try {
    targetUrl = new URL("/healthz", teamHubBaseUrl);
  } catch {
    return {
      statusCode: 502,
      body: { ok: false, service, upstream: "teamhub" },
    };
  }
  const controller = new AbortController();
  const onClose = () => {
    if (!response?.writableEnded) controller.abort();
  };
  if (typeof response?.once === "function") response.once("close", onClose);
  try {
    const upstream = await fetch(targetUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(readyProbeTimeoutMs),
      ]),
    });
    await upstream.body?.cancel();
    if (upstream.status >= 200 && upstream.status < 300) {
      return { statusCode: 200, body: { ok: true, service } };
    }
    return {
      statusCode: 503,
      body: { ok: false, service, upstream: "teamhub" },
    };
  } catch {
    return {
      statusCode: 502,
      body: { ok: false, service, upstream: "teamhub" },
    };
  } finally {
    if (typeof response?.off === "function") response.off("close", onClose);
  }
}

// A release ships only its own fingerprinted assets, so a page from another
// release asks for files this one lacks. The page must never be replayed from
// the HTTP cache (history navigation and restored tabs skip no-cache
// revalidation). no-store also keeps the page out of Chrome's back/forward
// cache, so back and forward reload the app; that is intended, since a fresh
// load always gets the current release.
function cacheControlFor(pathname) {
  if (pathname.startsWith("/assets/")) {
    return "public, max-age=31536000, immutable";
  }
  return extname(pathname) === ".html" ? "no-store" : "no-cache";
}

// A miss must not be cached, or a rollout's 404 outlives the rollout. The
// Cloudflare zone in front of the hosted Web rewrites a shorter origin policy
// on cacheable extensions (`no-cache` on /favicon.ico leaves as
// `max-age=14400`); with Origin Cache Control it keeps `private`, and browsers
// never store a `no-store` response. Check a missing /assets file after a
// deploy; if the CDN still rewrites it, set its Browser Cache TTL to "Respect
// Existing Headers".
function respondNotFound(response) {
  response.statusCode = 404;
  response.setHeader("cache-control", "private, no-store");
  response.end();
}

function serveNegotiatedFile(serveFiles, request, response, onNoMatch) {
  const originalAcceptEncoding = request.headers["accept-encoding"];
  const encoding =
    new Negotiator(request).encoding(supportedContentEncodings, {
      preferred: supportedContentEncodings,
    }) ?? "identity";
  request.headers["accept-encoding"] = encoding === "identity" ? "" : encoding;

  serveFiles(request, response, onNoMatch);

  if (originalAcceptEncoding === undefined) {
    delete request.headers["accept-encoding"];
  } else {
    request.headers["accept-encoding"] = originalAcceptEncoding;
  }
}

function setBrowserSecurityHeaders(response, pathname) {
  const isMermaidRuntime = pathname === "/mermaid-preview-runtime.html";
  response.setHeader(
    "content-security-policy",
    `base-uri 'self'; frame-ancestors ${isMermaidRuntime ? "'self'" : "'none'"}; object-src 'none'`,
  );
  response.setHeader("referrer-policy", "same-origin");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader(
    "x-frame-options",
    isMermaidRuntime ? "SAMEORIGIN" : "DENY",
  );
}

function isBrowserNavigation(request, pathname) {
  return (
    (request.method === "GET" || request.method === "HEAD") &&
    (request.headers.accept ?? "").includes("text/html") &&
    !isResourceOrServicePath(pathname)
  );
}

function isResourceOrServicePath(pathname) {
  return (
    reservedPathPrefixes.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    ) || extname(pathname) !== ""
  );
}

/**
 * Forwards requests and WebSocket upgrades under each path prefix to its
 * upstream origin; prefixes without an upstream stay with the static host.
 */
/**
 * Upstreams the production host forwards; an unset variable leaves its paths
 * to the static host. TeamHub serves the Agent CLI API; the Agent Service
 * serves the Computer release and the Computer's Runner Gateway, Local MCP
 * Relay and Local Context paths, so a Computer needs only the Web origin.
 */
export function serviceProxyRoutes(environment) {
  const agentService = environment.TEAMHUB_NODE_SERVICES_URL;
  return {
    "/v0": environment.TEAMHUB_BASE_URL,
    "/api/agent": environment.TEAMHUB_BASE_URL,
    "/document-collaboration": environment.TEAMHUB_DOCUMENT_RUNTIME_URL,
    "/install": agentService,
    "/v1/runner-gateway": agentService,
    "/v1/local-mcp-relay": agentService,
    "/v1/context-content": agentService,
  };
}

export function createServiceProxy(routes) {
  const targets = Object.entries(routes)
    .filter(([, target]) => target)
    .map(([prefix, target]) => [prefix, new URL(target)]);
  const targetFor = (url = "/") => {
    const pathname = url.split("?", 1)[0];
    return targets.find(
      ([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    )?.[1];
  };
  const forward = (request, target) =>
    httpRequest({
      headers: {
        ...request.headers,
        host: target.host,
        "x-forwarded-for": request.socket.remoteAddress ?? "",
      },
      hostname: target.hostname,
      method: request.method,
      path: request.url,
      port: target.port,
    });
  return {
    request(request, response) {
      const target = targetFor(request.url);
      if (!target) return false;
      const upstream = forward(request, target);
      upstream.on("response", (reply) => {
        response.writeHead(
          reply.statusCode,
          reply.statusMessage,
          reply.rawHeaders,
        );
        reply.pipe(response);
      });
      upstream.on("error", () => {
        if (!response.headersSent) response.statusCode = 502;
        response.end();
      });
      response.on("close", () => upstream.destroy());
      request.pipe(upstream);
      return true;
    },
    upgrade(request, socket, head) {
      const target = targetFor(request.url);
      if (!target) {
        socket.destroy();
        return;
      }
      const upstream = forward(request, target);
      upstream.on("upgrade", (reply, upstreamSocket, upstreamHead) => {
        const lines = [`HTTP/1.1 101 ${reply.statusMessage}`];
        for (let index = 0; index < reply.rawHeaders.length; index += 2) {
          lines.push(
            `${reply.rawHeaders[index]}: ${reply.rawHeaders[index + 1]}`,
          );
        }
        socket.write(`${lines.join("\r\n")}\r\n\r\n`);
        socket.write(upstreamHead);
        upstreamSocket.write(head);
        upstreamSocket.pipe(socket).pipe(upstreamSocket);
        upstreamSocket.on("error", () => socket.destroy());
        socket.on("close", () => upstreamSocket.destroy());
      });
      // The upstream refused the upgrade: answer with its status and close.
      upstream.on("response", (reply) => {
        reply.resume();
        socket.end(
          `HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}\r\nconnection: close\r\n\r\n`,
        );
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
      upstream.end();
    },
  };
}

if (isMainModule()) {
  const port = Number(process.env.PORT ?? 3000);
  const staticHost = createStaticHost({
    teamHubBaseUrl: process.env.TEAMHUB_BASE_URL,
  });
  // The production bundle calls TeamHub and the Document Runtime on the page
  // origin, so a host with these upstreams forwards them like the Vite proxy.
  const proxy = createServiceProxy(serviceProxyRoutes(process.env));
  // Native binds loopback only; the container image listens on every address.
  void listenOnHosts(
    () => {
      const server = createServer((request, response) => {
        if (!proxy.request(request, response))
          void staticHost(request, response);
      });
      server.on("upgrade", proxy.upgrade);
      return server;
    },
    port,
    process.env.HOST || "0.0.0.0",
  ).then(
    () =>
      process.stdout.write(
        `Web static host listening on http://localhost:${port}\n`,
      ),
    (error) => {
      process.stderr.write(`Web static host cannot listen: ${error.message}\n`);
      process.exit(1);
    },
  );
}

// `hosts` is a comma-separated address list. Native lists both loopback
// addresses: `localhost` resolves to ::1 first on macOS, so a program on ::1
// alone would otherwise answer for this origin. A computer without IPv6 has
// no IPv6 address to take.
export async function listenOnHosts(makeServer, port, hosts) {
  const servers = [];
  for (const host of hosts.split(",").map((value) => value.trim())) {
    const server = makeServer();
    try {
      await new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });
      servers.push(server);
    } catch (error) {
      if (
        host.includes(":") &&
        ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)
      )
        continue;
      for (const listening of servers) listening.close();
      throw error;
    }
  }
  return servers;
}

function isMainModule() {
  const entrypoint = process.argv[1];
  return (
    typeof entrypoint === "string" &&
    canonicalPath(entrypoint) === canonicalPath(fileURLToPath(import.meta.url))
  );
}
