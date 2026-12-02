// The floating voice window. The page opens it with `window.open("")` and
// fills it with the Voice Mode or Recording window, so the call and its state
// stay in the main page; this file only makes that window float, keeps it from
// outliving the page it belongs to, and keeps the page running while the main
// window is hidden. Electron types only, so a test can pass fakes.

import type { BrowserWindow, WebContents } from "electron";

import {
  framelessVoiceIslandInset,
  supportsFramelessVoiceIsland,
} from "../shared/api.js";

export type VoiceWindowPlatform = NodeJS.Platform;

export function voiceIslandSupported(platform: VoiceWindowPlatform): boolean {
  return supportsFramelessVoiceIsland(platform);
}

export function voiceIslandInset(platform: VoiceWindowPlatform): number {
  return framelessVoiceIslandInset(platform);
}

export interface VoiceWindowSize {
  readonly width: number;
  readonly height: number;
}

export interface VoiceWindowArea extends VoiceWindowSize {
  readonly x: number;
  readonly y: number;
}

export type VoiceWindowKind = "recording" | "island";

// The smallest the framed Recording window gets: the one-row minimized state still fits.
export const VOICE_WINDOW_MIN: VoiceWindowSize = { width: 240, height: 96 };
// The frameless Voice Mode capsule matches the Web island (360x48 collapsed,
// 360x200 minimum when the conversation drawer is open).
export const VOICE_ISLAND_MIN: VoiceWindowSize = { width: 360, height: 48 };
export const VOICE_ISLAND_EXPANDED_MIN: VoiceWindowSize = {
  width: 360,
  height: 200,
};
// The gap the window keeps from the screen's edges when it opens.
const VOICE_WINDOW_MARGIN = 24;

// Where the window opens: the bottom right of the main window's screen, as a
// browser places its picture-in-picture window. A window larger than the
// screen keeps its title bar on the screen. When a transparent capsule carries
// an outer shadow inset, subtract it from the screen margin so the visible pill
// stays at the same visual offset from the screen edge and taskbar.
export const voiceWindowPosition = (
  window: VoiceWindowSize,
  workArea: VoiceWindowArea,
  inset = 0,
): { readonly x: number; readonly y: number } => {
  const margin = Math.max(0, VOICE_WINDOW_MARGIN - Math.max(0, inset));
  return {
    x: Math.max(
      workArea.x,
      workArea.x + workArea.width - window.width - margin,
    ),
    y: Math.max(
      workArea.y,
      workArea.y + workArea.height - window.height - margin,
    ),
  };
};

// Minimum native dimensions for the frameless capsule, clamped to the target
// display's workArea so narrow or short displays never override voiceIslandBounds.
export const voiceIslandMinSize = (
  expanded: boolean,
  workArea: VoiceWindowArea,
  inset = 0,
): VoiceWindowSize => {
  const pad = Math.max(0, Math.round(inset)) * 2;
  const min = expanded ? VOICE_ISLAND_EXPANDED_MIN : VOICE_ISLAND_MIN;
  return {
    width: Math.min(workArea.width, min.width + pad),
    height: Math.min(workArea.height, min.height + pad),
  };
};

// Resizes the frameless Voice Mode capsule while keeping it inside the current
// display's work area. Expanding near the bottom or right edge shifts the
// window back onto screen instead of clipping below it.
export const voiceIslandBounds = (
  current: VoiceWindowArea,
  request: {
    readonly width: number;
    readonly height: number;
    readonly expanded: boolean;
  },
  workArea: VoiceWindowArea,
  inset = 0,
): VoiceWindowArea => {
  const pad = Math.max(0, Math.round(inset)) * 2;
  const min = voiceIslandMinSize(request.expanded, workArea, inset);
  // Collapsed capsules always return to the fixed 360 px pill width plus any
  // shadow buffer (clamped only when the display itself is narrower).
  const requestedWidth = request.expanded
    ? Math.max(min.width, Math.round(request.width))
    : VOICE_ISLAND_MIN.width + pad;
  const width = Math.min(workArea.width, requestedWidth);
  const height = Math.min(
    workArea.height,
    Math.max(min.height, Math.round(request.height)),
  );
  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const maxY = workArea.y + Math.max(0, workArea.height - height);
  return {
    x: Math.min(maxX, Math.max(workArea.x, current.x)),
    y: Math.min(maxY, Math.max(workArea.y, current.y)),
    width,
    height,
  };
};

// How high the window floats: over the main window and every ordinary window.
// Windows and Linux know only on top or not, but on Windows Electron moves a
// window at the levels up to "status" behind the taskbar each time it is
// activated (electron#34814), so there it takes the first level above them.
// macOS keeps "floating", under menus and the Dock, and follows the person
// across Spaces and full-screen apps instead.
export type VoiceWindowLevel = "floating" | "pop-up-menu";
export const voiceWindowLevel = (
  platform: VoiceWindowPlatform,
): VoiceWindowLevel => (platform === "darwin" ? "floating" : "pop-up-menu");

// The window the page's request opens. It has no parent, so it neither
// minimizes nor hides with the main window and the main window never covers
// it; Recording keeps its native title bar, while on macOS and Windows the
// Voice Mode island is a frameless transparent capsule matching the in-page
// pill and stays non-resizable throughout (Electron does not support resizable
// transparent windows across platforms; expand/collapse resizes it
// programmatically via setBounds). Disabling native shadow and OS corner
// rounding on both macOS and Windows (plus thickFrame on Windows) prevents
// macOS's 1 px dark NSWindow border line and Windows DWM rectangular frame or
// focus-loss corner artifacts outside the CSS pill; CSS paints the soft drop
// shadow inside the transparent outer inset instead. Linux stays on the framed
// path because transparency depends on an active compositor. Windows lists
// every window in the taskbar; this one belongs to the main window's session,
// so it is left out there.
export const voiceWindowOptions = (
  platform: VoiceWindowPlatform,
  kind: VoiceWindowKind = "recording",
  inset?: number,
  workArea?: VoiceWindowArea,
) => {
  const common = {
    title: "Linger",
    // The page asks for the size of its content, as in a browser.
    useContentSize: true,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: platform === "win32",
    autoHideMenuBar: true,
  } as const;
  if (kind === "island" && voiceIslandSupported(platform)) {
    const resolvedInset = Math.max(
      0,
      Math.round(inset ?? voiceIslandInset(platform)),
    );
    const pad = resolvedInset * 2;
    const rawWidth = VOICE_ISLAND_MIN.width + pad;
    const rawHeight = VOICE_ISLAND_MIN.height + pad;
    const width = workArea ? Math.min(workArea.width, rawWidth) : rawWidth;
    const height = workArea ? Math.min(workArea.height, rawHeight) : rawHeight;
    return {
      ...common,
      // Explicit initial dimensions override Chromium's window.open popup
      // minimum-height clamp so the 48px capsule (plus any negotiated shadow
      // buffer) opens at pill height before bottom-right placement runs.
      width,
      height,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      roundedCorners: false,
      ...(platform === "win32" ? { thickFrame: false } : {}),
      resizable: false,
      minWidth: width,
      minHeight: height,
    } as const;
  }
  return {
    ...common,
    minWidth: VOICE_WINDOW_MIN.width,
    minHeight: VOICE_WINDOW_MIN.height,
  } as const;
};

// Something whose events should put the window back on top.
export interface VoiceWindowRaiser {
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}
export type VoiceWindowRaiseSource = readonly [
  VoiceWindowRaiser,
  readonly string[],
];

// Hiding or minimizing the main window would otherwise throttle the page's
// timers, which keep the call and the recording going. A window is counted
// from when it is adopted to when it closes, so a closing window cannot lift
// the hold its replacement took.
const holds = new WeakMap<WebContents, number>();
const hold = (opener: WebContents, delta: 1 | -1): void => {
  const count = (holds.get(opener) ?? 0) + delta;
  holds.set(opener, count);
  if (!opener.isDestroyed()) opener.setBackgroundThrottling(count <= 0);
};

// What the page's `window.open` produced. The open handler cannot tell which
// frame asked, so a window opened by a frame of the page, such as a site in
// the link preview, is destroyed instead of getting a window of this app. One
// voice window at a time: the newest request replaces `previous`. Returns the
// function that closes the adopted window, or undefined when it was refused.
export function acceptVoiceWindow(
  child: BrowserWindow,
  opener: WebContents,
  previous: (() => void) | undefined,
  platform: VoiceWindowPlatform,
  raiseOn: readonly VoiceWindowRaiseSource[] = [],
  onUserClose?: () => void,
): (() => void) | undefined {
  if (child.webContents.opener !== opener.mainFrame) {
    child.destroy();
    return undefined;
  }
  previous?.();
  return adoptVoiceWindow(child, opener, platform, raiseOn, onUserClose);
}

// Floats `child` over other apps and ties it to `opener`. Returns a function
// that closes it. Each event of `raiseOn` (the main window coming back or
// taking focus, a screen being added, removed or rearranged) puts the window
// on top again: Windows can drop a window out of the always-on-top band, and
// asking again only restacks it without taking focus.
export function adoptVoiceWindow(
  child: BrowserWindow,
  opener: WebContents,
  platform: VoiceWindowPlatform,
  raiseOn: readonly VoiceWindowRaiseSource[] = [],
  onUserClose?: () => void,
): () => void {
  const level = voiceWindowLevel(platform);
  const raise = (): void => {
    if (!child.isDestroyed()) child.setAlwaysOnTop(true, level);
  };
  raise();
  const sources: VoiceWindowRaiseSource[] = [
    [child, ["show", "restore"]],
    ...raiseOn,
  ];
  for (const [source, events] of sources)
    for (const event of events) source.on(event, raise);
  if (platform === "darwin")
    child.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  child.setMenuBarVisibility(false);
  // The page names the window in the interface language (English "Meeting");
  // an empty or blank-page title keeps the window's own "Linger".
  child.on("page-title-updated", (event, title) => {
    event.preventDefault();
    const named = title.trim();
    if (named && named !== "about:blank" && !child.isDestroyed())
      child.setTitle(named);
  });

  const contents = child.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-attach-webview", (event) => event.preventDefault());

  hold(opener, 1);
  // Destroy rather than close on main-process teardown (navigation, crash,
  // replacement, or main-window close) so Electron does not dispatch popup
  // `pagehide` into a still-alive opener page as if the user clicked the
  // floating window's close button; Electron still emits `closed` on `child`.
  let closingByTeardown = false;
  const close = (): void => {
    closingByTeardown = true;
    if (!child.isDestroyed()) child.destroy();
  };
  const onNavigate = (details: {
    isMainFrame: boolean;
    isSameDocument: boolean;
  }): void => {
    if (details.isMainFrame && !details.isSameDocument) close();
  };
  opener.on("did-start-navigation", onNavigate);
  opener.on("render-process-gone", close);
  // On Linux X11 (Electron 44), letting BrowserWindow's default close flow
  // delegate to an unnavigated `window.open("about:blank")` popup WebContents
  // can leave the popup WebContents alive in CDP while skipping `closed` and
  // DOM `pagehide`. Intercept direct user/WM `close` on Linux only so macOS
  // and Windows keep normal `pagehide` dispatch for older Web releases while
  // `closed` still notifies `onUserClose`; `child.destroy()` synchronously
  // emits `closed` and destroys the guest WebContents via BrowserWindow's
  // destructor.
  if (platform === "linux") {
    child.on("close", (event) => {
      if (closingByTeardown) return;
      event.preventDefault();
      if (!child.isDestroyed()) child.destroy();
    });
  }
  child.once("closed", () => {
    for (const [source, events] of sources)
      for (const event of events) source.off(event, raise);
    opener.off("did-start-navigation", onNavigate);
    opener.off("render-process-gone", close);
    hold(opener, -1);
    if (!closingByTeardown && !opener.isDestroyed()) onUserClose?.();
  });
  return close;
}
