import { defineMessages } from "@/i18n/messages";

/** Messages for the lazy-loaded v12 desktop update orb and macOS update sheet. */
export const desktopUpdateMessages = defineMessages("desktopUpdate", {
  close: "Close",
  titleVersion: "Linger {version}",
  currentVersion: "Current {version}",

  // Bottom-left porcelain orb tooltip & accessible labels
  tooltipAvailable: "Linger {version} available",
  tooltipDownloading: "Downloading {version}",
  tooltipDownloadingPercent: "Downloading {version} · {percent}%",
  tooltipWaiting: "Waiting to install {version}",
  tooltipInstalling: "Installing {version}",
  tooltipRollback: "Previous update rolled back",
  tooltipFailed: "Update check failed",

  // Sheet header single-line status subtitle
  subReadyReload: "Ready to install with a quick page reload",
  subReadyServices: "Ready to install with a quick service restart",
  subReadyApp: "Ready to install after restarting Linger",
  subAvailableShell: "A new installer is available to download",
  subDownloading: "Downloading in the background",
  subWaiting: "Ready once your active task finishes",
  subInstalling: "Applying update…",
  subRollback: "Previous update rolled back safely to {version}",
  subFailed: "Could not complete update; staying on {version}",
  subChecking: "Checking for updates…",
  subUpToDate: "Linger is up to date",

  // Inline progress band (downloading)
  downloadingLabel: "Downloading Linger {version}",
  downloadingPreparing: "Preparing…",
  downloadingProgress: "{percent}% — {downloaded} of {total}",

  // Understated rollback / error footnote below the release notes plate
  rollbackBanner:
    "Package verification did not complete. Retry whenever you're ready.",
  failedBanner: "Update failed: {error}",

  // Single-version dynamic release notes
  notesLeadDefault:
    "This update includes the following improvements and fixes:",
  notesLoading: "Loading release notes…",
  notesEmptyFallback:
    "Detailed release notes aren't available for this version. It includes general improvements and stability fixes.",
  notesUpToDate: "You are running the latest available version of Linger.",

  // Footer action buttons
  notNow: "Not Now",
  hide: "Hide",
  updateNow: "Update Now",
  download: "Download",
  waitingCta: "Waiting…",
  updatingCta: "Updating…",
  tryAgain: "Try Again",
  checkForUpdates: "Check for Updates",
  checkingCta: "Checking…",
});
