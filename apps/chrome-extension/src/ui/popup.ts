import type { ActiveSessionSummary } from "../connection-broker.js";
import type { PendingPairingSummary } from "../native-bridge.js";
import type { StoredGrant } from "../storage.js";

interface PopupStateReply {
  readonly ok: boolean;
  readonly daemonReachable?: boolean;
  readonly fileAccess?: boolean;
  readonly grants?: readonly StoredGrant[];
  readonly sessions?: readonly ActiveSessionSummary[];
  readonly pendingPairing?: PendingPairingSummary;
  readonly error?: string;
}

interface PopupActionReply {
  readonly ok: boolean;
  readonly error?: string;
}

function formatError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string" && error) {
    return error;
  }
  return fallback;
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing element #${id}`);
  }
  return element as T;
}

export async function renderPopup(): Promise<void> {
  const statusDot = byId<HTMLSpanElement>("status-dot");
  const statusText = byId<HTMLSpanElement>("status-text");
  const statusSub = byId<HTMLSpanElement>("status-sub");
  const pendingSection = byId<HTMLElement>("pending-section");
  const pendingLabel = byId<HTMLSpanElement>("pending-label");
  const pendingCode = byId<HTMLSpanElement>("pending-code");
  const openPairBtn = byId<HTMLButtonElement>("open-pair-btn");
  const sessionsSection = byId<HTMLElement>("sessions-section");
  const sessionsList = byId<HTMLDivElement>("sessions-list");
  const stopAllDivider = byId<HTMLDivElement>("stop-all-divider");
  const stopAllBtn = byId<HTMLButtonElement>("stop-all-btn");
  const manageBtn = byId<HTMLButtonElement>("manage-btn");
  const fileAccessBtn = byId<HTMLButtonElement>("file-access-btn");

  const showActionError = (error: unknown, fallback: string): void => {
    statusDot.className = "popup-dot warn";
    statusSub.textContent = formatError(error, fallback);
  };

  manageBtn.onclick = () => {
    void chrome.runtime
      .sendMessage({ type: "openManagePage" })
      .then(() => {
        window.close();
      })
      .catch((error: unknown) => {
        showActionError(error, "Could not open Manage Connections.");
      });
  };
  fileAccessBtn.onclick = () => {
    void chrome.runtime
      .sendMessage({ type: "openExtensionSettings" })
      .then(() => {
        window.close();
      })
      .catch((error: unknown) => {
        showActionError(error, "Could not open extension settings.");
      });
  };

  let state: PopupStateReply;
  try {
    state = (await chrome.runtime.sendMessage({
      type: "getManageState",
    })) as PopupStateReply;
  } catch (error) {
    statusDot.className = "popup-dot warn";
    statusText.textContent = "Unavailable";
    statusSub.textContent = formatError(error, "Could not reach Linger.");
    return;
  }

  if (!state.ok) {
    statusDot.className = "popup-dot warn";
    statusText.textContent = "Unavailable";
    statusSub.textContent = state.error ?? "Could not reach Linger.";
    return;
  }

  const sessions = state.sessions ?? [];
  const grants = state.grants ?? [];

  if (sessions.length > 0) {
    statusDot.className = "popup-dot active";
    statusText.textContent =
      sessions.length === 1
        ? "Running 1 Task"
        : `Running ${String(sessions.length)} Tasks`;
    const totalTabs = sessions.reduce((sum, s) => sum + s.tabIds.length, 0);
    statusSub.textContent =
      totalTabs === 1 ? "1 tab" : `${String(totalTabs)} tabs`;
  } else if (state.daemonReachable) {
    statusDot.className = grants.length > 0 ? "popup-dot ok" : "popup-dot idle";
    statusText.textContent = grants.length > 0 ? "Linger Connected" : "Ready";
    statusSub.textContent = grants.length > 0 ? "Idle" : "Not paired";
  } else {
    statusDot.className = "popup-dot warn";
    statusText.textContent = "Linger Offline";
    statusSub.textContent = "";
  }

  if (state.pendingPairing) {
    const pairing = state.pendingPairing;
    pendingSection.classList.remove("hidden");
    pendingLabel.textContent = `Pair ${pairing.computer_name}`;
    pendingCode.textContent = pairing.code;
    openPairBtn.onclick = () => {
      void chrome.runtime
        .sendMessage({
          type: "openPairingPage",
          requestId: pairing.request_id,
        })
        .then(() => {
          window.close();
        })
        .catch((error: unknown) => {
          showActionError(error, "Could not open pairing request.");
        });
    };
  } else {
    pendingSection.classList.add("hidden");
  }

  sessionsList.replaceChildren();
  if (sessions.length === 0) {
    sessionsSection.classList.add("hidden");
  } else {
    sessionsSection.classList.remove("hidden");
    for (const session of sessions) {
      const btn = document.createElement("button");
      btn.className = "popup-item";
      btn.type = "button";

      const glyph = document.createElement("span");
      glyph.className = "popup-stop-glyph";
      glyph.setAttribute("aria-hidden", "true");

      const label = document.createElement("span");
      label.className = "popup-item-label";
      label.textContent = `Stop ${session.clientName}`;

      const tabs = document.createElement("span");
      tabs.className = "popup-item-meta";
      tabs.textContent =
        session.tabIds.length === 1
          ? "1 tab"
          : `${String(session.tabIds.length)} tabs`;

      btn.append(glyph, label, tabs);
      btn.addEventListener("click", () => {
        btn.disabled = true;
        void chrome.runtime
          .sendMessage({
            type: "disconnectSession",
            sessionId: session.id,
            grantId: session.grantId,
          })
          .then((reply) => {
            const res = reply as PopupActionReply | undefined;
            if (res && !res.ok) {
              throw new Error(res.error ?? "Could not stop session.");
            }
            return renderPopup();
          })
          .catch((error: unknown) => {
            showActionError(error, "Could not stop session.");
          })
          .finally(() => {
            btn.disabled = false;
          });
      });
      sessionsList.appendChild(btn);
    }

    if (sessions.length > 1) {
      stopAllDivider.classList.remove("hidden");
      stopAllBtn.classList.remove("hidden");
      stopAllBtn.disabled = false;
      stopAllBtn.onclick = () => {
        stopAllBtn.disabled = true;
        void chrome.runtime
          .sendMessage({ type: "disconnectAllSessions" })
          .then((reply) => {
            const res = reply as PopupActionReply | undefined;
            if (res && !res.ok) {
              throw new Error(res.error ?? "Could not stop sessions.");
            }
            return renderPopup();
          })
          .catch((error: unknown) => {
            showActionError(error, "Could not stop sessions.");
          })
          .finally(() => {
            stopAllBtn.disabled = false;
          });
      };
    } else {
      stopAllDivider.classList.add("hidden");
      stopAllBtn.classList.add("hidden");
    }
  }

  if (state.fileAccess === false) {
    fileAccessBtn.classList.remove("hidden");
  } else {
    fileAccessBtn.classList.add("hidden");
  }
}

if (typeof document !== "undefined" && document.getElementById("status-dot")) {
  void renderPopup();
}
