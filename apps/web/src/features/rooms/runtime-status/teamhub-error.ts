import { isRecord } from "@linger/service-kit";

import {
  isWebSearchKeyBackend,
  webSearchBackendName,
} from "@/features/web-search/web-search-backends";
import type { Translate } from "@/i18n/language";

import type { RuntimeActivityEntry } from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";
import {
  extractTeamHubOperationKey,
  isPureTeamHubCommand,
  isTeamHubCommand,
} from "./teamhub-command";

export interface ParsedTeamHubError {
  code: string;
  message: string;
  command?: string;
  details?: {
    backend?: string;
    httpStatus?: number;
    mediaType?: string;
    reason?: string;
  };
}

const TEAMHUB_ERROR_LINE = /^teamhub:\s*([a-z0-9_-]+):\s*(.+)$/im;
const TEAMHUB_TEXT_COMMAND_LINE = /^Command:\s*teamhub(?:\s+(.+))?$/im;
const TEAMHUB_TEXT_BACKEND_LINE = /^Backend:\s*([a-z0-9_-]+)$/im;
const TEAMHUB_TEXT_REASON_LINE = /^Reason:\s*([a-z0-9_-]+)$/im;
const TEAMHUB_TEXT_HTTP_STATUS_LINE = /^HTTP status:\s*(\d{3})$/im;
const TEAMHUB_TEXT_MEDIA_TYPE_LINE = /^Media type:\s*([^\s;]+)$/im;

const EXIT_CODE_LINE =
  /^(?:Command|Process) exited with(?: status| code)? \d+\.?$/i;

function decodeJsonStringLiteral(raw: string): string | undefined {
  try {
    const value: unknown = JSON.parse(`"${raw}"`);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

function extractClippedJsonField(
  text: string,
  field: string,
): string | undefined {
  const match = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`).exec(
    text,
  );
  return match ? decodeJsonStringLiteral(match[1]!) : undefined;
}

function extractClippedJsonNumber(
  text: string,
  field: string,
): number | undefined {
  // Require a JSON delimiter after the digits so a 500-rune clip inside a
  // number (e.g. `"http_status":40…`) does not yield a truncated status code.
  const match = new RegExp(`"${field}"\\s*:\\s*(\\d+)(?=[,}\\s])`).exec(text);
  return match ? Number(match[1]) : undefined;
}

function parseTextMetadata(text: string): {
  command?: string;
  details?: ParsedTeamHubError["details"];
} {
  const command = TEAMHUB_TEXT_COMMAND_LINE.exec(text)?.[1]?.trim();
  const backend = TEAMHUB_TEXT_BACKEND_LINE.exec(text)?.[1]
    ?.trim()
    .toLowerCase();
  const reason = TEAMHUB_TEXT_REASON_LINE.exec(text)?.[1]?.trim().toLowerCase();
  const httpStatusRaw = TEAMHUB_TEXT_HTTP_STATUS_LINE.exec(text)?.[1];
  const httpStatus = httpStatusRaw ? Number(httpStatusRaw) : undefined;
  const mediaType = TEAMHUB_TEXT_MEDIA_TYPE_LINE.exec(text)?.[1]
    ?.trim()
    .toLowerCase();
  const details = {
    ...(backend ? { backend } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(mediaType ? { mediaType } : {}),
    ...(reason ? { reason } : {}),
  };
  return {
    ...(command ? { command } : {}),
    ...(Object.keys(details).length ? { details } : {}),
  };
}

function parseJsonErrorEnvelope(
  trimmed: string,
): ParsedTeamHubError | undefined {
  const withoutExit = trimmed
    .replace(
      /\r?\n+(?:Command|Process) exited with(?: status| code)? \d+\.?$/i,
      "",
    )
    .trim();
  const candidates = [withoutExit, withoutExit.split(/\r?\n/, 1)[0]?.trim()];
  for (const candidate of candidates) {
    if (!candidate?.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed) && isRecord(parsed.error)) {
        const code =
          typeof parsed.error.code === "string"
            ? parsed.error.code.trim().toLowerCase()
            : "";
        const message =
          typeof parsed.error.message === "string"
            ? parsed.error.message.trim()
            : "";
        const command =
          typeof parsed.error.command === "string"
            ? parsed.error.command.trim()
            : undefined;
        const detailsRecord = isRecord(parsed.error.details)
          ? parsed.error.details
          : undefined;
        const details = detailsRecord
          ? {
              ...(typeof detailsRecord.backend === "string"
                ? { backend: detailsRecord.backend.trim().toLowerCase() }
                : {}),
              ...(typeof detailsRecord.http_status === "number"
                ? { httpStatus: detailsRecord.http_status }
                : {}),
              ...(typeof detailsRecord.media_type === "string"
                ? { mediaType: detailsRecord.media_type.trim().toLowerCase() }
                : {}),
              ...(typeof detailsRecord.reason === "string"
                ? { reason: detailsRecord.reason.trim().toLowerCase() }
                : {}),
            }
          : undefined;
        if (code && message) {
          return {
            code,
            message,
            ...(command ? { command } : {}),
            ...(details && Object.keys(details).length ? { details } : {}),
          };
        }
      }
    } catch {
      // Recover structured fields when the daemon clipped a long `--json` error
      // envelope at 500 runes, even if `message` was truncated before its quote.
      if (!/^\{\s*"error"\s*:\s*\{/.test(candidate)) continue;
      const code = extractClippedJsonField(candidate, "code")
        ?.trim()
        .toLowerCase();
      if (!code) continue;
      const message =
        extractClippedJsonField(candidate, "message")?.trim() ?? "";
      const command = extractClippedJsonField(candidate, "command")?.trim();
      const backend = extractClippedJsonField(candidate, "backend")
        ?.trim()
        .toLowerCase();
      const mediaType = extractClippedJsonField(candidate, "media_type")
        ?.trim()
        .toLowerCase();
      const reason = extractClippedJsonField(candidate, "reason")
        ?.trim()
        .toLowerCase();
      const httpStatus = extractClippedJsonNumber(candidate, "http_status");
      const details = {
        ...(backend ? { backend } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(mediaType ? { mediaType } : {}),
        ...(reason ? { reason } : {}),
      };
      return {
        code,
        message,
        ...(command ? { command } : {}),
        ...(Object.keys(details).length ? { details } : {}),
      };
    }
  }
  return undefined;
}

/**
 * Parses a `teamhub` CLI text error (`teamhub: <code>: <message>`) with any
 * structured metadata lines, or, when TeamHub provenance is known
 * (`allowJsonEnvelope`), a `--json` error envelope (including envelopes
 * truncated by the daemon's 500-rune clip).
 */
export function parseTeamHubCliError(
  raw: string,
  options?: { allowJsonEnvelope?: boolean },
): ParsedTeamHubError | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const textMatch = TEAMHUB_ERROR_LINE.exec(trimmed);
  if (textMatch) {
    const code = textMatch[1]!.toLowerCase();
    const message = textMatch[2]!.trim();
    if (code && message) {
      const meta = parseTextMetadata(trimmed);
      return {
        code,
        message,
        ...(meta.command ? { command: meta.command } : {}),
        ...(meta.details ? { details: meta.details } : {}),
      };
    }
  }

  if (options?.allowJsonEnvelope) {
    return parseJsonErrorEnvelope(trimmed);
  }
  return undefined;
}

/** Extracts command string/argv from an activity's published entries. */
export function commandFromActivityEntries(
  entries: readonly RuntimeActivityEntry[] = [],
): string | string[] | undefined {
  for (const entry of entries) {
    if (entry.type !== "content") continue;
    const label = entry.block.label?.toLowerCase();
    if (
      entry.block.format === "json" &&
      (!label || label === "input" || label === "arguments")
    ) {
      try {
        const parsed: unknown = JSON.parse(entry.block.content);
        if (!isRecord(parsed)) continue;
        const cmd = parsed.cmd ?? parsed.command;
        if (typeof cmd === "string" && cmd.trim()) return cmd;
        if (
          Array.isArray(cmd) &&
          cmd.length > 0 &&
          cmd.every((item): item is string => typeof item === "string")
        ) {
          return cmd;
        }
      } catch {
        continue;
      }
    } else if (
      (label === "command" ||
        (!label && entry.block.format === "code") ||
        (label === "input" && entry.block.format === "code")) &&
      entry.block.content.trim()
    ) {
      return entry.block.content;
    }
  }
  return undefined;
}

function statusActionsFromEntries(
  entries: readonly RuntimeActivityEntry[] = [],
): { id: string; target?: string }[] {
  for (const entry of entries) {
    if (entry.type !== "content" || entry.block.format !== "json") continue;
    const label = entry.block.label?.toLowerCase();
    if (label && label !== "input" && label !== "arguments") continue;
    try {
      const parsed: unknown = JSON.parse(entry.block.content);
      if (!isRecord(parsed) || !Array.isArray(parsed.status_actions)) continue;
      return parsed.status_actions.flatMap((action) =>
        isRecord(action) && typeof action.id === "string"
          ? [
              {
                id: action.id,
                ...(typeof action.target === "string" && action.target.trim()
                  ? { target: action.target.trim() }
                  : {}),
              },
            ]
          : [],
      );
    } catch {
      continue;
    }
  }
  return [];
}

function errorBlocksFromEntries(
  entries: readonly RuntimeActivityEntry[] = [],
): string[] {
  return entries.flatMap((entry) =>
    entry.type === "content" && entry.block.label?.toLowerCase() === "error"
      ? [entry.block.content]
      : [],
  );
}

/**
 * Reports whether an activity step (and its failure, if any) belongs to the
 * TeamHub CLI rather than an unrelated command in a compound or piped script.
 */
export function isTeamHubActivityEntries(
  entries: readonly RuntimeActivityEntry[] = [],
): boolean {
  const errors = errorBlocksFromEntries(entries);
  // Explicit `teamhub: <code>:` text output is self-proving TeamHub provenance.
  if (errors.some((text) => Boolean(parseTeamHubCliError(text)))) {
    return true;
  }
  const command = commandFromActivityEntries(entries);
  if (command) {
    if (isPureTeamHubCommand(command)) return true;
    // For compound or piped mixed scripts (e.g. `npm test && teamhub ...` or
    // `teamhub ... | python3 ...`), only attribute the failure to TeamHub if a
    // TeamHub CLI error envelope names a TeamHub command.
    if (isTeamHubCommand(command)) {
      return errors.some((text) => {
        const parsed = parseTeamHubCliError(text, { allowJsonEnvelope: true });
        return Boolean(parsed?.command);
      });
    }
    return false;
  }
  return statusActionsFromEntries(entries).some(
    ({ id }) =>
      id.startsWith("teamhub_") ||
      id.startsWith("connector_") ||
      id.startsWith("media_"),
  );
}

/**
 * Stable operation key for matching a failed TeamHub step to a later succeeded
 * retry of the same operation (never matching unrelated commands sharing `kind`).
 */
export function teamHubOperationKey(
  entries: readonly RuntimeActivityEntry[] = [],
): string | undefined {
  const command = commandFromActivityEntries(entries);
  if (command) {
    const op = extractTeamHubOperationKey(command);
    if (op) return `cmd:${op}`;
  }
  const lastAction = statusActionsFromEntries(entries).at(-1);
  if (lastAction && lastAction.id !== "teamhub_generic") {
    return lastAction.target
      ? `action:${lastAction.id}:${lastAction.target}`
      : `action:${lastAction.id}`;
  }
  return undefined;
}

export type TeamHubErrorBadgeKind = "skipped" | "waiting";

/** Classifies non-error control-flow TeamHub exits for softer badges. */
export function teamHubErrorBadgeKind(
  entries: readonly RuntimeActivityEntry[] = [],
): TeamHubErrorBadgeKind | undefined {
  const allowJsonEnvelope = isTeamHubActivityEntries(entries);
  for (const text of errorBlocksFromEntries(entries)) {
    const parsed = parseTeamHubCliError(text, { allowJsonEnvelope });
    if (!parsed) continue;
    if (parsed.code === "duplicate_message") return "skipped";
    if (
      parsed.code === "search_key_requested" ||
      parsed.code === "provider_key_required" ||
      parsed.code === "authorization_required"
    ) {
      return "waiting";
    }
  }
  return undefined;
}

function firstSentence(message: string): string {
  const cleaned = message.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  // Split only on true sentence boundaries so dotted names like `You.com` or
  // `team.md` stay intact.
  const boundary = /[.!?](?=\s|$)/.exec(cleaned);
  const sentence = boundary
    ? cleaned.slice(0, boundary.index + 1).trim()
    : cleaned;
  const chars = Array.from(sentence);
  return chars.length > 160
    ? `${chars.slice(0, 159).join("").trimEnd()}…`
    : sentence;
}

function backendDisplayName(backend?: string): string | undefined {
  const id = backend?.toLowerCase();
  if (!id) return undefined;
  if (id === "duckduckgo") return "DuckDuckGo";
  const candidate = { id };
  return isWebSearchKeyBackend(candidate)
    ? webSearchBackendName(candidate.id)
    : undefined;
}

/**
 * Formats a TeamHub CLI stderr/error block into a single concise user-facing line
 * from its structured `code` and `details`, stripping internal CLI fields
 * (`Command:`, `Request ID:`, `Ready backends:`, exit codes). Returns `undefined`
 * for non-TeamHub errors so unrelated tool output is never truncated.
 */
export function formatTeamHubActivityError(
  t: Translate,
  raw: string,
  isTeamHubCmd: boolean,
): string | undefined {
  const parsed = parseTeamHubCliError(raw, { allowJsonEnvelope: isTeamHubCmd });
  if (parsed) {
    const { code, message, details } = parsed;
    switch (code) {
      case "page_unreadable": {
        if (details?.httpStatus) {
          return t(m.teamhubErrPageHttpStatus, {
            status: String(details.httpStatus),
          });
        }
        if (details?.mediaType) {
          return t(m.teamhubErrPageUnsupportedType, {
            type: details.mediaType,
          });
        }
        if (details?.reason === "javascript_required") {
          return t(m.teamhubErrPageNeedsJs);
        }
        if (details?.reason === "unreachable") {
          return t(m.teamhubErrPageUnreachable);
        }
        return t(m.teamhubErrPageUnreadable);
      }
      case "search_quota_exhausted": {
        const provider = backendDisplayName(details?.backend);
        return provider
          ? t(m.teamhubErrSearchQuotaProvider, { provider })
          : t(m.teamhubErrSearchQuota);
      }
      case "search_key_requested":
        return t(m.teamhubErrSearchKeyRequested);
      case "provider_rate_limited": {
        const provider = backendDisplayName(details?.backend);
        return provider
          ? t(m.teamhubErrRateLimitedProvider, { provider })
          : t(m.teamhubErrRateLimited);
      }
      case "provider_key_required":
        return t(m.teamhubErrProviderKeyRequired);
      case "authorization_required":
      case "app_not_connected":
      case "connection_not_active":
      case "provider_auth_failed":
        return t(m.teamhubErrAuthRequired);
      case "path_conflict":
      case "artifact_path_conflict":
        return t(m.teamhubErrPathConflict);
      case "idempotency_conflict":
        return t(m.teamhubErrIdempotencyConflict);
      case "version_conflict":
      case "artifact_version_conflict":
      case "profile_revision_conflict":
      case "tracking_item_conflict":
      case "sharing_conflict":
      case "conflict":
        return t(m.teamhubErrConflict);
      case "duplicate_message":
        return t(m.teamhubErrDuplicateMessage);
      case "not_found":
      case "connection_not_found":
      case "tool_not_found":
      case "tracking_item_not_found":
        return t(m.teamhubErrNotFound);
      case "forbidden":
      case "operation_forbidden":
      case "unauthenticated":
      case "agent_credential_invalid":
      case "context_identity_invalid":
        return t(m.teamhubErrForbidden);
      case "task_finish_conflict":
      case "task_limit_reached":
        return t(m.teamhubErrTaskState);
      case "dependency_unavailable":
      case "provider_unavailable":
      case "unavailable":
      case "connection_failed":
      case "capability_unavailable":
      case "state_unavailable":
      case "asset_unavailable":
        return t(m.teamhubErrUnavailable);
      case "service_upgrading":
        return t(m.teamhubErrServiceUpgrading);
      case "usage":
      case "invalid_input":
      case "invalid_request":
      case "invalid_tool_arguments":
      case "unsupported_combination":
      case "target_ambiguous":
      case "account_ambiguous":
      case "cursor_mismatch":
        return t(m.teamhubErrInvalidInput);
      case "payload_too_large":
      case "too_large":
        return t(m.teamhubErrTooLarge);
      default:
        return firstSentence(message) || t(m.teamhubErrCommandFailed);
    }
  }

  if (!isTeamHubCmd) return undefined;

  // Fallback only when TeamHub CLI's structured `Command: teamhub ...` metadata
  // line is present (e.g., top-truncated CLI output); never truncate unrelated
  // multi-line stderr such as a piped script traceback.
  const commandMeta = TEAMHUB_TEXT_COMMAND_LINE.exec(raw);
  if (!commandMeta) return undefined;
  const beforeMetadata = raw.slice(0, commandMeta.index);
  const meaningful = beforeMetadata
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !EXIT_CODE_LINE.test(line));
  const first = meaningful[0];
  return first ? firstSentence(first) : t(m.teamhubErrCommandFailed);
}
