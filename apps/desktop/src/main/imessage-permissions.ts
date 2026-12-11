import path from "node:path";

import {
  AUTOMATION_DENIED,
  denied,
  nodeProbes,
  type PermissionProbes,
  type PermissionStatus,
} from "./mac-permissions.js";

// `messagesNotSetUp`: Messages has never run for this user, so there is no
// database to read yet.
export type MessagesDiskStatus = PermissionStatus | "messagesNotSetUp";
export type SignedInStatus = "yes" | "no" | "unknown";

export interface IMessageChecks {
  readonly fullDisk: MessagesDiskStatus;
  readonly messagesAutomation: PermissionStatus;
  readonly iMessageSignedIn: SignedInStatus;
  // The Messages app's signed-in iMessage address (email or phone) when known.
  readonly iMessageAccount?: string;
}

// Reading enabled iMessage accounts proves Linger may control Messages, tells
// whether the person is signed in, and returns the bound account address
// (Messages formats descriptions like "E:name@icloud.com" or "P:+1...").
const READ_ACCOUNTS = [
  'tell application "Messages"',
  "  set accts to every account whose service type is iMessage and enabled is true",
  "  set AppleScript's text item delimiters to linefeed",
  "  set names to {}",
  "  repeat with a in accts",
  "    try",
  "      set end of names to (description of a as text)",
  "    on error",
  '      set end of names to ""',
  "    end try",
  "  end repeat",
  "  return ((count of accts) as text) & linefeed & (names as text)",
  "end tell",
].join("\n");

function parseAccountDescription(raw: string): string | undefined {
  const cleaned = raw
    .trim()
    .replace(/^[EP]:/i, "")
    .trim();
  if (!cleaned || cleaned.toLowerCase() === "missing value") return undefined;
  return cleaned;
}

function parseAccountsOutput(raw: string): {
  count: number;
  account?: string;
} {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const count = Number.parseInt((lines[0] ?? "").trim(), 10);
  if (Number.isNaN(count)) return { count: Number.NaN };
  if (count <= 0) return { count: 0 };
  const accounts = lines
    .slice(1)
    .map(parseAccountDescription)
    .filter((value): value is string => Boolean(value));
  const unique = [...new Set(accounts)];
  return {
    count,
    ...(unique.length > 0 ? { account: unique.join(" · ") } : {}),
  };
}

// What imsg needs on this Mac: Full Disk Access to read the Messages
// database, and permission to control Messages to send. The Messages probe
// can show a system prompt and launch Messages, so it runs only after the
// person asked once; reading the database never prompts.
export class IMessagePermissions {
  readonly #home: string;
  readonly #probes: PermissionProbes;
  readonly #asked: () => boolean;
  readonly #enabled: () => boolean;
  readonly #markAsked: () => void;

  constructor(options: {
    home: string;
    asked: () => boolean;
    markAsked: () => void;
    // Whether iMessage is turned on; off, Messages is never scripted.
    enabled: () => boolean;
    probes?: PermissionProbes;
  }) {
    this.#enabled = options.enabled;
    this.#home = options.home;
    this.#asked = options.asked;
    this.#markAsked = options.markAsked;
    this.#probes = options.probes ?? nodeProbes;
  }

  async checks(): Promise<IMessageChecks> {
    const fullDisk = await this.#fullDisk();
    // The probe can launch Messages, which nobody who turned this off wants.
    if (!this.#asked() || !this.#enabled())
      return {
        fullDisk,
        messagesAutomation: "unknown",
        iMessageSignedIn: "unknown",
      };
    return { fullDisk, ...(await this.#messages()) };
  }

  // Shows the system prompt to control Messages.
  async requestAutomation(): Promise<void> {
    this.#markAsked();
    await this.#messages();
  }

  async #fullDisk(): Promise<MessagesDiskStatus> {
    try {
      await this.#probes.openFile(
        path.join(this.#home, "Library/Messages/chat.db"),
      );
      return "granted";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return "messagesNotSetUp";
      return denied(error) ? "denied" : "unknown";
    }
  }

  async #messages(): Promise<Omit<IMessageChecks, "fullDisk">> {
    try {
      const { count, account } = parseAccountsOutput(
        await this.#probes.appleScript(READ_ACCOUNTS),
      );
      return {
        messagesAutomation: "granted",
        iMessageSignedIn: Number.isNaN(count)
          ? "unknown"
          : count > 0
            ? "yes"
            : "no",
        ...(account ? { iMessageAccount: account } : {}),
      };
    } catch (error) {
      return {
        messagesAutomation: String(error).includes(AUTOMATION_DENIED)
          ? "denied"
          : "unknown",
        iMessageSignedIn: "unknown",
      };
    }
  }
}
