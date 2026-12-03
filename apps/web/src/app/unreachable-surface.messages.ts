import { defineMessages } from "@/i18n/messages";

/** Copy for the lazy-loaded full-page unreachable / recovery surface. */
export const unreachableSurfaceMessages = defineMessages("unreachableSurface", {
  unreachableDescription: "Check your connection, then try again.",
  reconnectingTitle: "Reconnecting to Linger",
  reconnectingDescription:
    "Checking the connection and restoring your session.",
  localServiceTitle: "Local service isn't responding",
  localServiceDescription:
    "Local services may still be starting. Your local data is safely retained.",
  offlineTitle: "You're offline",
  offlineDescription:
    "No network detected. Linger will reconnect once you're back online.",
  persistentTitle: "Still can't reach Linger",
  persistentDescription:
    "Multiple attempts timed out. Inspect diagnostics for details.",
  recoveredTitle: "Back online",
  recoveredDescription:
    "Connection is restored. Pick up right where you left off.",
  retryAction: "Try again",
  connectingAction: "Connecting…",
  openLingerAction: "Open Linger",
  viewDiagnosticsAction: "Diagnostics",
  retryingIn: "Retrying in {seconds}s",
  autoRetryPaused: "Auto-retry paused",
  pauseAction: "Pause",
  resumeAction: "Resume",
  detailsAction: "Details",
  offlineAutoRetry: "Retries automatically when online",
  triedCount: {
    one: "Tried {count} time",
    other: "Tried {count} times",
  },
  copyDiagnosticsAction: "Copy diagnostics",
  openSettingsAction: "Settings",
  recoveredMeta: "Connected · {ms}ms latency",
  diagnosticsCopiedToast: "Diagnostics copied",
  diagnosticsCopyFailedToast: "Couldn't copy diagnostics",
  reconnectedToast: "Reconnected to Linger",
  retryFailedToast: "Still unable to connect",
  diagnosticsTitle: "Connection diagnostics",
  diagnosticsDescription:
    "Inspect the current endpoint and error status for troubleshooting",
  diagnosticsEndpointLabel: "Endpoint",
  diagnosticsStatusLabel: "Status",
  diagnosticsErrorCodeLabel: "Error code",
  diagnosticsDetailLabel: "Details",
  diagnosticsStatusUnreachable: "Service unreachable",
  diagnosticsStatusReconnecting: "Attempting handshake…",
  diagnosticsStatusLocal: "Local service restarting",
  diagnosticsStatusOffline: "Device offline",
  diagnosticsStatusPersistent: {
    one: "{count} consecutive timeout",
    other: "{count} consecutive timeouts",
  },
  diagnosticsStatusRecovered: "Healthy ({ms}ms)",
});
