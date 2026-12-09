import { useSyncExternalStore } from "react";

import type { DesktopPlatform } from "@/app/desktop-shell";
import type { TeamHubArtifactTreePreviewItem } from "@/features/teamhub/teamhub-types";

export type DesktopArtifactFolderErrorCode =
  | "INVALID_REQUEST"
  | "NOT_AVAILABLE"
  | "NOT_FOUND"
  | "DOWNLOAD_FAILED"
  | "INVALID_ARCHIVE"
  | "CANCELLED"
  | "OPEN_FAILED";

export type DesktopArtifactFolderActionResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly redownloaded?: boolean;
    }
  | {
      readonly ok: false;
      readonly code: DesktopArtifactFolderErrorCode;
      readonly message?: string;
    };

export interface DesktopArtifactFoldersApi {
  openFolder(request: {
    readonly publicationGroupId: string;
    readonly rootPath: string;
    readonly roomId?: string;
  }): Promise<DesktopArtifactFolderActionResult>;
  downloadZip?(request: {
    readonly publicationGroupId: string;
    readonly rootPath: string;
    readonly roomId?: string;
  }): Promise<DesktopArtifactFolderActionResult>;
  revealZip?(request: {
    readonly publicationGroupId: string;
    readonly rootPath: string;
    readonly roomId?: string;
  }): Promise<DesktopArtifactFolderActionResult>;
}

interface WindowWithDesktopArtifactFolders {
  lingerDesktop?: {
    artifactFolders?: DesktopArtifactFoldersApi;
  };
}

/**
 * Returns the desktop shell's scoped folder opener when running inside a
 * desktop build that exposes `window.lingerDesktop.artifactFolders`.
 */
export function desktopArtifactFolders():
  | DesktopArtifactFoldersApi
  | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as WindowWithDesktopArtifactFolders).lingerDesktop
        ?.artifactFolders;
}

// Session registry so collapsing and re-expanding a FolderFanCard preserves
// its "Show ZIP in Finder" state after a desktop ZIP download completes.
const downloadedArtifactZipGroupIds = new Set<string>();
const zipStoreListeners = new Set<() => void>();

function emitZipStoreChange() {
  for (const listener of zipStoreListeners) listener();
}

function subscribeZipStore(listener: () => void) {
  zipStoreListeners.add(listener);
  return () => {
    zipStoreListeners.delete(listener);
  };
}

export function markArtifactZipDownloaded(publicationGroupId: string): void {
  if (downloadedArtifactZipGroupIds.has(publicationGroupId)) return;
  downloadedArtifactZipGroupIds.add(publicationGroupId);
  emitZipStoreChange();
}

export function resetDesktopArtifactZipStoreForTests(): void {
  downloadedArtifactZipGroupIds.clear();
  emitZipStoreChange();
}

export function useDesktopArtifactZipDownloaded(
  publicationGroupId: string,
): boolean {
  return useSyncExternalStore(
    subscribeZipStore,
    () => downloadedArtifactZipGroupIds.has(publicationGroupId),
    () => false,
  );
}

/** Extracts a short uppercase badge label (e.g. MD, PDF, JSON, PNG) from a file. */
export function folderFileExtTag(filename: string, mediaType?: string): string {
  const base = filename.split("/").pop() ?? filename;
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) {
    const ext = base.slice(dot + 1).toUpperCase();
    if (ext === "MARKDOWN") return "MD";
    if (ext === "JPEG") return "JPG";
    if (ext === "YAML") return "YML";
    if (ext === "HTML") return "HTML";
    if (ext.length <= 5) return ext;
  }
  const normalizedMime = (mediaType ?? "").split(";")[0]?.trim().toLowerCase();
  if (normalizedMime === "text/markdown") return "MD";
  if (normalizedMime === "text/plain") return "TXT";
  if (normalizedMime === "text/html") return "HTML";
  if (normalizedMime === "application/pdf") return "PDF";
  if (normalizedMime === "application/json") return "JSON";
  if (normalizedMime?.startsWith("image/")) return "IMG";
  return "FILE";
}

/** Returns the display title without its trailing extension for compact fan tabs. */
export function folderFileStem(filename: string): string {
  const base = filename.split("/").pop() ?? filename;
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1 && base.length - dot <= 10) {
    return base.slice(0, dot);
  }
  return base;
}

export type FolderBadgeTone =
  | "neutral"
  | "web"
  | "code"
  | "sheet"
  | "pdf"
  | "media";

const WEB_TAGS = new Set(["HTML", "HTM", "CSS", "SVG"]);
const CODE_TAGS = new Set([
  "TS",
  "TSX",
  "JS",
  "JSX",
  "MJS",
  "GO",
  "PY",
  "RS",
  "SH",
  "JSON",
  "YML",
  "TOML",
  "SQL",
  "XML",
]);
const SHEET_TAGS = new Set(["CSV", "TSV", "XLS", "XLSX"]);
const MEDIA_TAGS = new Set([
  "PNG",
  "JPG",
  "GIF",
  "WEBP",
  "AVIF",
  "IMG",
  "MP4",
  "MOV",
  "MP3",
  "WAV",
]);

/**
 * Keeps homogeneous folders (such as all Markdown files) strictly neutral ink
 * gray; applies restrained semantic tints only when multiple file types coexist.
 */
export function folderBadgeTone(
  tag: string,
  hasMixedTypes: boolean,
): FolderBadgeTone {
  if (!hasMixedTypes) return "neutral";
  if (tag === "PDF") return "pdf";
  if (WEB_TAGS.has(tag)) return "web";
  if (SHEET_TAGS.has(tag)) return "sheet";
  if (MEDIA_TAGS.has(tag)) return "media";
  if (CODE_TAGS.has(tag)) return "code";
  return "neutral";
}

export function folderHasMixedTypes(
  items: readonly Pick<TeamHubArtifactTreePreviewItem, "name" | "media_type">[],
): boolean {
  if (items.length < 2) return false;
  let first: string | undefined;
  for (const item of items) {
    const tag = folderFileExtTag(item.name, item.media_type);
    if (first === undefined) {
      first = tag;
    } else if (tag !== first) {
      return true;
    }
  }
  return false;
}

export function folderOpenActionKind(
  platform: DesktopPlatform | undefined,
  hasDesktopOpener: boolean,
): "finder" | "explorer" | "folder" | "browse" {
  if (!hasDesktopOpener) return "browse";
  if (platform === "darwin") return "finder";
  if (platform === "win32") return "explorer";
  return "folder";
}

export function safeZipDownloadName(rootPath: string): string {
  const leaf =
    rootPath.replaceAll("\\", "/").split("/").filter(Boolean).pop() ?? "folder";
  const cleaned = [...leaf]
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join("")
    .replaceAll(/[<>:"/\\|?*]/g, "_")
    .replace(/^[ .]+|[ .]+$/g, "");
  return `${cleaned || "folder"}.zip`;
}
