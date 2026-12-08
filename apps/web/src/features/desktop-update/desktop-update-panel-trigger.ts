// Lightweight opener bridge so callers outside the lazy desktop-update chunk
// (such as AccountMenu's "Updates" row in settings IA v4) can open the v12
// software update sheet without importing its runtime, UI, or styles eagerly.

export const DESKTOP_UPDATE_PANEL_OPEN_EVENT =
  "linger:open-desktop-update-panel";

type PanelOpener = () => void;

export function registerDesktopUpdatePanelOpener(
  opener: PanelOpener,
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const onEvent = (event: Event) => {
    event.preventDefault();
    opener();
  };
  window.addEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onEvent);
  return () => {
    window.removeEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onEvent);
  };
}

/** Opens the v12 software update sheet when the desktop update runtime is mounted. */
export function openDesktopUpdatePanel(): boolean {
  if (typeof window === "undefined") return false;
  return !window.dispatchEvent(
    new CustomEvent(DESKTOP_UPDATE_PANEL_OPEN_EVENT, { cancelable: true }),
  );
}
