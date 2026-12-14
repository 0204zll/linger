import { decodeInlineEscapes } from "@linger/document-files/inline-markdown";

// These operations publish a message or card to the Room.
const deliveryOperations = new Set([
  "send",
  "reply",
  "direct",
  "card",
  "sequence",
  "emoji",
  "ask-user",
]);

/** Classifies explicit CLI invocations in native shell text or argv. */
export function isTeamHubMessageDelivery(command: string | string[]): boolean {
  return parseTeamHubMessageDelivery(command) !== undefined;
}

/** Reads only message text that can be recovered without running the shell or reading a file. */
export function extractTeamHubMessageDeliveryText(
  command: string | string[],
): string | undefined {
  return parseTeamHubMessageDelivery(command)?.messageText;
}

interface MessageDelivery {
  messageText?: string;
}

function messageDeliveryFromArgs(
  args: string[],
  literal: boolean,
  body?: string | null,
): MessageDelivery | undefined {
  const parts: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!;
    if (word === "--") break;
    if (word === "--help" || word === "-h" || word === "--schema")
      return undefined;
    if (!word.startsWith("--") || word === "--json" || word === "--continuing")
      continue;
    const equals = word.indexOf("=");
    const flag = equals < 0 ? word : word.slice(0, equals);
    const value = equals < 0 ? args[++index] : word.slice(equals + 1);
    if (!literal) continue;
    if (flag === "--file") {
      if (value === "-" && body != null) parts.push(body);
      else literal = false;
    } else if (flag === "--content") {
      if (value !== undefined) parts.push(decodeInlineEscapes(value));
      else literal = false;
    } else if (
      ["--message", "--message-file", "--messages", "--messages-file"].includes(
        flag,
      )
    ) {
      literal = false;
    }
  }
  const text = parts.join("\n\n");
  return literal && text.trim() ? { messageText: text } : {};
}

function unwrapTeamHubSegments(command: string | string[]): {
  literal: boolean;
  segments: ShellCommand[];
} {
  let segments: ShellCommand[] =
    typeof command === "string"
      ? splitTeamHubCommand(command)
      : [{ words: command }];
  let literal = true;
  const argv = segments[0]?.words;
  if (
    segments.length === 1 &&
    argv?.length === 3 &&
    /(?:^|\/)(?:ba|da|z)?sh$/.test(argv[0]!) &&
    (argv[1] === "-c" || argv[1] === "-lc")
  ) {
    literal = !segments[0]?.shellSyntax;
    segments = splitTeamHubCommand(argv[2]!);
  }
  return { literal, segments };
}

const SHELL_WRAPPERS = new Set([
  "sudo",
  "nice",
  "timeout",
  "stdbuf",
  "caffeinate",
  "env",
]);

function segmentCommandWords(words: readonly string[]): readonly string[] {
  let offset = words[0] === "&" ? 1 : 0;
  while (
    offset < words.length &&
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[offset]!)
  ) {
    offset += 1;
  }
  while (
    offset + 1 < words.length &&
    SHELL_WRAPPERS.has(words[offset]!.split(/[/\\]/).pop() ?? "")
  ) {
    offset += 1;
    while (
      offset + 1 < words.length &&
      (words[offset]!.startsWith("-") ||
        /^[+-]?[0-9][0-9.]*[a-zA-Z]?$/.test(words[offset]!) ||
        /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[offset]!))
    ) {
      offset += 1;
    }
  }
  return words.slice(offset);
}

const TEAMHUB_SCAFFOLDING = new Set([
  "cd",
  "pushd",
  "popd",
  "echo",
  "printf",
  "export",
  "unset",
  "set",
  "true",
  "false",
  ":",
  "sleep",
  "mkdir",
  "cat",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "jq",
  "yq",
  "awk",
  "gawk",
  "sed",
  "cut",
  "tr",
  "wc",
  "sort",
  "uniq",
  "tee",
  "xargs",
  "less",
  "more",
  "bat",
  "nl",
]);

/** Reports whether a shell script or argv invokes the TeamHub CLI. */
export function isTeamHubCommand(command: string | string[]): boolean {
  const { segments } = unwrapTeamHubSegments(command);
  return segments.some((segment) => {
    const [program] = segmentCommandWords(segment.words);
    return Boolean(program && isTeamHubWord(program));
  });
}

const ONE_WORD_TEAMHUB_COMMANDS = new Set(["image-gen", "video-gen"]);

const THREE_WORD_TEAMHUB_GROUPS = new Set([
  "apps auto-reminders",
  "computer permissions",
  "docs comment",
  "docs file",
  "docs image",
  "knowledge raw",
  "knowledge wiki",
  "profile skill",
]);

/**
 * Reports whether a shell script or argv is purely a TeamHub CLI call (with
 * optional shell scaffolding or output-shaping pipeline stages), excluding
 * compound or piped scripts that also run unrelated commands like
 * `npm test && teamhub ...` or `teamhub ... | python3 ...`.
 */
export function isPureTeamHubCommand(command: string | string[]): boolean {
  const { segments } = unwrapTeamHubSegments(command);
  let sawTeamHub = false;
  for (const segment of segments) {
    const words = segmentCommandWords(segment.words);
    const program = words[0];
    if (program) {
      if (isTeamHubWord(program)) {
        sawTeamHub = true;
      } else {
        const base = program.split(/[/\\]/).pop()?.toLowerCase() ?? "";
        if (!TEAMHUB_SCAFFOLDING.has(base)) {
          return false;
        }
      }
    }
  }
  return sawTeamHub;
}

/**
 * Extracts a stable operation key (e.g. `web search`, `web open:modelscope.cn`,
 * `docs update`, `docs comment reply`, `gmail send`) from a TeamHub CLI call.
 */
export function extractTeamHubOperationKey(
  command: string | string[],
): string | undefined {
  const { segments } = unwrapTeamHubSegments(command);
  let key: string | undefined;
  for (const segment of segments) {
    const [program, ...rest] = segmentCommandWords(segment.words);
    if (!program || !isTeamHubWord(program)) continue;
    if (
      rest.some(
        (word) => word === "--help" || word === "-h" || word === "--schema",
      )
    ) {
      key = "help";
      continue;
    }
    const path: string[] = [];
    for (const arg of rest) {
      if (!/^[a-z][a-z0-9-]*$/.test(arg)) break;
      if (path.length === 1 && ONE_WORD_TEAMHUB_COMMANDS.has(path[0]!)) break;
      if (
        path.length === 2 &&
        !THREE_WORD_TEAMHUB_GROUPS.has(`${path[0]!} ${path[1]!}`)
      ) {
        break;
      }
      if (path.length === 3) break;
      path.push(arg);
    }
    if (!path.length) continue;
    if (path[0] === "web" && path[1] === "open") {
      const site = extractWebOpenSiteFromArgs(rest.slice(2));
      key = site ? `web open:${site}` : "web open";
    } else {
      key = path.join(" ");
    }
  }
  return key;
}

function extractWebOpenSiteFromArgs(
  args: readonly string[],
): string | undefined {
  if (
    args.some(
      (word) => word === "--help" || word === "-h" || word === "--schema",
    )
  ) {
    return undefined;
  }
  let afterOptions = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (!afterOptions && word === "--") {
      afterOptions = true;
      continue;
    }
    if (!afterOptions) {
      if (word === "--backend" || word === "--output" || word === "-o") {
        index += 1;
        continue;
      }
      if (word.startsWith("-")) continue;
    }
    if (!word.startsWith("http://") && !word.startsWith("https://")) continue;
    try {
      const hostname = new URL(word).hostname.replace(/^www\./i, "");
      if (!hostname || hostname.includes("$")) continue;
      const chars = Array.from(hostname);
      return chars.length > 40 ? `${chars.slice(0, 39).join("")}…` : hostname;
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Extracts the site hostname from a `teamhub web open <url>` command. */
export function extractTeamHubWebOpenSite(
  command: string | string[],
): string | undefined {
  const { segments } = unwrapTeamHubSegments(command);
  for (const segment of segments) {
    const [program, group, operation, ...args] = segmentCommandWords(
      segment.words,
    );
    if (!program || !isTeamHubWord(program)) continue;
    if (group !== "web" || operation !== "open") continue;
    const site = extractWebOpenSiteFromArgs(args);
    if (site) return site;
  }
  return undefined;
}

export function parseTeamHubMessageDelivery(
  command: string | string[],
): MessageDelivery | undefined {
  const unwrapped = unwrapTeamHubSegments(command);
  const { segments } = unwrapped;
  let { literal } = unwrapped;
  let pipedBody: string | null | undefined;
  for (const segment of segments) {
    const { words, separator, body } = segment;
    if (segment.shellSyntax) literal = false;
    // PowerShell uses & to invoke a quoted executable path.
    const offset = words[0] === "&" ? 1 : 0;
    if (offset >= words.length) continue;
    const [program, group, operation, ...args] = words.slice(offset);
    if (isTeamHubWord(program ?? "")) {
      if (
        group !== "message" ||
        !operation ||
        !deliveryOperations.has(operation)
      )
        return undefined;
      // A compound command can succeed even if an earlier delivery failed.
      const canShowBody =
        literal &&
        segment === segments.at(-1) &&
        (!separator || separator === ";") &&
        ["send", "reply", "direct"].includes(operation);
      return messageDeliveryFromArgs(
        args,
        canShowBody,
        body === undefined ? pipedBody : body,
      );
    }
    pipedBody =
      separator === "|" && words.length === 1 && program === "cat"
        ? body
        : undefined;
    // A delivery may follow a directory change, an input pipeline or a heredoc.
    if (
      separator !== "|" &&
      !(program === "cd" && (separator === "&&" || separator === ";")) &&
      !(body !== undefined && separator === ";")
    )
      break;
  }
  return undefined;
}

export function isTeamHubWord(word: string): boolean {
  const base = word.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  return base === "teamhub" || base === "teamhub.cmd" || base === "teamhub.exe";
}

function literalBody(text: string) {
  return text.replace(/\r?\n$/u, "").replaceAll("\r\n", "\n");
}

/**
 * Separates a PowerShell single-quoted here-string (`@' ... '@ | <command>`)
 * from the piped command line so `--message-file -` reads its literal body.
 */
function splitPowerShellHereString(command: string) {
  const open = /^@'[ \t]*\r?\n/u.exec(command);
  if (!open) return undefined;
  const rest = command.slice(open[0].length);
  const close = /^'@/mu.exec(rest);
  if (!close) return undefined;
  const end = open[0].length + close.index + 2;
  const pipe = /^[ \t]*\|(?![|&])[ \t\r\n]*/u.exec(command.slice(end));
  if (!pipe) return undefined;
  return {
    body: literalBody(rest.slice(0, close.index)),
    length: end + pipe[0].length,
  };
}

function readHeredoc(
  command: string,
  start: number,
  delimiter: string,
  stripTabs: boolean,
) {
  let lineStart = start;
  while (lineStart < command.length) {
    const newline = command.indexOf("\n", lineStart);
    const end = newline < 0 ? command.length : newline;
    const line = command.slice(lineStart, end).replace(/\r$/u, "");
    if ((stripTabs ? line.replace(/^\t+/u, "") : line) === delimiter) {
      const body = literalBody(command.slice(start, lineStart));
      return { body: stripTabs ? body.replace(/^\t+/gmu, "") : body, end };
    }
    lineStart = end + 1;
  }
  return { body: undefined, end: command.length };
}

interface ShellCommand {
  words: string[];
  /** Tokens which need shell evaluation cannot supply a literal message body. */
  shellSyntax?: boolean;
  separator?: string;
  /** Only quoted stdin is literal. An unquoted heredoc can contain shell expansions. */
  body?: string | null;
}

/** Splits a script into nonempty commands and keeps literal stdin with its command. */
export function splitTeamHubCommand(command: string): ShellCommand[] {
  const segments: ShellCommand[] = [];
  let segment: ShellCommand = { words: [] };
  const heredocs: {
    segment: ShellCommand;
    delimiter: string;
    quoted: boolean;
    stripTabs: boolean;
  }[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let started = false;
  function endWord() {
    if (started) segment.words.push(current);
    current = "";
    started = false;
  }
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote) {
      if (char === quote) {
        // Adjacent single quotes have different meanings in sh and PowerShell.
        if (quote === "'" && command[index + 1] === "'")
          segment.shellSyntax = true;
        quote = undefined;
      } else if (
        char === "\\" &&
        quote === '"' &&
        index + 1 < command.length &&
        '"\\$`'.includes(command[index + 1]!)
      )
        current += command[++index];
      else {
        if (quote === '"' && (char === "$" || char === "`"))
          segment.shellSyntax = true;
        current += char;
      }
      continue;
    }
    if (!started && !segment.words.length && command.startsWith("@'", index)) {
      const hereString = splitPowerShellHereString(command.slice(index));
      if (hereString) {
        segment.body = hereString.body;
        index += hereString.length - 1;
        continue;
      }
    }
    if (command.startsWith("<<", index) && command[index - 1] !== "<") {
      const operator =
        /^<<(-?)[ \t]*(?:'([^'\r\n]*)'|"([^"\r\n]*)"|([A-Za-z0-9_-]+))(?=[\s;&|<>]|$)/u.exec(
          command.slice(index),
        );
      if (operator) {
        // An explicit file descriptor other than stdin does not supply the body.
        if (started && /^\d+$/u.test(current) && current !== "0")
          segment.shellSyntax = true;
        endWord();
        heredocs.push({
          segment,
          delimiter: operator[2] ?? operator[3] ?? operator[4]!,
          quoted: operator[4] === undefined,
          stripTabs: operator[1] === "-",
        });
        index += operator[0].length - 1;
        continue;
      }
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (char === "#" && !started) {
      const newline = command.indexOf("\n", index);
      if (newline < 0) break;
      index = newline - 1;
    } else if (char === "\\" && /[|;&'"\s]/.test(command[index + 1] ?? "")) {
      const next = command[++index]!;
      if (next === "\r" && command[index + 1] === "\n") index += 1;
      else if (next !== "\n") {
        current += next;
        started = true;
      }
    } else if (
      char === ";" ||
      char === "\n" ||
      char === "|" ||
      (char === "&" && command[index + 1] === "&")
    ) {
      endWord();
      const doubled =
        (char === "|" || char === "&") && command[index + 1] === char;
      segment.separator =
        char === "\n" ? ";" : doubled ? char + command[++index] : char;
      if (segment.words.length) segments.push(segment);
      segment = { words: [] };
      if (char === "\n") {
        for (const {
          segment: owner,
          delimiter,
          quoted,
          stripTabs,
        } of heredocs) {
          const { body, end } = readHeredoc(
            command,
            index + 1,
            delimiter,
            stripTabs,
          );
          owner.body = quoted ? body : null;
          index = end;
        }
        heredocs.length = 0;
      }
    } else if (/\s/.test(char)) {
      endWord();
    } else {
      if (
        /[$`*?{}()[\]~<>\\]/u.test(char) ||
        (char === "&" && (started || segment.words.length))
      ) {
        segment.shellSyntax = true;
      }
      current += char;
      started = true;
    }
  }
  if (quote) segment.shellSyntax = true;
  endWord();
  if (segment.words.length) segments.push(segment);
  return segments;
}
