import { defineMessages } from "@/i18n/messages";

export const accountMenuMessages = defineMessages("accountMenu", {
  label: "Account menu",
  localWorkspace: "Local workspace",
  settings: "Settings",
  saveDiagnostics: "Save diagnostics…",
  saveDiagnosticsFailed: "Diagnostics could not be saved. Try again.",
  updates: "Updates",
  logOut: "Log out",
  loggingOut: "Logging out...",
  checking: "Checking for updates…",
  downloading: "Downloading Linger {version}…",
  ready: "Linger {version} is ready to install",
  waiting: "Updating to {version} when tasks finish",
  installing: "Updating to {version}…",
  serviceDownloading: "Downloading service update…",
  serviceReady: "Service update available",
  serviceWaiting: "Will update services when tasks finish",
  serviceInstalling: "Updating services…",
  available: "Linger {version} is available",
  failed: "Update failed: {error}",
});
