import { execFile } from "node:child_process";

import { hasSessionBusAddress } from "./config.js";

const PROBE_TIMEOUT_MS = 1_500;

type LinuxTrayProbeTool = "dbus-send" | "gdbus" | "busctl";

export interface ProbeCommandResult {
  readonly code: number | null;
  readonly errorCode?: string;
  readonly stdout: string;
  readonly stderr: string;
}

export type ProbeCommandRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ProbeCommandResult>;

const PROBE_TOOLS: readonly {
  readonly tool: LinuxTrayProbeTool;
  readonly nameHasOwnerArgs: readonly string[];
  readonly hostRegisteredArgs: readonly string[];
}[] = [
  {
    tool: "dbus-send",
    nameHasOwnerArgs: [
      "--session",
      "--print-reply=literal",
      "--dest=org.freedesktop.DBus",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus.NameHasOwner",
      "string:org.kde.StatusNotifierWatcher",
    ],
    hostRegisteredArgs: [
      "--session",
      "--print-reply=literal",
      "--dest=org.kde.StatusNotifierWatcher",
      "/StatusNotifierWatcher",
      "org.freedesktop.DBus.Properties.Get",
      "string:org.kde.StatusNotifierWatcher",
      "string:IsStatusNotifierHostRegistered",
    ],
  },
  {
    tool: "gdbus",
    nameHasOwnerArgs: [
      "call",
      "--session",
      "--dest",
      "org.freedesktop.DBus",
      "--object-path",
      "/org/freedesktop/DBus",
      "--method",
      "org.freedesktop.DBus.NameHasOwner",
      "org.kde.StatusNotifierWatcher",
    ],
    hostRegisteredArgs: [
      "call",
      "--session",
      "--dest",
      "org.kde.StatusNotifierWatcher",
      "--object-path",
      "/StatusNotifierWatcher",
      "--method",
      "org.freedesktop.DBus.Properties.Get",
      "org.kde.StatusNotifierWatcher",
      "IsStatusNotifierHostRegistered",
    ],
  },
  {
    tool: "busctl",
    nameHasOwnerArgs: [
      "--user",
      "call",
      "org.freedesktop.DBus",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus",
      "NameHasOwner",
      "s",
      "org.kde.StatusNotifierWatcher",
    ],
    hostRegisteredArgs: [
      "--user",
      "get-property",
      "org.kde.StatusNotifierWatcher",
      "/StatusNotifierWatcher",
      "org.kde.StatusNotifierWatcher",
      "IsStatusNotifierHostRegistered",
    ],
  },
];

// Structured D-Bus error names emitted when the watcher disappeared or does
// not implement the expected object/interface/property. Avoid matching
// localized or daemon-specific English stderr prose.
const STRUCTURED_MISSING_WATCHER_ERRORS = [
  "org.freedesktop.DBus.Error.ServiceUnknown",
  "org.freedesktop.DBus.Error.NameHasNoOwner",
  "org.freedesktop.DBus.Error.UnknownObject",
  "org.freedesktop.DBus.Error.UnknownInterface",
  "org.freedesktop.DBus.Error.UnknownProperty",
] as const;

function parseStatusNotifierReply(
  tool: LinuxTrayProbeTool,
  stdout: string,
): boolean | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  if (tool === "busctl") {
    if (/^b\s+true\b/i.test(trimmed)) return true;
    if (/^b\s+false\b/i.test(trimmed)) return false;
    return undefined;
  }
  if (tool === "dbus-send") {
    if (/\bboolean\s+true\b/i.test(trimmed)) return true;
    if (/\bboolean\s+false\b/i.test(trimmed)) return false;
    return undefined;
  }
  if (/^\(\s*<?true>?\s*,?\s*\)$/i.test(trimmed)) return true;
  if (/^\(\s*<?false>?\s*,?\s*\)$/i.test(trimmed)) return false;
  return undefined;
}

function isMissingStatusNotifierError(stderr: string): boolean {
  return STRUCTURED_MISSING_WATCHER_ERRORS.some((name) =>
    stderr.includes(name),
  );
}

function defaultRunCommand(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<ProbeCommandResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { timeout: timeoutMs, encoding: "utf8", windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const err = error as NodeJS.ErrnoException & {
          code?: number | string;
        };
        resolve({
          code: typeof err.code === "number" ? err.code : 1,
          errorCode: typeof err.code === "string" ? err.code : undefined,
          stdout: stdout ?? "",
          stderr: stderr ?? error.message,
        });
      },
    );
  });
}

export type LinuxTrayHostStatus =
  | "registered"
  | "session_bus_address_missing"
  | "session_bus_query_failed"
  | "watcher_absent"
  | "watcher_unavailable"
  | "host_not_registered"
  | "host_query_failed"
  | "probe_tools_missing";

/**
 * Checks whether a Linux desktop session currently has a registered
 * StatusNotifierHost (`org.kde.StatusNotifierWatcher.IsStatusNotifierHostRegistered`).
 * Queries `org.freedesktop.DBus.NameHasOwner` first so both `dbus-daemon` and
 * `dbus-broker` return a structured boolean without triggering D-Bus activation
 * or relying on error prose.
 */
export async function probeLinuxStatusNotifierHost(
  options: {
    readonly timeoutMs?: number;
    readonly runCommand?: ProbeCommandRunner;
  } = {},
): Promise<LinuxTrayHostStatus> {
  if (!hasSessionBusAddress()) return "session_bus_address_missing";
  const runCommand = options.runCommand ?? defaultRunCommand;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;

  for (const { tool, nameHasOwnerArgs, hostRegisteredArgs } of PROBE_TOOLS) {
    const ownerResult = await runCommand(tool, nameHasOwnerArgs, timeoutMs);
    if (ownerResult.errorCode === "ENOENT") continue;
    if (ownerResult.code !== 0) return "session_bus_query_failed";

    const hasOwner = parseStatusNotifierReply(tool, ownerResult.stdout);
    if (hasOwner === false) return "watcher_absent";
    if (hasOwner !== true) return "session_bus_query_failed";

    const hostResult = await runCommand(tool, hostRegisteredArgs, timeoutMs);
    if (hostResult.code === 0) {
      const registered = parseStatusNotifierReply(tool, hostResult.stdout);
      if (registered === true) return "registered";
      if (registered === false) return "host_not_registered";
    } else if (isMissingStatusNotifierError(hostResult.stderr)) {
      return "watcher_unavailable";
    }
    return "host_query_failed";
  }
  return "probe_tools_missing";
}
