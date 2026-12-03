import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  initializeInstance,
  privateDirectory,
  atomicPrivate,
} from "./instance.js";
import {
  prepareModelGateway,
  retireLegacyFoundationsController,
  stopModelGateway,
} from "./model-gateway.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "linger-gateway-"));
  roots.push(home);
  const instance = await initializeInstance({
    home,
    name: "default",
    releaseDir: "/release",
  });
  const root = path.join(instance.root, "model-gateway");
  await privateDirectory(root);
  await atomicPrivate(
    path.join(root, "caller.key"),
    "private-gateway-key-0123456789",
  );
  return {
    home,
    instance,
    root,
    signal: new AbortController().signal,
  };
}

/** What an earlier release left: an owned gateway state and its descriptor. */
async function earlierGateway(f: Awaited<ReturnType<typeof fixture>>) {
  await atomicPrivate(
    path.join(f.root, "gateway.json"),
    JSON.stringify({ desiredState: "running" }),
  );
  await atomicPrivate(
    path.join(f.instance.root, "model-gateway.json"),
    JSON.stringify({ schema: "localmodels.gateway/v1", ready: true }),
  );
}

const exists = (file: string) =>
  readFile(file).then(
    () => true,
    () => false,
  );

it.each([
  "codex",
  "claude",
  "pi",
  "local-models",
  { runtime: "pi", modelSource: "local" },
  { runtime: "pi", modelSource: "byok" },
] as const)("prepares no gateway descriptor for %o", async (choice) => {
  const f = await fixture();
  await prepareModelGateway(f.instance, choice, {
    home: f.home,
    signal: f.signal,
  });
  expect(await exists(path.join(f.instance.root, "model-gateway.json"))).toBe(
    false,
  );
});

it("reads the stored local-models choice as the local source served by Pi", async () => {
  const { setupSelection } = await import("./setup-plan.js");
  expect(setupSelection("local-models")).toEqual({
    runtime: "pi",
    modelSource: "local",
  });
  expect(setupSelection("codex")).toEqual({
    runtime: "codex",
    modelSource: "runtime",
  });
});

it.each(["codex", "claude", "pi", "local-models"] as const)(
  "removes legacy gateway state and model-gateway.json for %s without spawning Python",
  async (choice) => {
    const f = await fixture();
    await earlierGateway(f);
    const events: string[] = [];
    await prepareModelGateway(f.instance, choice, {
      home: f.home,
      signal: f.signal,
      onEvent: (event) => events.push(event.message),
    });
    expect(events.join("\n")).toContain("earlier installation");
    expect(await exists(path.join(f.instance.root, "model-gateway.json"))).toBe(
      false,
    );
    expect(await exists(path.join(f.root, "gateway.json"))).toBe(false);
    expect(await exists(path.join(f.root, "caller.key"))).toBe(true);
  },
);

it("is a clean no-op when no legacy gateway files exist", async () => {
  const f = await fixture();
  await stopModelGateway(f.instance, f.signal);
  expect(await exists(path.join(f.instance.root, "model-gateway.json"))).toBe(
    false,
  );
});

it("retires legacy foundations controller over loopback", async () => {
  const f = await fixture();
  const msDir = path.join(f.home, "runtime", "model-services");
  await privateDirectory(msDir);
  await atomicPrivate(
    path.join(msDir, "control.json"),
    JSON.stringify({
      schema: "localmodels.service-controller/v1",
      port: 19442,
    }),
  );
  await atomicPrivate(
    path.join(msDir, "control.key"),
    JSON.stringify("secret-k"),
  );
  const requests: {
    url: string;
    auth: string | null;
    method?: string;
    redirect?: RequestRedirect;
  }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    requests.push({
      url,
      auth: headers.get("Authorization"),
      method: init?.method,
      redirect: init?.redirect,
    });
    return new Response("{}", { status: 202 });
  };
  await retireLegacyFoundationsController(f.home, f.signal, fakeFetch);
  expect(requests).toEqual([
    {
      url: "http://127.0.0.1:19442/v1/controller/stop",
      auth: "Bearer secret-k",
      method: "POST",
      redirect: "error",
    },
  ]);
  expect(await exists(path.join(msDir, "control.json"))).toBe(false);
  expect(await exists(path.join(msDir, "control.key"))).toBe(false);
});

it("removes stale legacy foundations control files after ECONNREFUSED", async () => {
  const f = await fixture();
  const msDir = path.join(f.home, "runtime", "model-services");
  await privateDirectory(msDir);
  await atomicPrivate(
    path.join(msDir, "control.json"),
    JSON.stringify({
      schema: "localmodels.service-controller/v1",
      port: 19444,
    }),
  );
  await atomicPrivate(
    path.join(msDir, "control.key"),
    JSON.stringify("secret-k-refused"),
  );
  const refused = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    }),
  });
  const fakeFetch: typeof fetch = async () => {
    throw refused;
  };
  await retireLegacyFoundationsController(f.home, f.signal, fakeFetch);
  expect(await exists(path.join(msDir, "control.json"))).toBe(false);
  expect(await exists(path.join(msDir, "control.key"))).toBe(false);
});

it("retires legacy foundations controller when control.json is owner-readable 0644", async () => {
  const f = await fixture();
  const msDir = path.join(f.home, "runtime", "model-services");
  await privateDirectory(msDir);
  const controlJson = path.join(msDir, "control.json");
  await writeFile(
    controlJson,
    JSON.stringify({
      schema: "localmodels.service-controller/v1",
      port: 19443,
    }),
  );
  if (process.platform !== "win32") {
    await chmod(controlJson, 0o644);
  }
  await atomicPrivate(
    path.join(msDir, "control.key"),
    JSON.stringify("secret-k-2"),
  );
  const requests: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    requests.push(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    return new Response("{}", { status: 202 });
  };
  await retireLegacyFoundationsController(f.home, f.signal, fakeFetch);
  expect(requests).toEqual(["http://127.0.0.1:19443/v1/controller/stop"]);
});
