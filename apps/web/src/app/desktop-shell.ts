import { useEffect, useState } from "react";

export type DesktopPlatform = "darwin" | "win32" | "linux";

/**
 * The desktop app (its preload exposes `window.lingerDesktop`) lays the
 * window out as a fixed module rail, a collapsible list and content cards on
 * a grey frame. Browsers keep the web layout. Styles key off
 * html[data-desktop-shell], set here rather than by the preload so desktop
 * builds that predate it get the same layout.
 */
export function isDesktopShell(): boolean {
  return typeof window !== "undefined" && "lingerDesktop" in window;
}

/** Operating system reported by the running Linger Desktop shell, if any. */
export function desktopPlatform(): DesktopPlatform | undefined {
  if (typeof window === "undefined") return undefined;
  const platform = (window as { lingerDesktop?: { platform?: unknown } })
    .lingerDesktop?.platform;
  return platform === "darwin" || platform === "win32" || platform === "linux"
    ? platform
    : undefined;
}

/**
 * The desktop app's Save Diagnostics… (`window.lingerDesktop.diagnostics`);
 * absent in a browser, which cannot read the app's logs, and in desktop
 * builds that predate it.
 */
export interface DesktopDiagnostics {
  save(): Promise<void>;
}

export function desktopDiagnostics(): DesktopDiagnostics | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { diagnostics?: DesktopDiagnostics } }
  ).lingerDesktop?.diagnostics;
  return typeof candidate?.save === "function" ? candidate : undefined;
}

interface DesktopLocalServerProbe {
  owned?(): Promise<boolean>;
}

interface DesktopLocalAccountProbe {
  available?(): Promise<boolean>;
}

/**
 * Probes whether the running desktop shell owns the TeamHub server this window
 * is talking to (falling back to `localAccount.available()` on older desktop
 * builds). Returns `undefined` outside Electron.
 */
export function desktopLocalServerCheck():
  | (() => Promise<boolean>)
  | undefined {
  if (typeof window === "undefined") return undefined;
  const desktop = (
    window as {
      lingerDesktop?: {
        localServer?: DesktopLocalServerProbe;
        localAccount?: DesktopLocalAccountProbe;
      };
    }
  ).lingerDesktop;
  if (typeof desktop?.localServer?.owned === "function") {
    return () => desktop.localServer!.owned!();
  }
  if (typeof desktop?.localAccount?.available === "function") {
    return () => desktop.localAccount!.available!();
  }
  return undefined;
}

export type DesktopLocalWorkspaceState = "pending" | "local" | "remote";

const localWorkspaceCache = new WeakMap<object, boolean>();

function desktopHostRef(): object | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (window as { lingerDesktop?: unknown }).lingerDesktop;
  return candidate && typeof candidate === "object" ? candidate : undefined;
}

/**
 * Probes whether this window talks to the local server owned by Linger Desktop
 * (`"local"`), a remote server / browser (`"remote"`), or is still resolving
 * the preload check (`"pending"`). Cached per `window.lingerDesktop` reference.
 */
export function useDesktopLocalWorkspaceState(): DesktopLocalWorkspaceState {
  const [state, setState] = useState<DesktopLocalWorkspaceState>(() => {
    const check = desktopLocalServerCheck();
    if (!check) return "remote";
    const ref = desktopHostRef();
    const cached = ref ? localWorkspaceCache.get(ref) : undefined;
    if (cached !== undefined) return cached ? "local" : "remote";
    return "pending";
  });

  useEffect(() => {
    const check = desktopLocalServerCheck();
    const ref = desktopHostRef();
    if (!check || !ref) {
      setState("remote");
      return;
    }
    let active = true;
    void check()
      .catch(() => false)
      .then((owned) => {
        localWorkspaceCache.set(ref, Boolean(owned));
        if (active) setState(owned ? "local" : "remote");
      });
    return () => {
      active = false;
    };
  }, []);

  return state;
}

export function markDesktopShell(root: HTMLElement = document.documentElement) {
  if (isDesktopShell()) root.dataset.desktopShell = "";
}

/** Whether the Chats list beside the rail is collapsed (desktop only). */
export function useDesktopListCollapsed(tenantId: string) {
  const storageKey = `linger:desktop-list-collapsed:chats:${tenantId}`;
  const [state, setState] = useState(() => ({
    storageKey,
    collapsed: readCollapsed(storageKey),
  }));
  const collapsed =
    state.storageKey === storageKey
      ? state.collapsed
      : readCollapsed(storageKey);
  function setCollapsed(next: boolean) {
    setState({ storageKey, collapsed: next });
    try {
      if (next) localStorage.setItem(storageKey, "1");
      else localStorage.removeItem(storageKey);
    } catch {
      // Collapsing still works for this session without saved preferences.
    }
  }
  return [collapsed, setCollapsed] as const;
}

function readCollapsed(storageKey: string) {
  try {
    return localStorage.getItem(storageKey) === "1";
  } catch {
    return false;
  }
}
