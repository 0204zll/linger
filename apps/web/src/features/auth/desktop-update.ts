import type { IconSvgElement } from "@hugeicons/react";
import {
  createContext,
  createElement,
  useContext,
  type ComponentType,
} from "react";

// The desktop app's updater (`window.lingerDesktop.update`), shared across the
// account menu, the floating update capsule, and the release notes dialog.
export type DesktopUpdateChannel = "stable" | "beta" | "canary";
export type DesktopUpdateScope = "web" | "backend" | "shell";
export type DesktopUpdateActionKind =
  | "reload-page"
  | "restart-services"
  | "restart-app"
  | "download-shell";

export type DesktopChangelogIcon =
  | "sparkles"
  | "zap"
  | "message"
  | "cpu"
  | "shield"
  | "wrench"
  | "layout"
  | "plug";

export interface DesktopChangelogHighlight {
  readonly icon: DesktopChangelogIcon;
  readonly title: string;
  readonly summary: string;
  readonly image?: string;
}

export interface DesktopChangelogLocaleBlock {
  readonly headline: string;
  readonly highlights: readonly DesktopChangelogHighlight[];
  readonly fixes: readonly string[];
}

export interface DesktopChangelogEntry {
  readonly version: string;
  readonly publishedAt: string;
  readonly zh: DesktopChangelogLocaleBlock;
  readonly en: DesktopChangelogLocaleBlock;
}

export interface DesktopChangelogFeed {
  readonly schema: 1;
  readonly generatedAt: string;
  readonly releases: readonly DesktopChangelogEntry[];
}

export interface DesktopRollbackNotice {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly reason: string;
}

export interface DesktopVersionInfo {
  readonly shellVersion: string;
  readonly appVersion: string;
  readonly channel: DesktopUpdateChannel;
  readonly lastSeenChangelogVersion?: string;
  readonly rollbackNotice?: DesktopRollbackNotice;
}

export interface DesktopUpdateProgress {
  readonly bytesDownloaded: number;
  readonly bytesTotal: number;
  readonly changedModules: readonly string[];
}

export type DesktopUpdateState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  | {
      readonly kind:
        | "downloading"
        | "ready"
        | "waiting"
        | "installing"
        | "available";
      readonly version: string;
      readonly scope?: DesktopUpdateScope;
      readonly action?: DesktopUpdateActionKind;
      readonly progress?: DesktopUpdateProgress;
    }
  | { readonly kind: "failed"; readonly error: string };

export interface DesktopUpdateBridge {
  getState(): Promise<DesktopUpdateState>;
  getInfo?(): Promise<Partial<DesktopVersionInfo>>;
  onState(callback: (state: DesktopUpdateState) => void): () => void;
  install(): Promise<void>;
  check(): Promise<void>;
  reloadPage?(): Promise<void>;
  dismissRollbackNotice?(): Promise<void>;
  getChangelog?(): Promise<DesktopChangelogFeed | null>;
  markChangelogSeen?(version: string): Promise<Partial<DesktopVersionInfo>>;
}

export interface DesktopShellApi {
  readonly version?: string;
  readonly update?: DesktopUpdateBridge;
}

export interface DesktopUpdate {
  readonly version: string;
  readonly info?: Partial<DesktopVersionInfo>;
  readonly state?: DesktopUpdateState;
  readonly bridge?: DesktopUpdateBridge;
  readonly changelogOpen?: boolean;
  readonly initialChangelogVersion?: string;
  readonly canOpenChangelog?: boolean;
  readonly isPostUpdateUnseen?: boolean;
  readonly capsuleVisible?: boolean;
  readonly Capsule?: ComponentType;
  readonly Dialog?: ComponentType;
  readonly icons?: {
    readonly download: IconSvgElement;
    readonly refresh: IconSvgElement;
    readonly releaseNotes: IconSvgElement;
  };
  install(): void;
  check(): void;
  openChangelog?(version?: string): void;
  closeChangelog?(): void;
  dismissCapsule?(): void;
  markChangelogSeen?(version: string): void;
  dismissRollbackNotice?(): void;
}

export function desktopShellApi(): DesktopShellApi | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: DesktopShellApi }).lingerDesktop;
}

export const DesktopUpdateContext = createContext<
  DesktopUpdate | null | undefined
>(undefined);

/** Renders the lazy porcelain update capsule only while an update notice is active. */
export function DesktopUpdateCapsuleHost() {
  const desktop = useContext(DesktopUpdateContext);
  const Capsule = desktop?.capsuleVisible ? desktop.Capsule : undefined;
  return Capsule ? createElement(Capsule) : null;
}

/** The desktop app's version and update from `DesktopUpdateProvider`, or undefined in a browser. */
export function useDesktopUpdate(): DesktopUpdate | undefined {
  return useContext(DesktopUpdateContext) ?? undefined;
}
