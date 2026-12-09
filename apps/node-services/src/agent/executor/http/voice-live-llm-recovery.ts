import { isRecord } from "@linger/service-kit";

export interface VoiceLiveTurnToolCall {
  readonly name: string;
  readonly arguments_json: string;
}

export interface VoiceLiveTurnOutput {
  readonly speech: string;
  readonly tool_calls: readonly VoiceLiveTurnToolCall[];
}

function stripOuterCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/iu.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

/**
 * Strictly parses a voice-live structured turn response via `JSON.parse` (with
 * minimal outer markdown code-fence unwrapping). Rejects non-JSON prose,
 * truncated JSON, unknown fields, unlisted tool names, and malformed or
 * non-object `arguments_json`.
 */
export function parseVoiceLiveTurnOutput(
  rawText: string,
  allowedToolNames: ReadonlySet<string>,
): VoiceLiveTurnOutput | undefined {
  const cleaned = stripOuterCodeFence(rawText);
  if (!cleaned) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (typeof parsed.speech !== "string" || !Array.isArray(parsed.tool_calls)) {
    return undefined;
  }
  for (const key of Object.keys(parsed)) {
    if (key !== "speech" && key !== "tool_calls") return undefined;
  }
  const toolCalls: VoiceLiveTurnToolCall[] = [];
  for (const entry of parsed.tool_calls) {
    if (!isRecord(entry)) return undefined;
    for (const key of Object.keys(entry)) {
      if (key !== "name" && key !== "arguments_json") return undefined;
    }
    if (
      typeof entry.name !== "string" ||
      entry.name.trim().length === 0 ||
      typeof entry.arguments_json !== "string"
    ) {
      return undefined;
    }
    if (!allowedToolNames.has(entry.name)) {
      return undefined;
    }
    let parsedArgs: unknown;
    try {
      parsedArgs = JSON.parse(entry.arguments_json);
    } catch {
      return undefined;
    }
    if (!isRecord(parsedArgs)) {
      return undefined;
    }
    toolCalls.push({
      name: entry.name,
      arguments_json: entry.arguments_json,
    });
  }
  return { speech: parsed.speech, tool_calls: toolCalls };
}

function decodeJsonSingleEscape(ch: string): string | undefined {
  switch (ch) {
    case '"':
    case "\\":
    case "/":
      return ch;
    case "b":
      return "\b";
    case "f":
      return "\f";
    case "n":
      return "\n";
    case "r":
      return "\r";
    case "t":
      return "\t";
    default:
      return undefined;
  }
}

function isJsonWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isJsonPrimitiveChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    ch === "." ||
    ch === "+" ||
    ch === "-"
  );
}

type JsonExtractorState =
  | "seeking_root"
  | "skip_fence_header"
  | "expect_key_or_end"
  | "in_key"
  | "expect_colon"
  | "expect_value"
  | "in_target_string"
  | "skip_string"
  | "skip_nested"
  | "skip_primitive"
  | "expect_comma_or_end"
  | "done";

/**
 * Incrementally extracts and decodes the string value of one top-level JSON
 * object property (such as `"speech"`) from arbitrarily chunked LLM deltas.
 * Skips nested objects/arrays at depth >= 1 and enforces strict RFC 8259 JSON
 * escape parity with `JSON.parse`.
 */
export class StreamingJsonStringFieldExtractor {
  readonly #fieldName: string;
  #state: JsonExtractorState = "seeking_root";
  #fenceTicks = 0;
  #fenceSkipped = false;
  #fenceHeader = "";
  #keyBuf = "";
  #matchedKey = false;
  #escapeMode: "none" | "backslash" | "unicode" = "none";
  #unicodeHex = "";
  #pendingHighSurrogate: number | undefined;
  #skipEscaped = false;
  #skipDepth = 0;
  #inNestedString = false;
  #nestedEscaped = false;

  constructor(fieldName: string) {
    this.#fieldName = fieldName;
  }

  push(chunk: string): string {
    if (!chunk || this.#state === "done") return "";
    let emitted = "";
    const emitTarget = (text: string) => {
      emitted += text;
    };
    const emitKey = (text: string) => {
      this.#keyBuf += text;
    };

    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]!;
      switch (this.#state) {
        case "done":
          return emitted;
        case "seeking_root":
          if (this.#fenceTicks > 0) {
            if (ch === "`") {
              this.#fenceTicks += 1;
              if (this.#fenceTicks === 3) {
                this.#fenceTicks = 0;
                this.#fenceHeader = "";
                this.#state = "skip_fence_header";
              }
            } else {
              this.#state = "done";
            }
          } else if (isJsonWhitespace(ch)) {
            break;
          } else if (ch === "{") {
            this.#state = "expect_key_or_end";
          } else if (ch === "`" && !this.#fenceSkipped) {
            this.#fenceTicks = 1;
          } else {
            this.#state = "done";
          }
          break;
        case "skip_fence_header":
          if (ch === "\n") {
            if (/^(?:json)?[ \t]*\r?$/iu.test(this.#fenceHeader)) {
              this.#fenceSkipped = true;
              this.#state = "seeking_root";
            } else {
              this.#state = "done";
            }
          } else if (this.#fenceHeader.length < 32) {
            this.#fenceHeader += ch;
          } else {
            this.#state = "done";
          }
          break;
        case "expect_key_or_end":
          if (isJsonWhitespace(ch)) break;
          if (ch === '"') {
            this.#keyBuf = "";
            this.#resetStringDecode();
            this.#state = "in_key";
          } else {
            this.#state = "done";
          }
          break;
        case "in_key": {
          const status = this.#consumeStringChar(ch, emitKey);
          if (status === "closed") {
            this.#matchedKey = this.#keyBuf === this.#fieldName;
            this.#state = "expect_colon";
          } else if (status === "invalid") {
            this.#state = "done";
          }
          break;
        }
        case "expect_colon":
          if (isJsonWhitespace(ch)) break;
          this.#state = ch === ":" ? "expect_value" : "done";
          break;
        case "expect_value":
          if (isJsonWhitespace(ch)) break;
          if (ch === '"') {
            if (this.#matchedKey) {
              this.#resetStringDecode();
              this.#state = "in_target_string";
            } else {
              this.#skipEscaped = false;
              this.#state = "skip_string";
            }
          } else if (ch === "{" || ch === "[") {
            this.#matchedKey = false;
            this.#skipDepth = 1;
            this.#inNestedString = false;
            this.#nestedEscaped = false;
            this.#state = "skip_nested";
          } else if (isJsonPrimitiveChar(ch)) {
            this.#matchedKey = false;
            this.#state = "skip_primitive";
          } else {
            this.#state = "done";
          }
          break;
        case "in_target_string": {
          const status = this.#consumeStringChar(ch, emitTarget);
          if (status === "closed" || status === "invalid") {
            this.#state = "done";
          }
          break;
        }
        case "skip_string":
          if (this.#skipEscaped) {
            this.#skipEscaped = false;
          } else if (ch === "\\") {
            this.#skipEscaped = true;
          } else if (ch === '"') {
            this.#state = "expect_comma_or_end";
          }
          break;
        case "skip_nested":
          if (this.#inNestedString) {
            if (this.#nestedEscaped) {
              this.#nestedEscaped = false;
            } else if (ch === "\\") {
              this.#nestedEscaped = true;
            } else if (ch === '"') {
              this.#inNestedString = false;
            }
          } else if (ch === '"') {
            this.#inNestedString = true;
          } else if (ch === "{" || ch === "[") {
            this.#skipDepth += 1;
          } else if (ch === "}" || ch === "]") {
            this.#skipDepth -= 1;
            if (this.#skipDepth === 0) {
              this.#state = "expect_comma_or_end";
            }
          }
          break;
        case "skip_primitive":
          if (isJsonWhitespace(ch)) {
            this.#state = "expect_comma_or_end";
          } else if (ch === ",") {
            this.#state = "expect_key_or_end";
          } else if (ch === "}") {
            this.#state = "done";
          } else if (!isJsonPrimitiveChar(ch)) {
            this.#state = "done";
          }
          break;
        case "expect_comma_or_end":
          if (isJsonWhitespace(ch)) break;
          this.#state = ch === "," ? "expect_key_or_end" : "done";
          break;
      }
    }
    return emitted;
  }

  #resetStringDecode(): void {
    this.#escapeMode = "none";
    this.#unicodeHex = "";
    this.#pendingHighSurrogate = undefined;
  }

  #flushPendingSurrogate(onEmit: (text: string) => void): void {
    if (this.#pendingHighSurrogate !== undefined) {
      onEmit(String.fromCharCode(this.#pendingHighSurrogate));
      this.#pendingHighSurrogate = undefined;
    }
  }

  #emitCodeUnit(code: number, onEmit: (text: string) => void): void {
    if (this.#pendingHighSurrogate !== undefined) {
      if (code >= 0xdc00 && code <= 0xdfff) {
        onEmit(String.fromCharCode(this.#pendingHighSurrogate, code));
        this.#pendingHighSurrogate = undefined;
        return;
      }
      this.#flushPendingSurrogate(onEmit);
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      this.#pendingHighSurrogate = code;
      return;
    }
    onEmit(String.fromCharCode(code));
  }

  #consumeStringChar(
    ch: string,
    onEmit: (text: string) => void,
  ): "continue" | "closed" | "invalid" {
    if (this.#escapeMode === "unicode") {
      if (!isHexDigit(ch)) {
        this.#escapeMode = "none";
        this.#unicodeHex = "";
        return "invalid";
      }
      this.#unicodeHex += ch;
      if (this.#unicodeHex.length === 4) {
        const code = Number.parseInt(this.#unicodeHex, 16);
        this.#unicodeHex = "";
        this.#escapeMode = "none";
        this.#emitCodeUnit(code, onEmit);
      }
      return "continue";
    }
    if (this.#escapeMode === "backslash") {
      this.#escapeMode = "none";
      if (ch === "u") {
        this.#escapeMode = "unicode";
        this.#unicodeHex = "";
        return "continue";
      }
      const decoded = decodeJsonSingleEscape(ch);
      if (decoded === undefined) {
        return "invalid";
      }
      this.#flushPendingSurrogate(onEmit);
      onEmit(decoded);
      return "continue";
    }
    if (ch === "\\") {
      this.#escapeMode = "backslash";
      return "continue";
    }
    if (ch === '"') {
      this.#flushPendingSurrogate(onEmit);
      return "closed";
    }
    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      return "invalid";
    }
    this.#emitCodeUnit(code, onEmit);
    return "continue";
  }
}

/**
 * Returns the unstreamed suffix of `fullText` only when `streamedText` is an
 * exact prefix of `fullText` (never matching via unanchored substring search).
 */
export function remainingStreamSuffix(
  fullText: string,
  streamedText: string,
): string {
  if (!fullText) return "";
  if (streamedText.length === 0) return fullText;
  return fullText.startsWith(streamedText)
    ? fullText.slice(streamedText.length)
    : "";
}
