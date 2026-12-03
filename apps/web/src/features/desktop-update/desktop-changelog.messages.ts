import { defineMessages } from "@/i18n/messages";

export const desktopChangelogMessages = defineMessages("desktopChangelog", {
  // Capsule labels (complete RichMessage sentences) & CTAs
  capsuleRegion: "App update notification",
  capsuleReady: "<ver>{version}</ver><long> ready</long>",
  capsuleReadyAction: "See changes",
  capsuleWaiting: "<ver>{version}</ver><long> waiting</long>",
  capsuleWaitingAction: "View",
  capsuleDownloading: "<long>Downloading </long><ver>{version}</ver>",
  capsuleDownloadingPercent:
    "<long>Downloading </long><ver>{version}</ver><muted> {percent}%</muted>",
  capsuleDownloadingAction: "Progress",
  capsuleInstallingText: "Updating…",
  capsuleAvailable: "<long>New </long><ver>{version}</ver>",
  capsuleAvailableAction: "Download",
  capsulePostUpdate: "Updated to <ver>{version}</ver>",
  capsulePostUpdateAction: "What's new",
  capsuleRollback: "Rolled back to <ver>{version}</ver>",
  capsuleRollbackAction: "Details",
  capsuleFailedText: "Update failed",
  capsuleFailedAction: "Retry",
  capsuleDismiss: "Dismiss update notification",

  // Dialog frame & version rail
  dialogLabel: "Release notes",
  releasesHeading: "Releases",
  switchVersionHint: "Switch",
  railUpdateStatus: "Update",
  railJustUpdatedStatus: "Updated",
  railCurrentStatus: "Current",

  // Masthead scope & state tags
  scopeReloadPage: "Hot update · No restart",
  scopeRestartServices: "Service update · Brief restart",
  scopeRestartApp: "Full update · App restart",
  scopeDownloadShell: "New installer required",
  scopeWaiting: "Busy — updates when idle",
  scopeDownloading: "Downloading update…",
  scopeInstalling: "Applying update…",
  scopeFailed: "Update check failed",
  latestLabel: "Latest",
  tagAvailable: "Available",
  tagWaiting: "Waiting",
  tagDownloading: "Downloading",
  tagInstalling: "Updating",
  tagInstaller: "Installer",
  tagJustUpdated: "Just updated",
  tagCurrent: "Current",
  tagArchive: "Archive",
  tagFailed: "Failed",

  // Inline notices
  rollbackBannerTitle: "Rolled back to {version}",
  dismissRollback: "Dismiss rollback notice",
  waitingBannerTitle: "Waiting for active task or voice",
  waitingBannerBody: "Applies automatically when idle.",
  failedBannerTitle: "Update check failed",

  // Editorial content & fallback
  fallbackTitle: "Detailed release notes unavailable",
  fallbackBody:
    "You can still install this update or open GitHub for full notes.",
  loadingNotes: "Loading release notes…",
  fixesHeading: "Fixes",
  githubLink: "GitHub",

  // Footer progress & actions
  downloadingWithModules: "Downloading ({modules})",
  downloadingGeneric: "Downloading update…",
  applyingProgress: "Applying update…",
  later: "Later",
  gotIt: "Got it",
  retryCheck: "Retry",
  reloadToUpdate: "Reload to update",
  updateNow: "Update now",
  restartToUpdate: "Restart to update",
  downloadInstaller: "Download",
  waitingIdleButton: "Waiting…",
});
