import { execFile } from "node:child_process";
import { readFileSync, lstatSync } from "node:fs";
import { isAbsolute, win32 } from "node:path";
// The Daemon puts the Computer tools on NODE_PATH so Pi can load this
// extension. Node has read it by now; put back the value Pi inherited so the
// commands Pi starts never resolve a package from the tools.
if (process.env.LINGER_PI_INHERITED_NODE_PATH !== undefined) {
  if (process.env.LINGER_PI_INHERITED_NODE_PATH)
    process.env.NODE_PATH = process.env.LINGER_PI_INHERITED_NODE_PATH;
  else delete process.env.NODE_PATH;
  delete process.env.LINGER_PI_INHERITED_NODE_PATH;
}
// The Daemon executable that judges a shell command (bash or PowerShell)
// before Pi runs it; the commands Pi starts do not inherit it.
const shellTextHook = process.env.LINGER_PI_SHELL_TEXT_HOOK;
delete process.env.LINGER_PI_SHELL_TEXT_HOOK;
// One-shot prefix warm-up pin metadata consumed at extension load; cleared
// immediately so child processes never observe it.
const strataPinEnvRaw = process.env.LINGER_PI_STRATA_PIN;
delete process.env.LINGER_PI_STRATA_PIN;
// An installed Pi may alias bare package imports to its own version. Resolve
// the pinned public entry by URL so this adapter keeps its shipped API.
const {
  compact,
  convertToLlm,
  createMcpExtension,
  createPowerShellToolDefinition,
  createToolSearchExtension,
  getPowerShellConfig,
  serializeConversation,
} = await import(
  new URL(
    "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js",
    import.meta.url,
  ).href
);

// Pi's built-in powershell tool sets [Console]::OutputEncoding but omits
// $OutputEncoding, so Windows PowerShell 5.1 encodes piped native-command
// stdin as US-ASCII and corrupts non-ASCII text. UTF8Encoding($false) avoids
// a leading BOM on piped stdin.
export const POWERSHELL_UTF8_PREFIX =
  "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { [Console]::OutputEncoding = $OutputEncoding } catch {}; try { if (-not [Console]::IsInputRedirected) { [Console]::InputEncoding = $OutputEncoding } } catch {}";

// Overrides Pi's built-in powershell tool on Windows so every PowerShell
// invocation runs with UTF-8 stdin and stdout encoding.
export function registerWindowsPowerShellTool(
  pi,
  {
    platform = process.platform,
    cwd = process.cwd(),
    createToolDefinition = createPowerShellToolDefinition,
    operations,
  } = {},
) {
  if (
    platform !== "win32" ||
    typeof pi?.registerTool !== "function" ||
    typeof createToolDefinition !== "function"
  ) {
    return false;
  }
  pi.registerTool(
    createToolDefinition(cwd, {
      commandPrefix: POWERSHELL_UTF8_PREFIX,
      ...(operations ? { operations } : {}),
    }),
  );
  return true;
}

export const DEFERRED_COMPUTER_SERVER_DESCRIPTION =
  "Desktop window and live browser automation (ui_exec, ui_reset). Load via tool_search ONLY when automating a live webpage or desktop app; never for chat, ask-user, web search, shell commands, or generated HTML.";

// Defer the managed `computer` MCP server (ui_exec, ui_reset) behind Pi's
// native tool_search so non-UI turns never declare ui_exec to the model.
function managedServerExposure(name) {
  return name === "computer" ? "deferred" : "direct";
}

// This explicit extension uses Pi's public MCP implementation. It does not
// discover ambient configuration or create another Agent execution loop.
export function loadManagedMcpConfig(configPath) {
  if (!configPath || !isAbsolute(configPath)) {
    throw new Error("Managed Pi MCP configuration is missing");
  }
  const stat = lstatSync(configPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) {
    throw new Error("Managed Pi MCP configuration is unsafe");
  }
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error("Managed Pi MCP configuration must be private");
  }
  const parsed = JSON.parse(readFileSync(configPath, "utf8"));
  const servers = Object.entries(parsed.mcpServers ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, config]) => {
      const url = new URL(config.url);
      if (
        config.type !== "http" ||
        url.protocol !== "http:" ||
        url.hostname !== "127.0.0.1" ||
        url.username ||
        url.password ||
        config.command ||
        config.headers ||
        config.auth ||
        config.oauth
      ) {
        throw new Error("Managed Pi MCP requires a bound local proxy");
      }
      const exposure = managedServerExposure(name);
      return {
        name,
        config: {
          type: "http",
          url: url.href,
          exposure,
          ...(name === "computer"
            ? { description: DEFERRED_COMPUTER_SERVER_DESCRIPTION }
            : {}),
          timeout: config.tool_timeout_sec ?? 180,
        },
        source: configPath,
        scope: "extension",
      };
    });
  return { servers, autoEnableCodemode: false, errors: [] };
}

function isMcpToolName(name) {
  return (
    name.startsWith("mcp__") ||
    name === "list_mcp_resources" ||
    name === "read_mcp_resource"
  );
}

/**
 * Keeps built-in tools in their declared order at the front of the prompt and
 * sorts MCP tools lexicographically at the tail so token-0 tool declarations
 * stay byte-identical across async server connects.
 */
export function sortActiveToolNames(toolNames) {
  const nonMcp = [];
  const mcp = [];
  for (const name of toolNames) {
    if (isMcpToolName(name)) mcp.push(name);
    else nonMcp.push(name);
  }
  mcp.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return [...nonMcp, ...mcp];
}

const TEAMHUB_PROGRAM_PATTERN = /\bteamhub(?:\.(?:exe|cmd))?\b/iu;
const TEAMHUB_SUBCOMMAND_PATTERN = /^[a-z][a-z0-9-]*$/u;

/**
 * Reports whether Pi's Windows powershell tool resolves to Windows PowerShell
 * 5.1 (`powershell.exe`) rather than PowerShell 7 (`pwsh.exe`). Fails open so
 * shell resolution errors never block execution.
 */
export function isWindowsPowerShell51({
  platform = process.platform,
  resolveShell = getPowerShellConfig,
} = {}) {
  if (platform !== "win32" || typeof resolveShell !== "function") {
    return false;
  }
  try {
    const config = resolveShell();
    if (typeof config?.shell !== "string" || !config.shell) {
      return false;
    }
    return win32.basename(config.shell).toLowerCase() === "powershell.exe";
  } catch {
    return false;
  }
}

/**
 * Refuses a bash or powershell call whose TeamHub text the shell would corrupt,
 * by invoking the Daemon's shell-text-hook. Fast-paths skip the hook (and
 * PowerShell 5.1 detection) unless the command names teamhub and contains
 * characters that the target shell can corrupt. A hook that cannot run lets
 * the call proceed.
 */
export async function refuseRewrittenShellText(
  event,
  hook = shellTextHook,
  { isPowerShell51 } = {},
) {
  const command = event?.input?.command;
  if (!hook || typeof command !== "string") {
    return undefined;
  }
  let payload;
  if (event.toolName === "bash") {
    if (!command.includes("teamhub") || !/[$`]/u.test(command)) {
      return undefined;
    }
    payload = { tool_name: "bash", tool_input: { command } };
  } else if (event.toolName === "powershell") {
    if (
      !TEAMHUB_PROGRAM_PATTERN.test(command) ||
      (!command.includes('"') && !command.includes("<<"))
    ) {
      return undefined;
    }
    const ps51 =
      typeof isPowerShell51 === "function"
        ? Boolean(isPowerShell51())
        : isWindowsPowerShell51();
    if (!ps51 && !command.includes("<<")) {
      return undefined;
    }
    payload = {
      tool_name: "powershell",
      powershell_51: ps51,
      tool_input: { command },
    };
  } else {
    return undefined;
  }
  const reason = await new Promise((resolve) => {
    const child = execFile(
      hook,
      ["shell-text-hook"],
      { timeout: 10_000, windowsHide: true },
      (error, _stdout, stderr) => {
        resolve(error?.code === 2 ? stderr.trim() : "");
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(payload));
  });
  return reason ? { block: true, reason } : undefined;
}

function stripHereBodies(script, powerShell) {
  if (powerShell) {
    return script.replace(
      /@(['"])[ \t]*\r?\n(?:[\s\S]*?\n)?\1@(?=[ \t]*(?:\r?\n|[;|)&}]|$))/gu,
      "",
    );
  }
  if (!script.includes("<<")) return script;
  const lines = script.split(/\r?\n/u);
  const kept = [];
  const pending = [];
  for (const line of lines) {
    if (pending.length > 0) {
      const { delim, stripTabs } = pending[0];
      if ((stripTabs ? line.replace(/^\t+/u, "") : line) === delim) {
        pending.shift();
      }
      continue;
    }
    kept.push(line);
    const matches = line.matchAll(
      /(?<!<)<<(?!<)(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/gu,
    );
    for (const match of matches) {
      const delim = match[2] ?? match[3] ?? match[4];
      if (delim) pending.push({ delim, stripTabs: match[1] === "-" });
    }
  }
  return kept.join("\n");
}

function findTeamHubTail(segment, powerShell) {
  let rest = segment.trim();
  let hadParen = false;
  while (rest.length > 0) {
    const next = rest.replace(
      powerShell
        ? /^(?:(?:\$\(|\()+\s*|\$[A-Za-z_][A-Za-z0-9_:]*\s*=\s*|[A-Za-z_][A-Za-z0-9_]*=\S*\s+)/u
        : /^(?:(?:\$\(|\()+\s*|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"'`]*)\s+)/u,
      "",
    );
    if (next.length >= rest.length) break;
    if (/^(?:\$\(|\()/u.test(rest)) hadParen = true;
    rest = next;
  }
  let sawCallOp = false;
  if (powerShell) {
    const next = rest.replace(/^(?:&\s*|\.\s+)/u, "");
    if (next.length < rest.length) {
      sawCallOp = true;
      rest = next;
    }
  }
  let program;
  let tail;
  if (rest.startsWith('"') || rest.startsWith("'")) {
    if (powerShell && !sawCallOp) return undefined;
    const close = rest.indexOf(rest[0], 1);
    if (close < 0) return undefined;
    program = rest.slice(1, close);
    tail = rest.slice(close + 1);
  } else {
    const match = /^(\S+)([\s\S]*)$/u.exec(rest);
    if (!match) return undefined;
    program = match[1];
    tail = match[2];
  }
  const base = win32.basename(program.replace(/[\\/]+$/u, "")).toLowerCase();
  if (base !== "teamhub" && base !== "teamhub.exe" && base !== "teamhub.cmd") {
    return undefined;
  }
  const trimmedTail = tail.trim();
  return hadParen ? trimmedTail.replace(/\s*\)+$/u, "") : trimmedTail;
}

function stripQuotedText(text, powerShell) {
  return text.replace(
    powerShell
      ? /'(?:''|[^'])*'|"(?:`.|""|[^"`])*"/gu
      : /'[^']*'|"(?:\\.|[^"\\])*"/gu,
    '""',
  );
}

/**
 * Normalizes a bash or powershell command into a retry signature for the
 * consecutive-failure loop guard. Help/schema lookups return undefined so
 * checking flags never counts toward or triggers a block.
 */
export function shellFailureSignature(toolName, command) {
  if (
    (toolName !== "bash" && toolName !== "powershell") ||
    typeof command !== "string"
  ) {
    return undefined;
  }
  let effective = command;
  if (toolName === "bash" && effective.startsWith(PIPEFAIL_PREFIX)) {
    effective = effective.slice(PIPEFAIL_PREFIX.length);
  }
  const trimmed = effective.trim();
  if (!trimmed) return undefined;
  const powerShell = toolName === "powershell";
  const cleaned = stripHereBodies(effective, powerShell).replace(
    powerShell ? /`[ \t]*\r?\n/gu : /\\\r?\n/gu,
    powerShell ? " " : "",
  );
  const segments = cleaned
    .split(/(?:\r?\n|;|&&|\|\||\|&|\||[{}])/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith("#"));
  let lastTeamHubTail;
  for (const segment of segments) {
    const tail = findTeamHubTail(segment, powerShell);
    if (tail !== undefined) lastTeamHubTail = tail;
  }
  if (lastTeamHubTail !== undefined) {
    const unquotedTail = stripQuotedText(lastTeamHubTail, powerShell).trim();
    const words = unquotedTail ? unquotedTail.split(/\s+/u) : [];
    if (
      words.some(
        (word) => word === "--help" || word === "-h" || word === "--schema",
      )
    ) {
      return undefined;
    }
    const subcommands = [];
    for (const word of words) {
      if (!TEAMHUB_SUBCOMMAND_PATTERN.test(word) || subcommands.length >= 2) {
        break;
      }
      subcommands.push(word);
    }
    return subcommands.length > 0
      ? `teamhub ${subcommands.join(" ")}`
      : "teamhub";
  }
  if (
    segments.length === 1 &&
    stripQuotedText(segments[0], powerShell)
      .split(/\s+/u)
      .some((word) => word === "--help" || word === "--schema")
  ) {
    return undefined;
  }
  return `${toolName}:${trimmed.replace(/\s+/gu, " ")}`;
}

const FAILURE_LOOP_WARN_THRESHOLD = 3;
const FAILURE_LOOP_BLOCK_THRESHOLD = 5;
const MCP_UI_GUARD_BLOCK_THRESHOLD = 2;
const MCP_UI_IDENTICAL_WARN_THRESHOLD = 2;
const MCP_UI_IDENTICAL_BLOCK_THRESHOLD = 3;
const MCP_UI_TOTAL_WARN_THRESHOLD = 4;
const MCP_UI_TOTAL_BLOCK_THRESHOLD = 6;
const PURE_UI_HELP_PATTERN =
  /^(?:return\s+)?await\s+ui\.help\((?:\s*['"][A-Za-z0-9_-]*['"]\s*)?\)\s*;?$/u;

function isPureUiHelpCall(input) {
  return (
    typeof input?.code === "string" &&
    PURE_UI_HELP_PATTERN.test(input.code.trim())
  );
}

function uiExecCodeSignature(input) {
  const code = typeof input?.code === "string" ? input.code.trim() : "";
  return `mcp__computer__ui_exec:code:${code}`;
}

class FailureLoopTracker {
  #streakSignature = "";
  #streakCount = 0;
  #uiConsecutiveErrors = 0;

  reset() {
    this.#streakSignature = "";
    this.#streakCount = 0;
    this.#uiConsecutiveErrors = 0;
  }

  beforeToolCall(event) {
    if (event?.toolName === "mcp__computer__ui_exec") {
      if (isPureUiHelpCall(event.input)) {
        return undefined;
      }
      if (
        this.#streakSignature === "mcp__computer__ui_exec:guard" &&
        this.#streakCount >= MCP_UI_GUARD_BLOCK_THRESHOLD
      ) {
        return {
          block: true,
          reason: `[Linger loop guard] Blocked after ${this.#streakCount} consecutive guard failures of mcp__computer__ui_exec. Stop calling ui_exec; switch to bash/teamhub or reply directly to the user.`,
        };
      }
      const codeSig = uiExecCodeSignature(event.input);
      if (
        codeSig === this.#streakSignature &&
        this.#streakCount >= MCP_UI_IDENTICAL_BLOCK_THRESHOLD
      ) {
        return {
          block: true,
          reason: `[Linger loop guard] Blocked after ${this.#streakCount} consecutive failures of the same mcp__computer__ui_exec script. Stop retrying it; inspect ui.help(), change approach, or explain the blocker to the user.`,
        };
      }
      if (this.#uiConsecutiveErrors >= MCP_UI_TOTAL_BLOCK_THRESHOLD) {
        return {
          block: true,
          reason: `[Linger loop guard] Blocked after ${this.#uiConsecutiveErrors} consecutive mcp__computer__ui_exec errors. Stop calling ui_exec; inspect ui.help(), switch to bash/teamhub, or explain the blocker to the user.`,
        };
      }
      return undefined;
    }
    if (event?.toolName !== "bash" && event?.toolName !== "powershell") {
      return undefined;
    }
    const signature = shellFailureSignature(
      event.toolName,
      event.input?.command,
    );
    if (
      signature &&
      signature === this.#streakSignature &&
      this.#streakCount >= FAILURE_LOOP_BLOCK_THRESHOLD
    ) {
      const isTeamHub = signature.startsWith("teamhub");
      return {
        block: true,
        reason: isTeamHub
          ? `[Linger loop guard] Blocked after ${this.#streakCount} consecutive failures of ${signature}. Stop retrying minor variations: run "${signature} --help" to check file/stdin flags, change approach (for example write input files with the write tool), or stop and explain the blocker to the user.`
          : `[Linger loop guard] Blocked after ${this.#streakCount} consecutive failures of ${signature}. Do not keep retrying the same failing command; inspect the error, change approach, or stop and explain the blocker to the user.`,
      };
    }
    return undefined;
  }

  onToolResult(event) {
    if (event?.isError !== true) {
      // Never let ui_reset defeat an active ui_exec failure streak, and keep
      // pure ui.help() lookups from clearing an active zero-action guard streak.
      if (event?.toolName === "mcp__computer__ui_reset") {
        return undefined;
      }
      if (
        event?.toolName === "mcp__computer__ui_exec" &&
        this.#streakSignature === "mcp__computer__ui_exec:guard" &&
        isPureUiHelpCall(event.input)
      ) {
        return undefined;
      }
      this.#streakSignature = "";
      this.#streakCount = 0;
      this.#uiConsecutiveErrors = 0;
      return undefined;
    }
    if (event.toolName === "mcp__computer__ui_exec") {
      this.#uiConsecutiveErrors += 1;
      // Pi's convertMcpResult wraps the entire MCP CallToolResult inside
      // event.structuredContent, so MCP structuredContent is nested one level.
      const innerStructured =
        event.structuredContent?.structuredContent ?? event.structuredContent;
      const errorCode =
        typeof innerStructured?.error_code === "string"
          ? innerStructured.error_code
          : "";
      const isGuardErr =
        errorCode === "UI_NO_ACTION" || errorCode === "UI_LOOP_GUARD";
      const sig = isGuardErr
        ? "mcp__computer__ui_exec:guard"
        : uiExecCodeSignature(event.input);
      if (sig === this.#streakSignature) {
        this.#streakCount += 1;
      } else {
        this.#streakSignature = sig;
        this.#streakCount = 1;
      }
      const warnIdentical =
        !isGuardErr && this.#streakCount === MCP_UI_IDENTICAL_WARN_THRESHOLD;
      const warnTotal =
        this.#uiConsecutiveErrors === MCP_UI_TOTAL_WARN_THRESHOLD;
      if (warnIdentical || warnTotal) {
        const existingContent = Array.isArray(event.content)
          ? event.content
          : [];
        const msg = warnIdentical
          ? `\n\n[Linger loop guard] mcp__computer__ui_exec failed ${this.#streakCount} times in a row with the same script. Do not retry the same code or call ui_reset; inspect ui.help(), change approach, or reply directly to the user.`
          : `\n\n[Linger loop guard] mcp__computer__ui_exec has failed ${this.#uiConsecutiveErrors} times in a row. Stop guessing; inspect ui.help(), switch to bash/teamhub, or report the blocker to the user.`;
        return {
          content: [...existingContent, { type: "text", text: msg }],
          ...(event.structuredContent !== undefined
            ? { structuredContent: event.structuredContent }
            : {}),
        };
      }
      return undefined;
    }
    if (event.toolName !== "bash" && event.toolName !== "powershell") {
      return undefined;
    }
    const signature = shellFailureSignature(
      event.toolName,
      event.input?.command,
    );
    if (!signature) {
      return undefined;
    }
    if (signature === this.#streakSignature) {
      this.#streakCount += 1;
    } else {
      this.#streakSignature = signature;
      this.#streakCount = 1;
    }
    if (this.#streakCount === FAILURE_LOOP_WARN_THRESHOLD) {
      const existingContent = Array.isArray(event.content) ? event.content : [];
      const isTeamHub = signature.startsWith("teamhub");
      const guidance = isTeamHub
        ? `Do not keep retrying minor quoting or syntax tweaks; check "${signature} --help" for file/stdin options, change approach, or report the blocker.`
        : "Do not keep retrying the same failing command; inspect the error, change approach, or report the blocker.";
      return {
        content: [
          ...existingContent,
          {
            type: "text",
            text: `\n\n[Linger loop guard] ${signature} has failed ${this.#streakCount} times in a row. ${guidance}`,
          },
        ],
        ...(event.structuredContent !== undefined
          ? { structuredContent: event.structuredContent }
          : {}),
      };
    }
    return undefined;
  }
}

export function createFailureLoopTracker() {
  return new FailureLoopTracker();
}

const managedMcpExtension = createMcpExtension({
  // Managed servers register through the extension API so a resident process
  // can attach or replace them between Runs without restarting Pi.
  loadConfig: () => ({ servers: [], autoEnableCodemode: false, errors: [] }),
  updateConfig: () => {
    throw new Error("Operation MCP configuration is immutable");
  },
});

// PERMISSION_REVIEW names the Daemon's review dialog. Pi forwards the dialog
// over RPC; the Daemon answers with a JSON verdict, {"allow", "message"}.
export const PERMISSION_REVIEW = "linger.permission_review";

// MCP_SYNC_COMMAND reloads the managed MCP config file into a resident Pi
// process before a Run adopts it; MCP_SYNC_DIALOG reports its structured result.
export const MCP_SYNC_COMMAND = "linger-sync-mcp";
export const MCP_SYNC_DIALOG = "linger.mcp_sync";

// reviewedTool reports whether a call goes to the Daemon's permission review:
// shell commands and MCP tools.
export function reviewedTool(toolName) {
  return (
    toolName === "bash" ||
    toolName === "powershell" ||
    toolName.startsWith("mcp__")
  );
}

export const PIPEFAIL_PREFIX =
  'if [ -n "${BASH_VERSION:-}${ZSH_VERSION:-}" ]; then set -o pipefail; fi\n';

/**
 * Enables pipefail for each bash call without spawning an extra subshell,
 * guarded on BASH_VERSION/ZSH_VERSION so a POSIX sh fallback without pipefail
 * does not abort. Runs only after the shell text check and permission review
 * pass so reviewers and allowlists inspect the original command. Under
 * pipefail, pipelines whose downstream reader closes early (such as | head)
 * can exit with SIGPIPE (141); a command that wants to opt out can run
 * `set +o pipefail`.
 */
export function enablePipefail(event) {
  if (event.toolName !== "bash") return;
  const command = event.input?.command;
  if (typeof command !== "string" || command.startsWith(PIPEFAIL_PREFIX))
    return;
  event.input.command = `${PIPEFAIL_PREFIX}${command}`;
}

// reviewToolCall asks the Daemon about one call and blocks it unless the
// verdict allows it. A missing or unreadable answer blocks the call.
// The Daemon allows every call of a Run without permission review.
export async function reviewToolCall(event, ui, signal) {
  if (!reviewedTool(event.toolName)) return undefined;
  const answer = await ui.input(
    PERMISSION_REVIEW,
    JSON.stringify({ toolName: event.toolName, input: event.input ?? {} }),
    signal ? { signal } : undefined,
  );
  let verdict;
  try {
    verdict = JSON.parse(answer ?? "");
  } catch {
    verdict = undefined;
  }
  if (verdict?.allow === true) return undefined;
  return {
    block: true,
    reason:
      typeof verdict?.message === "string" && verdict.message
        ? verdict.message
        : `${event.toolName} was not approved`,
  };
}

function computeDeferredActiveTools(pi, servers, current) {
  const deferredPrefixes = servers
    .filter((server) => server?.config?.exposure === "deferred")
    .map((server) => `mcp__${server.name.replace(/[^A-Za-z0-9_]/g, "_")}__`);
  const hasDirect = servers.some(
    (server) => server?.config?.exposure === "direct",
  );
  const hasDeferred = deferredPrefixes.length > 0;
  let next = hasDeferred
    ? current.filter(
        (name) => !deferredPrefixes.some((prefix) => name.startsWith(prefix)),
      )
    : current;
  if (hasDeferred && !next.includes("tool_search")) {
    const hasToolSearch =
      typeof pi.getAllTools === "function" &&
      pi.getAllTools().some((tool) => tool.name === "tool_search");
    if (hasToolSearch) {
      next = [...next, "tool_search"];
    }
  } else if (!hasDeferred && next.includes("tool_search")) {
    next = next.filter((name) => name !== "tool_search");
  }
  return { next, hasDirect, hasDeferred };
}

/**
 * Mounts Pi's MCP extension behind the managed config file and registers the
 * sync command a resident Pi process uses when a Run attaches or changes its
 * MCP servers.
 */
export async function mountManagedMcp(
  pi,
  configPath,
  mountExtension = managedMcpExtension,
) {
  const pendingChanges = [];
  let syncError = "";
  const shadow = (target, props) =>
    Object.create(
      target,
      Object.fromEntries(
        Object.entries(props).map(([key, value]) => [
          key,
          { value, enumerable: true, configurable: true },
        ]),
      ),
    );
  const mcpPi = shadow(pi, {
    on: (event, handler) => {
      if (event !== "mcp_servers_change") return pi.on(event, handler);
      return pi.on(event, (ev, ctx) => {
        let pending;
        try {
          // Only hard runtime errors fail warm attach; per-server connection
          // warnings pass through just as they do on a cold start.
          const wrappedUi = shadow(ctx.ui, {
            notify: (message, type) => {
              if (type === "error") {
                const text = String(message ?? "").trim();
                if (text)
                  syncError = syncError ? `${syncError}\n${text}` : text;
              }
              ctx.ui.notify(message, type);
            },
          });
          pending = Promise.resolve(
            handler(ev, shadow(ctx, { ui: wrappedUi })),
          );
        } catch (error) {
          pending = Promise.reject(error);
        }
        pendingChanges.push(pending);
        return pending;
      });
    },
  });

  await mountExtension(mcpPi);
  for (const entry of loadManagedMcpConfig(configPath).servers) {
    pi.registerMcpServer(entry.name, entry.config);
  }

  const awaitChanges = async (mutated, phase) => {
    if (mutated === 0) return;
    if (pendingChanges.length === 0) {
      throw new Error(`MCP server change handler did not run on ${phase}`);
    }
    await Promise.all(pendingChanges.splice(0));
  };

  const sync = async () => {
    const desired = new Map(
      loadManagedMcpConfig(configPath).servers.map((entry) => [
        entry.name,
        entry.config,
      ]),
    );
    pendingChanges.length = 0;
    let removed = 0;
    for (const existing of pi.getMcpServers()) {
      const wanted = desired.get(existing.name);
      if (
        wanted &&
        JSON.stringify(existing.config) === JSON.stringify(wanted)
      ) {
        continue;
      }
      pi.unregisterMcpServer(existing.name);
      removed += 1;
    }
    await awaitChanges(removed, "removal");

    syncError = "";
    pendingChanges.length = 0;
    const remaining = new Map(
      pi
        .getMcpServers()
        .map((server) => [server.name, JSON.stringify(server.config)]),
    );
    let added = 0;
    for (const [name, config] of desired) {
      if (remaining.get(name) === JSON.stringify(config)) continue;
      pi.registerMcpServer(name, config);
      added += 1;
    }
    await awaitChanges(added, "registration");
    // Reset deferred MCP tools between Runs on a resident Pi process so a
    // subsequent non-UI Run starts clean without inheriting ui_exec.
    if (
      typeof pi.getActiveTools === "function" &&
      typeof pi.setActiveTools === "function"
    ) {
      const current = pi.getActiveTools();
      const servers = [...desired.entries()].map(([name, config]) => ({
        name,
        config,
      }));
      const { next } = computeDeferredActiveTools(pi, servers, current);
      if (
        next.length !== current.length ||
        next.some((name, idx) => name !== current[idx])
      ) {
        pi.setActiveTools(next);
      }
    }
    return syncError ? { ok: false, error: syncError } : { ok: true };
  };

  pi.registerCommand(MCP_SYNC_COMMAND, {
    description: "Synchronize managed MCP servers for the adopted Run",
    handler: async (_args, ctx) => {
      let verdict;
      try {
        verdict = await sync();
      } catch (error) {
        verdict = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      await ctx.ui.input(MCP_SYNC_DIALOG, JSON.stringify(verdict));
    },
  });
}

const STRATA_PIN_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const STRATA_PIN_ALLOWED_KEYS = new Set([
  "name",
  "prefill_only",
  "resident",
  "anchor",
]);

/**
 * Validates and normalizes the PolyStrata `strata_pin` payload passed into
 * one-shot Pi warm-up turns via LINGER_PI_STRATA_PIN.
 */
export function parseStrataPinConfig(raw) {
  if (!raw || typeof raw !== "string") {
    return undefined;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid LINGER_PI_STRATA_PIN payload");
  }
  for (const key of Object.keys(parsed)) {
    if (!STRATA_PIN_ALLOWED_KEYS.has(key)) {
      throw new Error(`Unsupported strata_pin field: ${key}`);
    }
  }
  if (
    typeof parsed.name !== "string" ||
    parsed.name === "." ||
    parsed.name === ".." ||
    !STRATA_PIN_NAME_PATTERN.test(parsed.name)
  ) {
    throw new Error("Invalid strata_pin.name");
  }
  if (typeof parsed.prefill_only !== "boolean") {
    throw new Error("Invalid strata_pin.prefill_only");
  }
  const resident = parsed.resident ?? "ram";
  if (resident !== "ram" && resident !== "spill") {
    throw new Error("Invalid strata_pin.resident");
  }
  if (
    parsed.anchor !== undefined &&
    (typeof parsed.anchor !== "string" || parsed.anchor.length === 0)
  ) {
    throw new Error("Invalid strata_pin.anchor");
  }
  return {
    name: parsed.name,
    prefill_only: parsed.prefill_only,
    resident,
    ...(parsed.anchor !== undefined ? { anchor: parsed.anchor } : {}),
  };
}

/**
 * Injects the Bifrost extra-param passthrough header and top-level `strata_pin`
 * object onto Pi provider requests during post-load prefix warm-up.
 */
export function registerStrataPinHooks(pi, pinSpec) {
  pi.on("before_provider_headers", (event) => {
    if (event?.headers && typeof event.headers === "object") {
      event.headers["x-bf-passthrough-extra-params"] = "true";
    }
  });
  pi.on("before_provider_request", (event) => {
    if (!event?.payload || typeof event.payload !== "object") {
      return undefined;
    }
    return {
      ...event.payload,
      strata_pin: pinSpec,
    };
  });
}

export const PROVIDER_REQUEST_STATUS_KEY = "linger.provider_request";

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Extracts the outgoing provider request's effective output-token cap across
 * OpenAI, Anthropic, Google, and Bedrock payload shapes.
 */
export function extractRequestMaxTokens(payload) {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }
  const candidates = [
    payload.max_completion_tokens,
    payload.max_tokens,
    payload.max_output_tokens,
    payload.maxTokens,
    payload.generationConfig?.maxOutputTokens,
    payload.inferenceConfig?.maxTokens,
  ];
  for (const candidate of candidates) {
    const value = positiveInt(candidate);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/**
 * Emits fire-and-forget provider request cap telemetry via ctx.ui.setStatus so
 * the Daemon can tell context-clamped length stops apart from output caps.
 */
export function registerProviderRequestTelemetry(pi) {
  if (typeof pi?.on !== "function") {
    return false;
  }
  pi.on("before_provider_request", (event, ctx) => {
    const requestMaxTokens = extractRequestMaxTokens(event?.payload);
    const modelMaxTokens = positiveInt(ctx?.model?.maxTokens);
    const contextWindow = positiveInt(ctx?.model?.contextWindow);
    if (
      requestMaxTokens === undefined &&
      modelMaxTokens === undefined &&
      contextWindow === undefined
    ) {
      return undefined;
    }
    const meta = {
      ...(requestMaxTokens !== undefined ? { requestMaxTokens } : {}),
      ...(modelMaxTokens !== undefined ? { modelMaxTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
    ctx?.ui?.setStatus?.(PROVIDER_REQUEST_STATUS_KEY, JSON.stringify(meta));
    return undefined;
  });
  return true;
}

export const COMPACTION_FAILURE_STATUS_KEY = "linger.compaction_failure";

const COMPACTION_SUMMARIZATION_OVERHEAD_CHARS = 3600;
const COMPACTION_TURN_PREFIX_OVERHEAD_CHARS = 1600;

const COMPACTION_CLIP_PROFILES = [
  {
    toolCallArgChars: 1500,
    toolResultChars: 1000,
    messageTextChars: 3000,
    dropOldest: false,
  },
  {
    toolCallArgChars: 400,
    toolResultChars: 400,
    messageTextChars: 1200,
    dropOldest: true,
  },
];

const TOO_LONG_ERROR_CODES = new Set([
  "exceed_context_size_error",
  "context_length_exceeded",
  "context_window_exceeded",
  "contextWindowExceeded",
  "prompt_too_long",
  "request_too_large",
]);

const FATAL_ERROR_CODES = new Set([
  "invalid_api_key",
  "authentication_error",
  "authentication_failed",
  "unauthorized",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "model_not_found",
  "model_not_loaded",
  "insufficient_quota",
  "billing",
  "permission_error",
]);

const RETRYABLE_ERROR_CODES = new Set([
  "provider_transport_failure",
  "server_error",
  "overloaded_error",
  "service_unavailable",
  "unavailable_error",
  "rate_limit_exceeded",
  "rate_limit",
  "rate_limit_error",
  "too_many_requests",
  "RESOURCE_EXHAUSTED",
  "UNAVAILABLE",
  "INTERNAL",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const FATAL_HTTP_STATUSES = new Set([401, 403, 404]);
const RETRYABLE_HTTP_STATUSES = new Set([
  408, 429, 500, 502, 503, 504, 520, 524,
]);
const STRUCTURED_HTTP_STATUS_KEYS = [
  "status",
  "statusCode",
  "httpStatusCode",
  "http_status_code",
];
const STRUCTURED_HTTP_PREFIX_PATTERNS = [
  /^([45][0-9]{2})(?::\s|\s+\{|\s+status code\b)/,
  /^[A-Za-z][A-Za-z0-9._ -]{0,63}\(([45][0-9]{2})\):\s/,
];

/**
 * Estimates tokens from UTF-8 byte length so multi-byte non-ASCII text does
 * not undercount compared to UTF-16 code-unit length.
 */
export function estimateUtf8Tokens(text) {
  if (typeof text !== "string" || text.length === 0) {
    return 0;
  }
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

/**
 * Computes the safety buffer reserved for summarization output tokens and
 * tokenizer/overhead variance inside `contextWindow`.
 */
export function compactionBufferTokens(contextWindow) {
  if (!positiveInt(contextWindow)) {
    return 0;
  }
  const outputReserve = Math.min(4096, Math.floor(contextWindow / 4));
  const safetyMargin = Math.max(2048, Math.floor(contextWindow * 0.15));
  return Math.min(
    Math.floor(contextWindow * 0.4),
    outputReserve + safetyMargin,
  );
}

/**
 * Estimates the outbound summarization request tokens for `preparation` across
 * both main history summarization and split-turn prefix summarization.
 */
export function estimateCompactionTokens(preparation, customInstructions) {
  const messagesToSummarize = Array.isArray(preparation?.messagesToSummarize)
    ? preparation.messagesToSummarize
    : [];
  const turnPrefixMessages = Array.isArray(preparation?.turnPrefixMessages)
    ? preparation.turnPrefixMessages
    : [];
  const previousSummary =
    typeof preparation?.previousSummary === "string"
      ? preparation.previousSummary
      : "";
  const customText =
    typeof customInstructions === "string" ? customInstructions : "";

  let historyTokens = 0;
  if (messagesToSummarize.length > 0) {
    const serializedHistory = serializeConversation(
      convertToLlm(messagesToSummarize),
    );
    historyTokens =
      estimateUtf8Tokens(serializedHistory) +
      estimateUtf8Tokens(previousSummary) +
      estimateUtf8Tokens(customText) +
      Math.ceil(COMPACTION_SUMMARIZATION_OVERHEAD_CHARS / 4);
  }

  let turnPrefixTokens = 0;
  if (preparation?.isSplitTurn && turnPrefixMessages.length > 0) {
    const serializedTurnPrefix = serializeConversation(
      convertToLlm(turnPrefixMessages),
    );
    turnPrefixTokens =
      estimateUtf8Tokens(serializedTurnPrefix) +
      estimateUtf8Tokens(customText) +
      Math.ceil(COMPACTION_TURN_PREFIX_OVERHEAD_CHARS / 4);
  }

  return {
    maxRequestTokens: Math.max(historyTokens, turnPrefixTokens),
    historyTokens,
    turnPrefixTokens,
  };
}

function safeSlicePrefix(text, len) {
  if (len <= 0) return "";
  if (len >= text.length) return text;
  const code = text.charCodeAt(len - 1);
  return code >= 0xd800 && code <= 0xdbff
    ? text.slice(0, len - 1)
    : text.slice(0, len);
}

function safeSliceSuffix(text, len) {
  if (len <= 0) return "";
  if (len >= text.length) return text;
  const start = text.length - len;
  const code = text.charCodeAt(start);
  return code >= 0xdc00 && code <= 0xdfff
    ? text.slice(start + 1)
    : text.slice(start);
}

function truncateHeadTail(text, maxChars) {
  if (typeof text !== "string" || text.length <= maxChars) {
    return text;
  }
  const omitted = text.length - maxChars;
  const marker = `\n[... ${omitted} chars omitted for compaction]\n`;
  if (maxChars <= 64) {
    return `${safeSlicePrefix(text, maxChars)}${marker}`;
  }
  const headLen = Math.ceil(maxChars * 0.6);
  const tailLen = maxChars - headLen;
  return `${safeSlicePrefix(text, headLen)}${marker}${safeSliceSuffix(text, tailLen)}`;
}

function clipContentArray(content, maxChars) {
  if (!Array.isArray(content)) {
    return typeof content === "string"
      ? truncateHeadTail(content, maxChars)
      : content;
  }
  return content.map((block) => {
    if (
      block &&
      typeof block === "object" &&
      block.type === "text" &&
      typeof block.text === "string"
    ) {
      return { ...block, text: truncateHeadTail(block.text, maxChars) };
    }
    return block;
  });
}

function clipToolCallArguments(args, maxChars) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const clipped = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      clipped[key] = truncateHeadTail(value, maxChars);
    } else if (value !== null && typeof value === "object") {
      const json = JSON.stringify(value);
      clipped[key] =
        typeof json === "string" && json.length > maxChars
          ? truncateHeadTail(json, maxChars)
          : value;
    } else {
      clipped[key] = value;
    }
  }
  return clipped;
}

function clipCompactionMessage(message, profile) {
  if (!message || typeof message !== "object") {
    return message;
  }
  switch (message.role) {
    case "user":
      return {
        ...message,
        content: clipContentArray(message.content, profile.messageTextChars),
      };
    case "toolResult":
      return {
        ...message,
        content: clipContentArray(message.content, profile.toolResultChars),
      };
    case "assistant": {
      if (!Array.isArray(message.content)) {
        return { ...message };
      }
      const nextContent = [];
      for (const block of message.content) {
        if (!block || typeof block !== "object") {
          nextContent.push(block);
          continue;
        }
        if (block.type === "text" && typeof block.text === "string") {
          nextContent.push({
            ...block,
            text: truncateHeadTail(block.text, profile.messageTextChars),
          });
          continue;
        }
        if (block.type === "toolCall") {
          nextContent.push({
            ...block,
            arguments: clipToolCallArguments(
              block.arguments,
              profile.toolCallArgChars,
            ),
          });
          continue;
        }
        nextContent.push(block);
      }
      return { ...message, content: nextContent };
    }
    case "bashExecution":
      return {
        ...message,
        ...(typeof message.output === "string"
          ? {
              output: truncateHeadTail(message.output, profile.toolResultChars),
            }
          : {}),
      };
    case "custom":
      return {
        ...message,
        content: clipContentArray(message.content, profile.messageTextChars),
      };
    case "branchSummary":
    case "compactionSummary":
      return {
        ...message,
        ...(typeof message.summary === "string"
          ? {
              summary: truncateHeadTail(
                message.summary,
                profile.messageTextChars,
              ),
            }
          : {}),
      };
    default:
      return { ...message };
  }
}

function estimateSerializedMessagesTokens(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return 0;
  }
  return estimateUtf8Tokens(serializeConversation(convertToLlm(messages)));
}

function trimOldestMessagesToTarget(messages, fixedTokens, targetTokens) {
  if (messages.length <= 1 || !positiveInt(targetTokens)) {
    return messages;
  }
  if (
    estimateSerializedMessagesTokens(messages) + fixedTokens <=
    targetTokens
  ) {
    return messages;
  }
  if (
    estimateSerializedMessagesTokens(messages.slice(messages.length - 1)) +
      fixedTokens >
    targetTokens
  ) {
    return messages.slice(messages.length - 1);
  }
  let lo = 0;
  let hi = messages.length - 1;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (
      estimateSerializedMessagesTokens(messages.slice(mid)) + fixedTokens <=
      targetTokens
    ) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return messages.slice(hi);
}

/**
 * Returns a non-mutating clipped copy of `preparation`, or `null` when
 * nothing remains or aggressive clipping still cannot fit `targetTokens`.
 */
export function clipCompactionPreparation(
  preparation,
  level,
  targetTokens,
  customInstructions,
) {
  if (!preparation || typeof preparation !== "object") {
    return null;
  }
  const profile = COMPACTION_CLIP_PROFILES[level >= 1 ? 1 : 0];
  let messagesToSummarize = Array.isArray(preparation.messagesToSummarize)
    ? preparation.messagesToSummarize.map((msg) =>
        clipCompactionMessage(msg, profile),
      )
    : [];
  let turnPrefixMessages = Array.isArray(preparation.turnPrefixMessages)
    ? preparation.turnPrefixMessages.map((msg) =>
        clipCompactionMessage(msg, profile),
      )
    : [];

  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
    return null;
  }

  let clipped = {
    ...preparation,
    messagesToSummarize,
    turnPrefixMessages,
  };

  if (!profile.dropOldest) {
    return clipped;
  }

  const previousSummary =
    typeof clipped.previousSummary === "string" ? clipped.previousSummary : "";
  const customText =
    typeof customInstructions === "string" ? customInstructions : "";
  const historyFixedTokens =
    estimateUtf8Tokens(previousSummary) +
    estimateUtf8Tokens(customText) +
    Math.ceil(COMPACTION_SUMMARIZATION_OVERHEAD_CHARS / 4);
  messagesToSummarize = trimOldestMessagesToTarget(
    messagesToSummarize,
    historyFixedTokens,
    targetTokens,
  );

  if (clipped.isSplitTurn) {
    const turnPrefixFixedTokens =
      estimateUtf8Tokens(customText) +
      Math.ceil(COMPACTION_TURN_PREFIX_OVERHEAD_CHARS / 4);
    turnPrefixMessages = trimOldestMessagesToTarget(
      turnPrefixMessages,
      turnPrefixFixedTokens,
      targetTokens,
    );
  }

  clipped = {
    ...clipped,
    messagesToSummarize,
    turnPrefixMessages,
  };

  const finalTokens = estimateCompactionTokens(
    clipped,
    customInstructions,
  ).maxRequestTokens;
  if (positiveInt(targetTokens) && finalTokens > targetTokens) {
    return null;
  }
  return clipped;
}

/**
 * Applies the 3-tier pre-compaction admission check:
 * Tier 1 (> contextWindow): unexecutable;
 * Tier 2 (> contextWindow - buffer): soft-clip and re-check;
 * Tier 3 (<= contextWindow - buffer): executable.
 */
export function evaluateCompactionAdmission(
  preparation,
  contextWindow,
  customInstructions,
) {
  if (!preparation || !positiveInt(contextWindow)) {
    return {
      executable: false,
      tier: 1,
      estimatedTokens: 0,
      contextWindow: contextWindow ?? 0,
      safeLimit: 0,
    };
  }
  const buffer = compactionBufferTokens(contextWindow);
  const safeLimit = contextWindow - buffer;
  const estimated = estimateCompactionTokens(
    preparation,
    customInstructions,
  ).maxRequestTokens;

  if (estimated > contextWindow) {
    return {
      executable: false,
      tier: 1,
      estimatedTokens: estimated,
      contextWindow,
      safeLimit,
    };
  }

  if (estimated > safeLimit) {
    const clipped = clipCompactionPreparation(
      preparation,
      0,
      safeLimit,
      customInstructions,
    );
    const clippedTokens = clipped
      ? estimateCompactionTokens(clipped, customInstructions).maxRequestTokens
      : Number.POSITIVE_INFINITY;
    if (!clipped || clippedTokens > safeLimit) {
      return {
        executable: false,
        tier: 2,
        estimatedTokens: estimated,
        clippedTokens,
        contextWindow,
        safeLimit,
      };
    }
    return {
      executable: true,
      tier: 2,
      preparation: clipped,
      estimatedTokens: clippedTokens,
      contextWindow,
      safeLimit,
    };
  }

  return {
    executable: true,
    tier: 3,
    preparation,
    estimatedTokens: estimated,
    contextWindow,
    safeLimit,
  };
}

function isHttpErrorStatus(value) {
  return Number.isInteger(value) && value >= 400 && value <= 599;
}

function extractBalancedJsonObject(text, startIndex) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIndex, i + 1);
      }
    }
  }
  return undefined;
}

function collectStructuredFieldsFromObject(obj, state) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return;
  }
  for (const key of STRUCTURED_HTTP_STATUS_KEYS) {
    if (isHttpErrorStatus(obj[key]) && state.statusCode === undefined) {
      state.statusCode = obj[key];
    }
  }
  if (isHttpErrorStatus(obj.code) && state.statusCode === undefined) {
    state.statusCode = obj.code;
  }
  for (const key of ["code", "errorCode", "error_code", "type", "reason"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) {
      state.tokens.add(value.trim());
    } else if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      !isHttpErrorStatus(value)
    ) {
      state.tokens.add(String(value));
    }
  }
}

function extractStructuredFieldsFromText(text, state) {
  if (typeof text !== "string" || !text.trim()) {
    return;
  }
  const trimmed = text.trim();
  if (state.statusCode === undefined) {
    for (const pattern of STRUCTURED_HTTP_PREFIX_PATTERNS) {
      const match = trimmed.match(pattern);
      if (match) {
        const parsed = Number.parseInt(match[1], 10);
        if (isHttpErrorStatus(parsed)) {
          state.statusCode = parsed;
          break;
        }
      }
    }
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== "{") {
      continue;
    }
    const candidate = extractBalancedJsonObject(trimmed, i);
    if (!candidate) {
      break;
    }
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (
          parsed.error &&
          typeof parsed.error === "object" &&
          !Array.isArray(parsed.error)
        ) {
          collectStructuredFieldsFromObject(parsed.error, state);
        }
        collectStructuredFieldsFromObject(parsed, state);
        return;
      }
    } catch {
      // Keep scanning in case a non-JSON brace precedes an embedded JSON object.
    }
  }
}

function isPlainRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function extractProviderStreamErrorEvent(streamEvent) {
  if (!isPlainRecord(streamEvent)) {
    return undefined;
  }
  if (streamEvent.type === "error") {
    return isPlainRecord(streamEvent.error) ? streamEvent.error : streamEvent;
  }
  if (streamEvent.type === "response.failed") {
    return isPlainRecord(streamEvent.response?.error)
      ? streamEvent.response.error
      : undefined;
  }
  return undefined;
}

/**
 * Classifies a compaction failure strictly from structured fields (stopReason,
 * HTTP status codes, and API/runtime error codes) without matching error prose.
 */
export function classifyCompactionError(response, error, signal, streamError) {
  if (
    signal?.aborted ||
    response?.stopReason === "aborted" ||
    error?.name === "AbortError"
  ) {
    return { kind: "aborted" };
  }
  if (response?.stopReason === "length") {
    return { kind: "too_long" };
  }

  const state = {
    statusCode: undefined,
    tokens: new Set(),
  };

  if (Array.isArray(response?.diagnostics)) {
    for (const entry of response.diagnostics) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      if (
        entry.type === "provider_transport_failure" &&
        typeof entry.details?.fallbackTransport === "string" &&
        entry.details.fallbackTransport.trim() !== ""
      ) {
        continue;
      }
      collectStructuredFieldsFromObject(entry.details, state);
      collectStructuredFieldsFromObject(entry.error, state);
      if (entry.type === "provider_transport_failure") {
        state.tokens.add(entry.type);
      }
    }
  }

  if (isPlainRecord(streamError)) {
    if (isPlainRecord(streamError.error)) {
      collectStructuredFieldsFromObject(streamError.error, state);
    }
    collectStructuredFieldsFromObject(streamError, state);
  }

  extractStructuredFieldsFromText(response?.errorMessage, state);
  extractStructuredFieldsFromText(
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : undefined,
    state,
  );

  if (state.statusCode === undefined) {
    if (isHttpErrorStatus(error?.status)) {
      state.statusCode = error.status;
    } else if (isHttpErrorStatus(error?.statusCode)) {
      state.statusCode = error.statusCode;
    }
  }
  for (const code of [error?.code, error?.cause?.code]) {
    if (typeof code === "string" && code.trim()) {
      state.tokens.add(code.trim());
    }
  }

  if (
    state.statusCode === 413 ||
    [...state.tokens].some((token) => TOO_LONG_ERROR_CODES.has(token))
  ) {
    return { kind: "too_long" };
  }
  if (
    FATAL_HTTP_STATUSES.has(state.statusCode) ||
    [...state.tokens].some((token) => FATAL_ERROR_CODES.has(token))
  ) {
    return { kind: "fatal" };
  }
  if (
    RETRYABLE_HTTP_STATUSES.has(state.statusCode) ||
    [...state.tokens].some((token) => RETRYABLE_ERROR_CODES.has(token))
  ) {
    return { kind: "retryable" };
  }
  if (state.statusCode === 400) {
    return { kind: "too_long" };
  }
  return { kind: "fatal" };
}

/**
 * Runs 3-tier compaction admission followed by at most 2 compression attempts:
 * one retry with aggressive clipping on `too_long`, or one plain retry on a
 * transient retryable error.
 */
export async function runGuardedCompaction({
  preparation,
  contextWindow,
  customInstructions,
  signal,
  conductCompress,
}) {
  const admission = evaluateCompactionAdmission(
    preparation,
    contextWindow,
    customInstructions,
  );
  if (!admission.executable) {
    return {
      status: "unexecutable",
      detail: `Compaction input (${admission.estimatedTokens} estimated tokens) cannot fit within context window (${admission.contextWindow})`,
      admission,
    };
  }

  let currentPrep = admission.preparation;
  const aggressiveTarget = Math.max(
    1024,
    Math.floor(admission.safeLimit * 0.65),
  );
  let lastKind = "fatal";
  let lastDetail = "Pi compaction failed";

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = await conductCompress(currentPrep, attempt);
    if (outcome?.ok) {
      return {
        status: "compacted",
        compaction: outcome.compaction,
        attempts: attempt + 1,
      };
    }
    const classified = classifyCompactionError(
      outcome?.response,
      outcome?.error,
      signal,
      outcome?.streamError,
    );
    lastKind = classified.kind;
    if (typeof outcome?.detail === "string" && outcome.detail.trim()) {
      lastDetail = outcome.detail.trim();
    }
    if (classified.kind === "aborted") {
      return { status: "aborted", attempts: attempt + 1 };
    }
    if (attempt === 1) {
      break;
    }
    if (classified.kind === "too_long") {
      const clipped = clipCompactionPreparation(
        currentPrep,
        1,
        aggressiveTarget,
        customInstructions,
      );
      if (!clipped) {
        break;
      }
      currentPrep = clipped;
      continue;
    }
    if (classified.kind === "retryable") {
      continue;
    }
    break;
  }

  return lastKind === "too_long"
    ? { status: "unexecutable", detail: lastDetail, admission }
    : { status: "failed", detail: lastDetail, admission };
}

function isCleanAgentEndReply(messages) {
  if (!Array.isArray(messages)) {
    return false;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === "assistant") {
      return msg.stopReason === "stop";
    }
  }
  return false;
}

/**
 * Registers the 3-tier compaction admission guard and phase-aware fail-fast
 * short-circuit for compactions that cannot fit within the context window.
 */
export function registerCompactionGuard(pi, { compactFn = compact } = {}) {
  if (typeof pi?.on !== "function") {
    return false;
  }
  let runPhase = "idle";
  let pendingThresholdOverflow = null;
  let lastAgentEndCleanReply = false;

  pi.on("session_start", () => {
    runPhase = "idle";
    pendingThresholdOverflow = null;
    lastAgentEndCleanReply = false;
    return undefined;
  });

  pi.on("agent_settled", () => {
    runPhase = "idle";
    pendingThresholdOverflow = null;
    lastAgentEndCleanReply = false;
    return undefined;
  });

  pi.on("session_before_compact", async (event, ctx) => {
    pendingThresholdOverflow = null;
    const phaseAtStart = runPhase;
    const contextWindow = positiveInt(ctx?.model?.contextWindow);
    if (
      !event?.preparation ||
      !ctx?.model ||
      contextWindow === undefined ||
      typeof ctx?.modelRegistry?.streamSimple !== "function"
    ) {
      return undefined;
    }

    let lastResponse;
    let lastStreamError;
    const wrappedStreamFn = async (model, context, options) => {
      const priorOnProviderStreamEvent = options?.onProviderStreamEvent;
      const wrappedOptions = {
        ...options,
        onProviderStreamEvent: async (streamEvent, streamModel) => {
          const extracted = extractProviderStreamErrorEvent(streamEvent);
          if (extracted) {
            lastStreamError = extracted;
          }
          if (typeof priorOnProviderStreamEvent === "function") {
            await priorOnProviderStreamEvent(streamEvent, streamModel);
          }
        },
      };
      const stream = await ctx.modelRegistry.streamSimple(
        model,
        context,
        wrappedOptions,
      );
      return {
        [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
        result: async () => {
          const response = await stream.result();
          lastResponse = response;
          return response;
        },
      };
    };

    const conductCompress = async (prep) => {
      lastResponse = undefined;
      lastStreamError = undefined;
      try {
        const result = await compactFn(
          prep,
          ctx.model,
          undefined,
          undefined,
          event.customInstructions,
          event.signal,
          ctx.thinkingLevel,
          wrappedStreamFn,
          undefined,
          { enabled: false, maxRetries: 0 },
          undefined,
          undefined,
        );
        if (event.signal?.aborted || lastResponse?.stopReason === "aborted") {
          return {
            ok: false,
            response: lastResponse,
            streamError: lastStreamError,
            detail: "Compaction aborted",
          };
        }
        return { ok: true, compaction: result };
      } catch (error) {
        const detail =
          lastResponse?.errorMessage ||
          (error instanceof Error ? error.message : String(error));
        return {
          ok: false,
          response: lastResponse,
          streamError: lastStreamError,
          error,
          detail,
        };
      }
    };

    const result = await runGuardedCompaction({
      preparation: event.preparation,
      contextWindow,
      customInstructions: event.customInstructions,
      signal: event.signal,
      conductCompress,
    });

    if (result.status === "compacted") {
      return { compaction: result.compaction };
    }
    if (result.status === "aborted") {
      return { cancel: true };
    }
    if (
      result.status === "unexecutable" ||
      (event.reason === "overflow" && result.status === "failed")
    ) {
      if (event.reason === "threshold" && phaseAtStart === "post_run") {
        return { cancel: true };
      }
      if (
        event.reason === "overflow" &&
        phaseAtStart === "post_run" &&
        lastAgentEndCleanReply
      ) {
        return { cancel: true };
      }
      ctx?.ui?.setStatus?.(
        COMPACTION_FAILURE_STATUS_KEY,
        JSON.stringify({
          code: "context_too_long",
          status: result.status,
          reason: event.reason,
          detail: result.detail,
        }),
      );
      if (event.reason === "threshold") {
        if (phaseAtStart === "running" || phaseAtStart === "starting") {
          ctx?.abort?.();
        } else {
          pendingThresholdOverflow = { detail: result.detail };
        }
      }
      return { cancel: true };
    }
    return { cancel: true };
  });

  pi.on("before_agent_start", (_event, ctx) => {
    runPhase = "starting";
    lastAgentEndCleanReply = false;
    if (!pendingThresholdOverflow) {
      return undefined;
    }
    pendingThresholdOverflow = null;
    ctx?.abort?.();
    return undefined;
  });

  pi.on("agent_start", () => {
    runPhase = "running";
    lastAgentEndCleanReply = false;
    pendingThresholdOverflow = null;
    return undefined;
  });

  pi.on("agent_end", (event) => {
    runPhase = "post_run";
    pendingThresholdOverflow = null;
    lastAgentEndCleanReply = isCleanAgentEndReply(event?.messages);
    return undefined;
  });

  return true;
}

// The Daemon loads this extension for every Pi Run to enforce bash pipefail,
// the shell-text-hook check (POSIX bash and Windows PowerShell), the
// consecutive shell failure loop guard, permission review, managed MCP
// servers, and the Windows PowerShell UTF-8 override. The review hook stays on
// because a resident Pi process may serve a reviewed Run after an unreviewed
// one. A call a shell guard refuses never reaches review, and a refused call is
// neither run nor rewritten.
export default async function managedExtension(pi) {
  registerWindowsPowerShellTool(pi);
  registerProviderRequestTelemetry(pi);
  registerCompactionGuard(pi);
  const strataPinConfig = parseStrataPinConfig(strataPinEnvRaw);
  if (strataPinConfig) {
    registerStrataPinHooks(pi, strataPinConfig);
  }
  const failureLoop = createFailureLoopTracker();
  let cachedPowerShell51;
  const isPowerShell51 = () => {
    if (cachedPowerShell51 === undefined) {
      cachedPowerShell51 = isWindowsPowerShell51();
    }
    return cachedPowerShell51;
  };
  pi.on("tool_call", async (event, ctx) => {
    if (strataPinConfig) {
      return { block: true, reason: "prefix warmup does not execute tools" };
    }
    const blocked =
      (await refuseRewrittenShellText(event, shellTextHook, {
        isPowerShell51,
      })) ??
      failureLoop.beforeToolCall(event) ??
      (await reviewToolCall(event, ctx.ui, ctx.signal));
    if (blocked) return blocked;
    enablePipefail(event);
    return undefined;
  });
  pi.on("tool_result", (event) => failureLoop.onToolResult(event));
  if (process.env.LINGER_PI_MANAGED_MCP_CONFIG) {
    if (
      typeof createToolSearchExtension === "function" &&
      typeof pi.registerTool === "function"
    ) {
      createToolSearchExtension()(pi);
    }
    await mountManagedMcp(pi, process.env.LINGER_PI_MANAGED_MCP_CONFIG);
  }
  // Register after mountManagedMcp so createMcpExtension's before_agent_start
  // (waitForDirectServers) finishes initialize + tools/list + registerTool
  // before we sort active tool names or validate warm-up readiness.
  pi.on("before_agent_start", (_event, ctx) => {
    failureLoop.reset();
    if (
      typeof pi.getActiveTools !== "function" ||
      typeof pi.setActiveTools !== "function"
    ) {
      return undefined;
    }
    let current = pi.getActiveTools();
    if (
      process.env.LINGER_PI_MANAGED_MCP_CONFIG &&
      typeof pi.getMcpServers === "function"
    ) {
      const servers = pi.getMcpServers();
      // Always start each new Run (prompt) with deferred MCP tools unloaded,
      // covering resident Pi reuse (when sync() is skipped) and session resumes
      // (where Pi restores previously loaded tools from the transcript).
      const { next, hasDirect, hasDeferred } = computeDeferredActiveTools(
        pi,
        servers,
        current,
      );
      current = next;
      if (strataPinConfig) {
        const missingDirect =
          hasDirect && !current.some((name) => name.startsWith("mcp__"));
        const missingDeferred = hasDeferred && !current.includes("tool_search");
        if (missingDirect || missingDeferred) {
          ctx?.ui?.notify?.(
            "Managed MCP tools did not register before prefix warm-up",
            "error",
          );
          ctx?.abort?.();
          return undefined;
        }
      }
    }
    const sorted = sortActiveToolNames(current);
    const activeBefore = pi.getActiveTools();
    if (
      sorted.length !== activeBefore.length ||
      sorted.some((name, index) => name !== activeBefore[index])
    ) {
      pi.setActiveTools(sorted);
    }
    return undefined;
  });
}
