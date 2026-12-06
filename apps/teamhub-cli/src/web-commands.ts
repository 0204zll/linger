import type {
  CommandDefinition,
  CommandExecutionContext,
  CommandOption,
} from "./command-definition.js";
import { assertPositionals, option, values } from "./command-input.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import { teamHubData } from "./http-client.js";
import { loadDaemonWebBridge } from "./web-daemon-client.js";
import { isIntranetURL } from "./web-signals.js";

type Json = Record<string, unknown>;
const keyBackends = ["tavily", "brave", "firecrawl", "exa"] as const;
const searchBackends = keyBackends;
const openBackends = ["direct", "tavily", "firecrawl", "exa"] as const;
const providerOpenOrder = ["firecrawl", "tavily", "exa"] as const;
const recencies = ["day", "week", "month", "year"] as const;
const names: Record<string, string> = {
  tavily: "Tavily",
  brave: "Brave Search",
  firecrawl: "Firecrawl",
  exa: "Exa",
  you: "You.com",
  duckduckgo: "DuckDuckGo",
  direct: "Direct",
};
const nameOf = (backend: unknown) =>
  names[String(backend)] ?? "The web search backend";
const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();
const flag = (description: string, repeatable = false): CommandOption => ({
  description,
  ...(repeatable ? { repeatable: true } : {}),
});
function usage(message: string): never {
  throw new CliError("usage", message);
}
function choice<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  name: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value))
    usage(`${name} must be one of ${allowed.join(", ")}.`);
  return value as T;
}
const wait =
  "a card asking for it is in the chat. End your turn: the card's result wakes you with the results or what to run next. If the user declines, don't retry.";
const readyHint = (details: Json) => {
  const ready = Array.isArray(details.ready_backends)
    ? details.ready_backends.filter((item) => typeof item === "string")
    : [];
  return ready.length
    ? `Run again with --backend set to a ready backend (${ready.join(", ")}), or tell the user.`
    : "No other backend is ready; tell the user.";
};

function hasNextAction(details: Json, action: string): boolean {
  return (
    Array.isArray(details.next) && details.next.some((item) => item === action)
  );
}

/**
 * Rewrites a TeamHub web search failure into authored text from its code and
 * structured details; TeamHub's own prose is never shown.
 */
function webFailure(error: unknown): never {
  if (!(error instanceof CliError) || error.origin === "local") throw error;
  const details = error.details;
  const name = nameOf(details.backend);
  const authored = (message: string) =>
    new CliError(error.code, message, details);
  switch (error.code.toLowerCase()) {
    case "search_key_requested":
      throw authored(
        details.reason === "free_limit"
          ? `${name}'s free searches without a key are used up. Waiting for the user to add a ${name} API key; ${wait}`
          : details.reason === "rejected"
            ? `Waiting for the user to replace the ${name} API key, which ${name} no longer accepts; ${wait}`
            : `Waiting for the user to add a ${name} API key; ${wait}`,
      );
    case "search_quota_exhausted":
      throw authored(
        `The ${name} account has no credit or quota left. ${readyHint(details)}`,
      );
    case "provider_rate_limited":
      throw authored(
        `${name} is rate limiting web search. ${
          typeof details.retry_after_seconds === "number"
            ? `Wait ${details.retry_after_seconds} seconds and retry, or use another backend.`
            : readyHint(details)
        }`,
      );
    case "tool_execution_failed":
      throw authored(
        `${name} could not read this page. Run again without --backend to open it from this computer, or try another backend.`,
      );
    case "dependency_unavailable":
      if (details.backend !== undefined)
        throw authored(
          `${name} could not be reached. Try again later or use another backend; teamhub web list shows the ready ones.`,
        );
      throw error;
    case "invalid_input":
      if (
        (details.backend === "you" || details.backend === "duckduckgo") &&
        Array.isArray(details.next) &&
        (details.next.includes("browser_search") ||
          details.next.includes("browser_open"))
      )
        throw authored(
          `${name} web search backend has been removed. Omit --backend to use a connected provider or run teamhub web list.`,
        );
      if (details.backend !== undefined)
        throw authored(
          `${name} cannot run this command with these filters. Run teamhub web list to see what each backend supports.`,
        );
      throw error;
    default:
      throw error;
  }
}
async function call<T extends Json>(request: Promise<{ data?: T }>) {
  try {
    return (await teamHubData(request)) as Json;
  } catch (error) {
    webFailure(error);
  }
}

function normalizeFallbackSearchResults(raw: unknown): Json[] {
  if (!Array.isArray(raw)) return [];
  const results: Json[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.url !== "string" || !rec.url) continue;
    results.push({
      title: typeof rec.title === "string" ? rec.title : rec.url,
      url: rec.url,
      snippet: typeof rec.snippet === "string" ? rec.snippet : "",
    });
  }
  return results;
}

async function runLocalSearchFallback(
  input: Json,
  context: CommandExecutionContext,
  triggerError: CliError,
): Promise<Json> {
  const bridge = await loadDaemonWebBridge(
    context.webAccessConfigPath,
    context.fetch,
  );
  if (!bridge) {
    throw new CliError(
      "capability_unavailable",
      "No search API provider succeeded and local browser search fallback is unavailable on this Computer. Upgrade Local Computer or connect a search provider with teamhub web connect <tavily|brave|firecrawl|exa>.",
      {
        reason: "daemon_web_access_unavailable",
        ...(triggerError.details.tip_posted !== undefined
          ? { tip_posted: triggerError.details.tip_posted }
          : {}),
      },
    );
  }

  const baseReq = {
    query: String(input.query),
    ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
    ...(typeof input.recency === "string" ? { recency: input.recency } : {}),
    ...(Array.isArray(input.sites)
      ? { sites: input.sites.filter((s): s is string => typeof s === "string") }
      : {}),
  };

  // S6: Local anonymous Headless search (Google 5s -> Bing).
  const headless = await bridge.search({
    ...baseReq,
    channel: "anonymous_headless",
  });
  if (!headless.ok) {
    if (headless.code === "browser_unavailable") {
      throw new CliError(
        "capability_unavailable",
        "Local browser search requires Google Chrome, Microsoft Edge, or Chromium installed on this Computer, or a search API key via teamhub web connect <tavily|brave|firecrawl|exa>.",
        { reason: "browser_unavailable" },
      );
    }
    throw new CliError(
      "capability_unavailable",
      "Local browser search failed and no search API provider succeeded. Retry later or connect a search provider with teamhub web connect <tavily|brave|firecrawl|exa>.",
      { reason: headless.code },
    );
  }

  // S7: Results or clean 0 results without captcha -> return immediately.
  if (headless.data.signal !== "captcha") {
    return { results: normalizeFallbackSearchResults(headless.data.results) };
  }

  // S7 -> S8: Captcha encountered in headless mode -> retry in anonymous zero-CDP window.
  const win = await bridge.search({
    ...baseReq,
    channel: "anonymous_window",
  });
  if (!win.ok) {
    if (win.code === "desktop_unavailable") {
      throw new CliError(
        "capability_unavailable",
        "Local headless search hit a captcha challenge and this Computer has no interactive desktop session for a real-window retry. Tell the user or connect a search API key with teamhub web connect <tavily|brave|firecrawl|exa>.",
        { reason: "captcha_no_desktop" },
      );
    }
    throw new CliError(
      "capability_unavailable",
      "Local search hit a captcha challenge and the anonymous window retry could not run. Tell the user or connect a search API key.",
      { reason: win.code },
    );
  }

  // S9: Clean results return; persistent captcha becomes a human blocker.
  if (win.data.signal !== "captcha") {
    return { results: normalizeFallbackSearchResults(win.data.results) };
  }
  throw new CliError(
    "page_unreadable",
    "The search engine requested a human captcha check in the anonymous browser window. Do not try to bypass it; report the blocker to the user or ask them to add a search API key.",
    {
      reason: "captcha",
      next: ["report_blocker"],
    },
  );
}

async function queryOptionalProviderOpenBackend(
  context: CommandExecutionContext,
): Promise<string | undefined> {
  try {
    const listed = (await teamHubData(
      context.client.api.POST("/api/agent/v1/web/backends/query", {
        body: { include_quota: false } as never,
      }),
    )) as Json;
    if (listed.allow_provider_open !== true) return undefined;
    const backends = Array.isArray(listed.backends)
      ? (listed.backends as Json[])
      : [];
    for (const candidate of providerOpenOrder) {
      const match = backends.find(
        (item) =>
          item.id === candidate &&
          item.status === "ready" &&
          Array.isArray(item.commands) &&
          item.commands.includes("open"),
      );
      if (match) return candidate;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function loginRequiredError(finalUrl: string): CliError {
  return new CliError(
    "authorization_required",
    `This page (${line(finalUrl)}) requires sign-in. Tell the user sign-in is required; never send a private or signed-in page to a third-party web extractor.`,
    {
      reason: "login_required",
      next: ["login_open"],
    },
  );
}

function captchaBlockerError(): CliError {
  return new CliError(
    "page_unreadable",
    "The site requested a human captcha verification. Do not try to bypass it; report the blocker to the user so they can handle it.",
    {
      reason: "captcha",
      next: ["report_blocker"],
    },
  );
}

function isBrowserHttpError(httpStatus: unknown): boolean {
  return typeof httpStatus === "number" && httpStatus >= 400;
}

function canCaptureRenderedShortBody(
  browserStatus: unknown,
  directStatus: number,
): boolean {
  return (
    (typeof browserStatus === "number" &&
      browserStatus >= 200 &&
      browserStatus < 400) ||
    (browserStatus === 0 && directStatus < 400)
  );
}

async function openAutoPage(
  url: string,
  context: CommandExecutionContext,
): Promise<Json> {
  const { openDirectStructured } = await import("./web-page.js");
  // O1 -> O2: Direct cookie-free HTTP fetch (max 5 redirects, 20s).
  const direct = await openDirectStructured(url, context);
  if (direct.kind === "ok") {
    return { ...direct.page };
  }
  if (direct.kind === "stop") {
    if (direct.reason === "binary_content") {
      throw new CliError(
        "page_unreadable",
        `The page is ${direct.mediaType}, not HTML or text. Try a provider backend with --backend; some read documents such as PDFs.`,
        { reason: "binary_content", media_type: direct.mediaType },
      );
    }
    if (direct.reason === "too_many_redirects") {
      throw new CliError(
        "page_unreadable",
        "The page redirected too many times. Check the URL before retrying.",
        { reason: "too_many_redirects" },
      );
    }
    if (direct.reason === "server_error" && direct.httpStatus !== undefined) {
      throw new CliError(
        "page_unreadable",
        `The site answered HTTP ${direct.httpStatus}. Try again later.`,
        { reason: "server_error", http_status: direct.httpStatus },
      );
    }
    if (direct.httpStatus !== undefined) {
      throw new CliError(
        "page_unreadable",
        `The site answered HTTP ${direct.httpStatus}. Try a provider backend with --backend (teamhub web list shows the ready ones).`,
        { http_status: direct.httpStatus },
      );
    }
    throw new CliError(
      "page_unreadable",
      "The page could not be reached from this computer. Check the URL, or try a provider backend with --backend (teamhub web list shows the ready ones).",
      { reason: "network_error" },
    );
  }

  // O3: Intranet / loopback / link-local / ULA addresses NEVER enter browsers or providers.
  if (
    (await isIntranetURL(url, context.lookupHost)) ||
    (direct.finalUrl !== url &&
      (await isIntranetURL(direct.finalUrl, context.lookupHost)))
  ) {
    if (direct.shortPage) return { ...direct.shortPage };
    throw new CliError(
      "page_unreadable",
      "Intranet and local network addresses are only fetched directly over HTTP and never opened in a browser or sent to third-party web extractors.",
      { reason: "intranet_not_allowed" },
    );
  }

  // O4: Login signal -> enter login flow (OL).
  if (direct.signal === "login") {
    throw loginRequiredError(direct.finalUrl);
  }

  let sawCaptcha = direct.signal === "captcha";
  let bestRenderedShortPage: Json | undefined;
  let skipWindowFallback = false;
  const bridge = await loadDaemonWebBridge(
    context.webAccessConfigPath,
    context.fetch,
  );

  // O5 -> O6: Local anonymous Headless render (CH2, public only, 15s).
  if (bridge) {
    const headless = await bridge.open({
      url: direct.finalUrl,
      channel: "anonymous_headless",
    });
    if (headless.ok) {
      const headlessHttpError = isBrowserHttpError(headless.data.http_status);
      if (headless.data.signal === "ok" && !headlessHttpError) {
        return {
          url: headless.data.final_url || direct.finalUrl,
          ...(headless.data.title ? { title: headless.data.title } : {}),
          markdown: headless.data.text,
          truncated: headless.data.truncated,
        };
      }
      if (headless.data.signal === "login") {
        throw loginRequiredError(headless.data.final_url || direct.finalUrl);
      }
      if (headless.data.signal === "captcha") sawCaptcha = true;
      if (
        headless.data.signal === "short_body" &&
        canCaptureRenderedShortBody(
          headless.data.http_status,
          direct.httpStatus,
        ) &&
        typeof headless.data.text === "string" &&
        headless.data.text.trim().length > 0
      ) {
        bestRenderedShortPage = {
          url: headless.data.final_url || direct.finalUrl,
          ...(headless.data.title ? { title: headless.data.title } : {}),
          markdown: headless.data.text,
          truncated: headless.data.truncated,
        };
      }
    } else if (headless.code === "intranet_not_allowed") {
      throw new CliError(
        "page_unreadable",
        "Intranet and local network addresses are not allowed in browser channels.",
        { reason: "intranet_not_allowed" },
      );
    } else if (
      headless.code === "browser_unavailable" ||
      headless.code === "daemon_unavailable"
    ) {
      skipWindowFallback = true;
    }
  }

  // O7 -> O8: Optional third-party provider extract ONLY when user opted in (allow_provider_open === true).
  const providerBackend = await queryOptionalProviderOpenBackend(context);
  if (providerBackend) {
    try {
      const providerPage = (await teamHubData(
        context.client.api.POST("/api/agent/v1/web/open", {
          body: { url: direct.finalUrl, backend: providerBackend } as never,
        }),
      )) as Json;
      if (
        typeof providerPage.markdown === "string" &&
        providerPage.markdown.trim().length > 0
      ) {
        return providerPage;
      }
    } catch {
      // Fall through to O9 anonymous zero-CDP window retry.
    }
  }

  // O9 -> O10: Local anonymous zero-CDP real window retry (CH3, requires desktop).
  if (bridge && !skipWindowFallback) {
    const win = await bridge.open({
      url: direct.finalUrl,
      channel: "anonymous_window",
    });
    if (win.ok) {
      const winHttpError = isBrowserHttpError(win.data.http_status);
      if (win.data.signal === "ok" && !winHttpError) {
        return {
          url: win.data.final_url || direct.finalUrl,
          ...(win.data.title ? { title: win.data.title } : {}),
          markdown: win.data.text,
          truncated: win.data.truncated,
        };
      }
      if (win.data.signal === "login") {
        throw loginRequiredError(win.data.final_url || direct.finalUrl);
      }
      if (win.data.signal === "captcha") {
        throw captchaBlockerError();
      }
      if (
        win.data.signal === "short_body" &&
        canCaptureRenderedShortBody(win.data.http_status, direct.httpStatus) &&
        typeof win.data.text === "string" &&
        win.data.text.trim().length > 0 &&
        !bestRenderedShortPage
      ) {
        bestRenderedShortPage = {
          url: win.data.final_url || direct.finalUrl,
          ...(win.data.title ? { title: win.data.title } : {}),
          markdown: win.data.text,
          truncated: win.data.truncated,
        };
      }
    } else if (win.code === "intranet_not_allowed") {
      throw new CliError(
        "page_unreadable",
        "Intranet and local network addresses are not allowed in browser channels.",
        { reason: "intranet_not_allowed" },
      );
    } else if (win.code === "desktop_unavailable" && sawCaptcha) {
      throw new CliError(
        "page_unreadable",
        "The site presented a captcha challenge and this Computer has no interactive desktop session for a real-window retry.",
        { reason: "captcha_no_desktop" },
      );
    }
  }

  // Return a genuinely short page rendered by CH2/CH3 or CH1 if no login/captcha blocked it.
  if (bestRenderedShortPage && !sawCaptcha) {
    return bestRenderedShortPage;
  }
  if (direct.shortPage && !sawCaptcha) {
    return { ...direct.shortPage };
  }
  if (sawCaptcha) {
    throw captchaBlockerError();
  }
  if (direct.httpStatus >= 400) {
    throw new CliError(
      "page_unreadable",
      `The site answered HTTP ${direct.httpStatus}. Try a provider backend with --backend (teamhub web list shows the ready ones).`,
      { reason: "http_error", http_status: direct.httpStatus },
    );
  }
  throw new CliError(
    "page_unreadable",
    "The page has no readable text; it may need JavaScript or a newer Local Computer with browser rendering.",
    { reason: "short_body" },
  );
}

const backendSchema = (allowed: readonly string[]) => ({
  enum: [...allowed],
});
const searchResultSchema = {
  type: "object",
  properties: {
    title: { type: "string" },
    url: { type: "string" },
    snippet: { type: "string" },
    published_at: { type: "string" },
  },
  required: ["title", "url", "snippet"],
};
const pageSchema = {
  type: "object",
  properties: {
    url: { type: "string" },
    title: { type: "string" },
    markdown: {
      type: "string",
      description: "The page as Markdown; absent when saved with --output.",
    },
    path: {
      type: "string",
      description: "The file written with --output.",
    },
    truncated: {
      type: "boolean",
      description: "True when the page was longer than 20,000 characters.",
    },
  },
  required: ["url", "truncated"],
};

const webSearch: CommandDefinition = {
  command: ["web", "search"],
  toolName: "web_search",
  operationId: false,
  description:
    "Search the web through saved provider API keys, falling back automatically to local anonymous browser search when no API provider succeeds.",
  readOnly: true,
  usage: [
    "teamhub web search <query> [--backend tavily|brave|firecrawl|exa] [--limit 1-20] [--recency day|week|month|year] [--site <domain>]...",
  ],
  arguments: ["<query>  What to search for; 1-400 characters."],
  options: {
    "--backend": flag(
      "tavily, brave, firecrawl, or exa. When omitted, tries usable saved API keys first and automatically falls back to local anonymous browser search.",
    ),
    "--limit": flag(
      "Results to return; 1-20 up to the backend's max_limit, default 10.",
    ),
    "--recency": flag("Only results from the past day, week, month or year."),
    "--site": flag(
      "Only results from this domain; repeat up to the backend's max_sites (teamhub web list).",
      true,
    ),
  },
  notes: [
    "When --backend is named, only that provider runs; if it needs an API key, TeamHub posts a card asking the user for it and you should end your turn.",
    "When --backend is omitted, TeamHub tries usable saved keys in order and the CLI automatically falls back to local anonymous browser search when keys are missing, exhausted, or unavailable.",
  ],
  examples: [
    'teamhub web search "rust 2026 edition release date"',
    'teamhub web search "postgres 19 features" --recency month --site postgresql.org',
  ],
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: 400 },
      backend: backendSchema(searchBackends),
      limit: { type: "integer", minimum: 1, maximum: 20 },
      recency: { enum: [...recencies] },
      sites: {
        type: "array",
        maxItems: 10,
        items: { type: "string", minLength: 3, maxLength: 253 },
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: { results: { type: "array", items: searchResultSchema } },
    required: ["results"],
  },
  normalize: async (args) => {
    const query = args.positionals.join(" ").trim();
    if (!query || [...query].length > 400)
      usage("Provide a search query of 1-400 characters.");
    const backend = choice(
      option(args, "--backend"),
      searchBackends,
      "--backend",
    );
    const recency = choice(option(args, "--recency"), recencies, "--recency");
    const limitText = option(args, "--limit");
    const limit = limitText === undefined ? undefined : Number(limitText);
    if (
      limit !== undefined &&
      (!/^\d+$/u.test(limitText!) || limit < 1 || limit > 20)
    )
      usage("--limit must be an integer from 1 to 20.");
    const sites = values(args, "--site").map((site) => site.trim());
    if (
      sites.length > 10 ||
      new Set(sites).size !== sites.length ||
      sites.some(
        (site) => site.length < 3 || site.length > 253 || /\s/u.test(site),
      )
    )
      usage("--site takes up to 10 distinct domains of 3-253 characters.");
    return {
      input: {
        query,
        ...(backend ? { backend } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(recency ? { recency } : {}),
        ...(sites.length ? { sites } : {}),
      },
    };
  },
  execute: async (input, context) => {
    const namedBackend =
      typeof input.backend === "string" && input.backend.length > 0;
    try {
      const result = (await teamHubData(
        context.client.api.POST("/api/agent/v1/web/search", {
          body: input as never,
        }),
      )) as Json;
      return { results: Array.isArray(result.results) ? result.results : [] };
    } catch (error) {
      if (
        !namedBackend &&
        error instanceof CliError &&
        hasNextAction(error.details, "browser_search")
      ) {
        return runLocalSearchFallback(input, context, error);
      }
      webFailure(error);
    }
  },
  render: (result) => {
    const results = result.results as Json[];
    if (!results.length)
      return "No results. Try a shorter query, drop --recency or --site, or another ready backend from teamhub web list.";
    return results
      .map((item, index) =>
        [
          `${index + 1}. ${line(item.title) || line(item.url)}`,
          `   ${line(item.url)}`,
          ...(item.published_at
            ? [`   Published: ${line(item.published_at)}`]
            : []),
          ...(line(item.snippet) ? [`   ${line(item.snippet)}`] : []),
        ].join("\n"),
      )
      .join("\n\n");
  },
};

const webOpen: CommandDefinition = {
  command: ["web", "open"],
  toolName: "web_open",
  operationId: false,
  description:
    "Read one web page as Markdown, starting with direct local HTTP and automatically escalating on this computer when needed.",
  readOnly: true,
  usage: [
    "teamhub web open <url> [--backend direct|tavily|firecrawl|exa] [--output <file>]",
  ],
  arguments: ["<url>  An absolute http or https URL."],
  options: {
    "--backend": flag(
      "direct (default) reads locally with automatic anonymous browser fallback for public pages; tavily, firecrawl, or exa reads directly through that provider.",
    ),
    "--output": flag(
      "Save the Markdown to this new file instead of printing it; never overwrites.",
    ),
  },
  notes: [
    "The Markdown is cut at 20,000 characters; truncated says when it was.",
    "Intranet and private network addresses are fetched directly over HTTP only and never enter browsers or third-party extractors.",
  ],
  examples: [
    "teamhub web open https://www.postgresql.org/about/news/",
    "teamhub web open https://example.com/report --backend firecrawl --output report.md",
  ],
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, maxLength: 2048 },
      backend: backendSchema(openBackends),
      output: { type: "string" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  outputSchema: pageSchema,
  normalize: async (args, reader) => {
    assertPositionals(args, 1);
    const { webURL } = await import("./web-page.js");
    const url = args.positionals[0]!.trim();
    if (!webURL(url))
      usage("Provide an absolute http or https URL of at most 2048 bytes.");
    const backend = choice(
      option(args, "--backend"),
      openBackends,
      "--backend",
    );
    const output = option(args, "--output");
    if (output !== undefined && (!output.trim() || output === "-"))
      usage("--output requires a local file path.");
    return {
      input: {
        url,
        ...(backend && backend !== "direct" ? { backend } : {}),
        ...(output !== undefined ? { output: reader.localPath(output) } : {}),
      },
    };
  },
  execute: async (input, context) => {
    const output = input.output as string | undefined;
    const { assertNewOutput, saveConnectorBytes } =
      await import("./connector-files.js");
    if (output !== undefined) await assertNewOutput(output, context.cwd);
    const page = input.backend
      ? await call(
          context.client.api.POST("/api/agent/v1/web/open", {
            body: { url: input.url, backend: input.backend } as never,
          }),
        )
      : await openAutoPage(String(input.url), context);
    const result: Json = {
      url: page.url,
      ...(page.title ? { title: page.title } : {}),
      truncated: page.truncated === true,
    };
    if (output === undefined) return { ...result, markdown: page.markdown };
    const saved = await saveConnectorBytes(
      Buffer.from(displayText(page.markdown ?? ""), "utf8"),
      output,
      context,
    );
    return { ...result, path: saved.path };
  },
  render: (result) =>
    [
      `URL: ${line(result.url)}`,
      ...(result.title ? [`Title: ${line(result.title)}`] : []),
      ...(result.truncated
        ? ["Truncated: the page is longer than the 20,000 characters shown."]
        : []),
      ...(typeof result.path === "string"
        ? [`Saved: ${line(result.path)}`]
        : ["", displayText(result.markdown ?? "")]),
    ].join("\n"),
};

const quotaText = (quota: Json | undefined): string => {
  if (!quota || quota.from === "unavailable") return "";
  const unit = quota.unit ? ` ${line(quota.unit)}` : "";
  const amount =
    typeof quota.remaining === "number"
      ? typeof quota.limit === "number"
        ? `${quota.remaining} of ${quota.limit}${unit} left`
        : `${quota.remaining}${unit} left`
      : "";
  return [
    amount,
    quota.plan ? `plan ${line(quota.plan)}` : "",
    quota.resets_at ? `resets ${line(quota.resets_at)}` : "",
  ]
    .filter(Boolean)
    .join(", ");
};
const webList: CommandDefinition = {
  command: ["web", "list"],
  toolName: "list_web_backends",
  operationId: false,
  description:
    "List the web search backends with what each supports, whether it is ready, and its quota.",
  readOnly: true,
  usage: ["teamhub web list [--backend <backend>]"],
  options: {
    "--backend": flag(
      "Show only this backend: tavily, brave, firecrawl, exa or direct.",
    ),
  },
  inputSchema: {
    type: "object",
    properties: {
      backend: backendSchema([...searchBackends, "direct"]),
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      default_search: { type: "string" },
      chosen_default_search: { type: "string" },
      default_open: { type: "string" },
      allow_provider_open: { type: "boolean" },
      can_save_keys: { type: "boolean" },
      backends: { type: "array", items: { type: "object" } },
    },
    required: ["default_open", "backends"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const backend = choice(
      option(args, "--backend"),
      [...searchBackends, "direct"],
      "--backend",
    );
    return { input: backend ? { backend } : {} };
  },
  execute: async (input, context) =>
    call(
      context.client.api.POST("/api/agent/v1/web/backends/query", {
        body: input as never,
      }),
    ),
  render: (result) => {
    const backends = Array.isArray(result.backends)
      ? (result.backends as Json[])
      : [];
    const rows = backends.map((item) => {
      const status = line(item.status);
      const parts = [
        `${line(item.id).padEnd(10)} ${status.padEnd(13)} ${(item.commands as unknown[]).map(line).join(", ")}`,
        Array.isArray(item.filters) && item.filters.length
          ? `filters: ${item.filters.map(line).join(", ")}${typeof item.max_sites === "number" && item.max_sites ? ` (up to ${item.max_sites} sites)` : ""}`
          : "",
        item.tier === "free" ? `free: ${line(item.tier_text)}` : "",
        quotaText(item.quota as Json | undefined),
        status !== "ready" && item.free_tier
          ? `free tier: ${line(item.free_tier)}`
          : "",
      ];
      return parts.filter(Boolean).join("  |  ");
    });
    const chosen =
      result.chosen_default_search &&
      result.chosen_default_search === result.default_search
        ? " (chosen by the user)"
        : "";
    const defaultSearch = result.default_search
      ? `${line(result.default_search)}${chosen}`
      : "local browser fallback";
    const providerOpen =
      typeof result.allow_provider_open === "boolean"
        ? ` Provider open fallback: ${result.allow_provider_open ? "enabled" : "disabled"}.`
        : "";
    return [
      `Default search: ${defaultSearch}. Default open: ${line(result.default_open)}.${providerOpen}`,
      ...rows,
      ...(backends.some((item) => item.status !== "ready")
        ? [
            "A backend that is not ready needs an API key: run teamhub web connect <backend> to ask the user for it.",
          ]
        : []),
    ].join("\n");
  },
};

const webConnect: CommandDefinition = {
  command: ["web", "connect"],
  toolName: "connect_web_backend",
  operationId: false,
  description:
    "Ask the user for a web search backend's API key: posts a key card in this chat unless the backend is already ready.",
  // Like apps connect it only requests a card; TeamHub reuses a pending one,
  // so a repeated call needs no receipt.
  readOnly: true,
  usage: ["teamhub web connect <tavily|brave|firecrawl|exa>"],
  arguments: ["<backend>  tavily, brave, firecrawl or exa."],
  options: {},
  notes: [
    "When it posts the card, end your turn. The card's result wakes you when the user adds a key or declines. Never ask for an API key in a message.",
  ],
  inputSchema: {
    type: "object",
    properties: { backend: backendSchema(keyBackends) },
    required: ["backend"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      status: { enum: ["ready", "connection_requested"] },
      backend: { type: "object" },
      message_id: { type: "string" },
      interaction_id: { type: "string" },
    },
    required: ["status"],
  },
  normalize: async (args) => {
    assertPositionals(args, 1);
    return {
      input: { backend: choice(args.positionals[0], keyBackends, "<backend>") },
    };
  },
  execute: async (input, context) => {
    const result = await call(
      context.client.api.POST("/api/agent/v1/web/connect", {
        body: input as never,
      }),
    );
    if (result.status !== "ready" && result.status !== "connection_requested")
      throw new CliError(
        "invalid_response",
        "TeamHub did not answer the web search key request.",
      );
    return result;
  },
  render: (result) => {
    const backend = result.backend as Json | undefined;
    return result.status === "ready"
      ? `${nameOf(backend?.id)} is ready. Run your web command again.`
      : `Key card posted (${line(result.message_id)}). End your turn now; the card's result wakes you when the user adds a key or declines.`;
  },
};

export const webCommandDefinitions: readonly CommandDefinition[] = [
  webSearch,
  webOpen,
  webList,
  webConnect,
];
