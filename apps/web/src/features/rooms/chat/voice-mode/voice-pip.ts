import { useSyncExternalStore } from "react";

import { translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { voiceWindowMessages } from "./voice-window.messages";

/**
 * The window name the desktop app recognizes; it floats the window opened
 * under it. The suffix keeps a window that is still closing from being reused.
 */
const desktopWindowTarget = "linger-voice-window";
const desktopIslandWindowTarget = `${desktopWindowTarget}-island`;
let desktopWindowCount = 0;

interface PipSize {
  height: number;
  width: number;
}

/** Voice Mode and Recording never run together; each asks for its own window. */
export type VoicePipOwner = "voice-mode" | "recording";

// Initial dimensions for each desktop window. Modern desktop builds open Voice
// Mode as a frameless 360x48 capsule; older framed builds keep the 96px floor.
const pipSizes = {
  "voice-mode": { height: 96, width: 360 },
  recording: { height: 720, width: 420 },
} satisfies Record<VoicePipOwner, PipSize>;

const framelessIslandSize: PipSize = { height: 48, width: 360 };

// What the desktop shows as the window's name.
const pipTitles = {
  "voice-mode": voiceWindowMessages.title,
  recording: voiceWindowMessages.meetingTitle,
} satisfies Record<VoicePipOwner, Message<string>>;

interface ActiveVoicePip {
  cleanup: () => void;
  frameName: string;
  frameless: boolean;
  owner: VoicePipOwner;
  window: Window;
}

let pip: ActiveVoicePip | undefined;
const listeners = new Set<() => void>();
const closedByHuman = new Set<(owner: VoicePipOwner) => void>();

export interface VoicePipBounds {
  readonly expanded: boolean;
  readonly height: number;
  readonly width: number;
}

interface DesktopVoiceWindowBridge {
  floats?: unknown;
  framelessIsland?: unknown;
  onClosed?: (callback: (frameName: string) => void) => () => void;
  setBounds?: (frameName: string, bounds: VoicePipBounds) => Promise<void>;
  showMainWindow?: unknown;
}

function desktopVoiceWindow(): DesktopVoiceWindowBridge | undefined {
  return (
    window as Window & {
      lingerDesktop?: {
        voiceWindow?: DesktopVoiceWindowBridge;
      };
    }
  ).lingerDesktop?.voiceWindow;
}

/**
 * Only the desktop app can float a window without browser-owned chrome: it
 * marks that with `window.lingerDesktop.voiceWindow`, opens the blank window
 * the page asks for under `desktopWindowTarget` and keeps it on top, also
 * while its main window is minimized or closed to the tray. There the voice
 * windows live only in that window; a browser keeps them in the page.
 */
export function voicePipSupported() {
  const voiceWindow = desktopVoiceWindow();
  // Apps before `floats` marked it with their way back to the main window.
  return (
    voiceWindow?.floats === true ||
    typeof voiceWindow?.showMainWindow === "function"
  );
}

function publish(next: typeof pip) {
  pip = next;
  for (const listener of listeners) listener();
}

/** Whether the desktop shell supports the frameless transparent Voice Mode capsule. */
export function voicePipFramelessIsland() {
  return desktopVoiceWindow()?.framelessIsland === true;
}

/** Resizes the active frameless desktop capsule and updates user resizability. */
export async function setVoicePipBounds(
  owner: VoicePipOwner,
  bounds: VoicePipBounds,
): Promise<boolean> {
  if (pip?.owner !== owner || !pip.frameless) return false;
  const setBounds = desktopVoiceWindow()?.setBounds;
  if (typeof setBounds !== "function") return false;
  try {
    await setBounds(pip.frameName, {
      expanded: bounds.expanded,
      height: Math.round(bounds.height),
      width: Math.round(bounds.width),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens the always-on-top window a voice window moves into, so it stays
 * visible over other tabs and apps and can be dragged anywhere on the desktop.
 * Call it synchronously from the click handler so the desktop window opens
 * under that gesture. Resolves undefined when the client refuses.
 */
export async function openVoicePip(
  owner: VoicePipOwner,
): Promise<Window | undefined> {
  if (!voicePipSupported()) return undefined;
  // A page gets one such window; the newest owner takes it.
  if (pip?.owner === owner) return pip.window;
  if (pip) closeVoicePip(pip.owner);
  try {
    const frameless = owner === "voice-mode" && voicePipFramelessIsland();
    const { height, width } = frameless ? framelessIslandSize : pipSizes[owner];
    const targetPrefix = frameless
      ? desktopIslandWindowTarget
      : desktopWindowTarget;
    const targetName = `${targetPrefix}-${++desktopWindowCount}`;
    const opened = window.open(
      "",
      targetName,
      `popup=yes,width=${width},height=${height}`,
    );
    if (!opened) return undefined;
    opened.document.title = translate(pipTitles[owner]);
    const stopMirroring = mirrorStyles(opened.document, {
      transparent: frameless,
    });
    let cleanedUp = false;
    let stopDesktopClose: (() => void) | undefined;
    const onOpenerLeave = () => {
      if (pip?.window !== opened) return;
      // The opener page is reloading or unloading: detach and close the
      // floating window without firing closedByHuman or notifying React
      // subscribers, which would otherwise reopen a replacement window.
      pip = undefined;
      cleanup();
      opened.close();
    };
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      stopDesktopClose?.();
      stopDesktopClose = undefined;
      opened.removeEventListener?.("pagehide", onWindowClosed);
      opened.removeEventListener?.("unload", onWindowClosed);
      window.removeEventListener("beforeunload", onOpenerLeave);
      window.removeEventListener("pagehide", onOpenerLeave);
      stopMirroring();
    };
    const onClosed = (fromHost: boolean) => {
      cleanup();
      if (pip?.window !== opened) return;
      // Closed from the window itself rather than from the page: the desktop
      // window has no way back into the page, so this ends its session.
      publish(undefined);
      if (fromHost && !opened.closed) {
        try {
          opened.close();
        } catch {
          // The host already destroyed the native window.
        }
      }
      for (const listener of closedByHuman) listener(owner);
    };
    const onWindowClosed = () => onClosed(false);
    opened.addEventListener("pagehide", onWindowClosed);
    opened.addEventListener("unload", onWindowClosed);
    stopDesktopClose = desktopVoiceWindow()?.onClosed?.((frameName) => {
      if (frameName === targetName) onClosed(true);
    });
    window.addEventListener("beforeunload", onOpenerLeave);
    window.addEventListener("pagehide", onOpenerLeave);
    publish({
      cleanup,
      frameName: targetName,
      frameless,
      owner,
      window: opened,
    });
    return opened;
  } catch {
    return undefined;
  }
}

export function closeVoicePip(owner: VoicePipOwner) {
  if (pip?.owner !== owner) return;
  const current = pip;
  publish(undefined);
  current.cleanup();
  current.window.close();
}

/** Runs when this owner's window closes from the window, not from the page. */
export function onVoicePipClosedByHuman(
  owner: VoicePipOwner,
  listener: () => void,
) {
  const forOwner = (closed: VoicePipOwner) => {
    if (closed === owner) listener();
  };
  closedByHuman.add(forOwner);
  return () => {
    closedByHuman.delete(forOwner);
  };
}

/** This owner's desktop floating window, when it is open. */
export function useVoicePip(owner: VoicePipOwner) {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (pip?.owner === owner ? pip.window : undefined),
    () => undefined,
  );
}

/**
 * Copies the page's styles and theme into the new window, including styles a
 * lazily loaded chunk adds later, so the window looks the same in both places.
 */
function mirrorStyles(
  target: Document,
  options: { readonly transparent?: boolean } = {},
) {
  const root = document.documentElement;
  // The floating window has either its own title bar (Recording) or a custom
  // frameless capsule (Voice Mode), so it takes no room for the main window's
  // macOS inset controls.
  const copyRoot = () => {
    for (const { name, value } of Array.from(root.attributes))
      if (name !== "data-desktop-chrome")
        target.documentElement.setAttribute(name, value);
    target.documentElement.removeAttribute("data-desktop-chrome");
  };
  copyRoot();
  const copy = (node: Node) => {
    if (
      node instanceof HTMLStyleElement ||
      (node instanceof HTMLLinkElement && node.rel === "stylesheet")
    )
      target.head.append(node.cloneNode(true));
  };
  document.head.childNodes.forEach(copy);
  target.body.style.margin = "0";
  if (options.transparent) {
    target.documentElement.style.background = "transparent";
    target.body.style.background = "transparent";
    target.body.style.overflow = "hidden";
  }
  const observer = new MutationObserver((records) => {
    for (const record of records) record.addedNodes.forEach(copy);
  });
  observer.observe(document.head, { childList: true });
  // The language or theme the page switches to later follows into the window.
  const rootObserver = new MutationObserver(copyRoot);
  rootObserver.observe(root, { attributes: true });
  return () => {
    observer.disconnect();
    rootObserver.disconnect();
  };
}

export function resetVoicePipForTest() {
  pip?.cleanup();
  pip = undefined;
  listeners.clear();
  closedByHuman.clear();
}
