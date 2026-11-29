import type { ActiveSessionSummary } from "../connection-broker.js";
import type { PendingPairingSummary } from "../native-bridge.js";
import type { StoredGrant } from "../storage.js";

interface ManageStateReply {
  readonly ok: boolean;
  readonly extensionId?: string;
  readonly daemonReachable?: boolean;
  readonly nativeSubscribed?: boolean;
  readonly fileAccess?: boolean;
  readonly grants?: readonly StoredGrant[];
  readonly sessions?: readonly ActiveSessionSummary[];
  readonly pendingPairing?: PendingPairingSummary;
  readonly error?: string;
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing element #${id}`);
  }
  return element as T;
}

async function renderManagePage(): Promise<void> {
  const pillEl = byId<HTMLSpanElement>("bridge-pill");
  const pendingCard = byId<HTMLElement>("pending-card");
  const pendingDesc = byId<HTMLParagraphElement>("pending-desc");
  const pendingCode = byId<HTMLDivElement>("pending-code");
  const openPairBtn = byId<HTMLButtonElement>("open-pair-btn");
  const grantsList = byId<HTMLDivElement>("grants-list");
  const sessionsList = byId<HTMLDivElement>("sessions-list");
  const fileAccessText = byId<HTMLParagraphElement>("file-access-text");
  const fileAccessActions = byId<HTMLDivElement>("file-access-actions");
  const openExtSettingsBtn = byId<HTMLButtonElement>("open-ext-settings-btn");

  const state = (await chrome.runtime.sendMessage({
    type: "getManageState",
  })) as ManageStateReply;

  if (!state.ok) {
    pillEl.className = "pill warn";
    pillEl.textContent = "Error";
    grantsList.textContent = state.error ?? "Could not load extension state.";
    return;
  }

  if (state.daemonReachable) {
    pillEl.className = "pill ok";
    pillEl.textContent = state.nativeSubscribed
      ? "Linger Computer online"
      : "Linger reachable";
  } else {
    pillEl.className = "pill warn";
    pillEl.textContent = "Linger Computer offline";
  }

  if (state.pendingPairing) {
    const pairing = state.pendingPairing;
    pendingCard.classList.remove("hidden");
    pendingDesc.textContent = `${pairing.computer_name} is waiting to pair with this Chrome profile.`;
    pendingCode.textContent = pairing.code;
    openPairBtn.onclick = () => {
      void chrome.runtime.sendMessage({
        type: "openPairingPage",
        requestId: pairing.request_id,
      });
    };
  } else {
    pendingCard.classList.add("hidden");
  }

  const grants = state.grants ?? [];
  grantsList.replaceChildren();
  if (grants.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = state.daemonReachable
      ? "No computer is paired with this Chrome profile yet. Open Linger and click Connect Chrome."
      : "No computer is paired yet. Start Linger on this computer, then click Connect Chrome.";
    grantsList.appendChild(empty);
  } else {
    for (const grant of grants) {
      const row = document.createElement("div");
      row.className = "row";

      const info = document.createElement("div");
      const title = document.createElement("div");
      title.className = "row-title";
      title.textContent = grant.computerName;
      const sub = document.createElement("div");
      sub.className = "row-sub";
      sub.textContent = `Authorized ${new Date(grant.approvedAt).toLocaleString()}`;
      info.append(title, sub);

      const revokeBtn = document.createElement("button");
      revokeBtn.className = "danger";
      revokeBtn.type = "button";
      revokeBtn.textContent = "Revoke";
      revokeBtn.addEventListener("click", () => {
        revokeBtn.disabled = true;
        revokeBtn.textContent = "Revoking…";
        void chrome.runtime
          .sendMessage({ type: "revokeGrant", grantId: grant.grantId })
          .then(() => renderManagePage());
      });

      row.append(info, revokeBtn);
      grantsList.appendChild(row);
    }
  }

  const sessions = state.sessions ?? [];
  sessionsList.replaceChildren();
  if (sessions.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "No active Agent sessions.";
    sessionsList.appendChild(empty);
  } else {
    for (const session of sessions) {
      const row = document.createElement("div");
      row.className = "row";

      const info = document.createElement("div");
      const title = document.createElement("div");
      title.className = "row-title";
      title.textContent = session.clientName;
      const sub = document.createElement("div");
      sub.className = "row-sub";
      const count = session.tabIds.length;
      sub.textContent =
        count === 1 ? "1 controlled tab" : `${String(count)} controlled tabs`;
      info.append(title, sub);

      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.textContent = "Stop";
      stopBtn.addEventListener("click", () => {
        stopBtn.disabled = true;
        void chrome.runtime
          .sendMessage({
            type: "disconnectSession",
            sessionId: session.id,
            grantId: session.grantId,
          })
          .then(() => renderManagePage());
      });

      row.append(info, stopBtn);
      sessionsList.appendChild(row);
    }
    if (sessions.length > 1) {
      const stopAllRow = document.createElement("div");
      stopAllRow.className = "actions";
      const stopAllBtn = document.createElement("button");
      stopAllBtn.className = "danger";
      stopAllBtn.type = "button";
      stopAllBtn.textContent = "Stop All Sessions";
      stopAllBtn.addEventListener("click", () => {
        stopAllBtn.disabled = true;
        void chrome.runtime
          .sendMessage({ type: "disconnectAllSessions" })
          .then(() => renderManagePage());
      });
      stopAllRow.appendChild(stopAllBtn);
      sessionsList.appendChild(stopAllRow);
    }
  }

  if (state.fileAccess) {
    fileAccessText.textContent =
      "Enabled. Agents can attach local files in web upload controls.";
    fileAccessActions.classList.add("hidden");
  } else {
    fileAccessText.textContent =
      "Disabled. Turn on 'Allow access to file URLs' in Chrome extension settings if an Agent needs to upload local files.";
    fileAccessActions.classList.remove("hidden");
    openExtSettingsBtn.onclick = () => {
      void chrome.runtime.sendMessage({ type: "openExtensionSettings" });
    };
  }
}

void renderManagePage();
