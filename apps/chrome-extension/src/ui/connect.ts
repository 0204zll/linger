import { validateLoopbackRelayUrl } from "../cdp-policy.js";
import {
  KEEPALIVE_INTERVAL_MS,
  MAX_RELAY_PROTOCOL_VERSION,
  MIN_RELAY_PROTOCOL_VERSION,
} from "../constants.js";

interface TicketConnectReply {
  readonly ok: boolean;
  readonly connected?: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly error?: string;
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing element #${id}`);
  }
  return element as T;
}

function parseClientName(raw: string | null): string {
  if (!raw) return "Linger Agent";
  try {
    const parsed = JSON.parse(raw) as { name?: unknown };
    return typeof parsed.name === "string" && parsed.name.length > 0
      ? parsed.name
      : "Linger Agent";
  } catch {
    return "Linger Agent";
  }
}

async function initConnectPage(): Promise<void> {
  const titleEl = byId<HTMLHeadingElement>("title");
  const subtitleEl = byId<HTMLParagraphElement>("subtitle");
  const statusEl = byId<HTMLDivElement>("status");

  const params = new URLSearchParams(window.location.search);
  const relayUrl = params.get("mcpRelayUrl");
  const ticket = params.get("token");
  const clientName = parseClientName(params.get("client"));
  const background = params.get("background") === "true";
  const tabGroupTitle = params.get("tabGroupTitle") ?? undefined;

  // Strip the one-time ticket from the address bar immediately.
  if (ticket) {
    const scrubbed = new URL(window.location.href);
    scrubbed.searchParams.delete("token");
    window.history.replaceState(null, "", scrubbed);
  }

  const urlError = validateLoopbackRelayUrl(relayUrl);
  if (urlError || !relayUrl) {
    showRejected(
      titleEl,
      subtitleEl,
      statusEl,
      "Connection blocked",
      urlError ?? "Missing loopback relay address.",
    );
    return;
  }

  const parsedVersion = Number.parseInt(
    params.get("protocolVersion") ?? "",
    10,
  );
  const protocolVersion = Number.isNaN(parsedVersion) ? 1 : parsedVersion;
  if (
    protocolVersion < MIN_RELAY_PROTOCOL_VERSION ||
    protocolVersion > MAX_RELAY_PROTOCOL_VERSION
  ) {
    showRejected(
      titleEl,
      subtitleEl,
      statusEl,
      "Unsupported protocol version",
      `Expected relay protocol ${String(MIN_RELAY_PROTOCOL_VERSION)}..${String(MAX_RELAY_PROTOCOL_VERSION)}, received ${String(protocolVersion)}.`,
    );
    return;
  }

  if (!ticket) {
    showRejected(
      titleEl,
      subtitleEl,
      statusEl,
      "Connection denied",
      "No valid Linger session ticket was provided. Pair Chrome from Linger to connect.",
    );
    return;
  }

  const keepalive = setInterval(() => {
    void chrome.runtime.sendMessage({ type: "keepalive" }).catch(() => {});
  }, KEEPALIVE_INTERVAL_MS);

  try {
    const reply = (await chrome.runtime.sendMessage({
      type: "connectWithTicket",
      relayUrl,
      ticket,
      clientName,
      background,
      tabGroupTitle,
    })) as TicketConnectReply;
    if (!reply.ok || !reply.connected) {
      showRejected(
        titleEl,
        subtitleEl,
        statusEl,
        "Connection rejected",
        reply.errorMessage ??
          reply.error ??
          "Linger Computer did not recognize this session ticket.",
      );
      return;
    }
    titleEl.textContent = "Connected";
    subtitleEl.textContent = `${clientName} is connected.`;
    statusEl.className = "banner ok";
    statusEl.textContent = "Session active.";
    statusEl.classList.remove("hidden");
  } catch (error) {
    showRejected(
      titleEl,
      subtitleEl,
      statusEl,
      "Connection failed",
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    clearInterval(keepalive);
  }
}

function showRejected(
  titleEl: HTMLElement,
  subtitleEl: HTMLElement,
  statusEl: HTMLElement,
  title: string,
  detail: string,
): void {
  titleEl.textContent = title;
  subtitleEl.textContent = "No tab was attached.";
  statusEl.className = "banner danger";
  statusEl.textContent = detail;
  statusEl.classList.remove("hidden");
}

void initConnectPage();
