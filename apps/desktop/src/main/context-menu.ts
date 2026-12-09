import path from "node:path";

import type {
  BaseWindow,
  ContextMenuParams,
  DownloadItem,
  Event,
  MenuItemConstructorOptions,
  WebContents,
} from "electron";

import type { Translate } from "../i18n/language.js";

import { sanitizeFolderSegment } from "./artifact-folders.js";
import { contextMenuMessages as m } from "./context-menu.messages.js";

const SAVE_IMAGE_LISTENER_TIMEOUT_MS = 15_000;
const MAX_IMAGE_FILENAME_LENGTH = 160;

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/svg+xml": ".svg",
  "image/tiff": ".tiff",
  "image/webp": ".webp",
  "image/x-icon": ".ico",
};

const KNOWN_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".avif",
  ".bmp",
  ".gif",
  ".heic",
  ".heif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".png",
  ".svg",
  ".tif",
  ".tiff",
  ".webp",
]);

function hasKnownImageExtension(filename: string): boolean {
  const ext = path.posix.extname(filename).toLowerCase();
  return Boolean(ext && KNOWN_IMAGE_EXTENSIONS.has(ext));
}

/** Only allows image URLs safe to download from the renderer context. */
export function isSaveableImageUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "data:") {
      return rawUrl.slice(0, 11).toLowerCase() === "data:image/";
    }
    return (
      parsed.protocol === "blob:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "https:"
    );
  } catch {
    return false;
  }
}

/** Only allows plain web links for Copy Link Address. */
export function isCopyableLinkUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const { protocol } = new URL(rawUrl);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Resolves a safe default filename for Save Image As… from Chromium's
 * suggested filename, the `<img>` alt text (which carries the attachment name
 * for `blob:` / `data:` chat images), the download MIME type, and an optional
 * low-priority fallback (such as Chromium's synthetic `<uuid>.png` or
 * `download.png` name for `blob:`/`data:` URLs).
 */
export function resolveImageSaveFilename(
  suggestedFilename: string | undefined,
  altText: string | undefined,
  mimeType?: string,
  fallbackFilename?: string,
): string {
  const fromAlt = sanitizeImageFilenameCandidate(altText);
  const fromSuggested = sanitizeImageFilenameCandidate(suggestedFilename);
  const fromFallback = sanitizeImageFilenameCandidate(fallbackFilename);
  const altHasExt = Boolean(fromAlt && hasKnownImageExtension(fromAlt));
  const suggestedHasExt = Boolean(
    fromSuggested && hasKnownImageExtension(fromSuggested),
  );

  // Prefer an explicit filename with an image extension, then altText (the
  // attachment name for `blob:`/`data:` chat images), before falling back to
  // Chromium's synthetic download filename.
  let chosen = suggestedHasExt
    ? fromSuggested!
    : altHasExt
      ? fromAlt!
      : fromAlt || fromSuggested || fromFallback || "image";

  if (!hasKnownImageExtension(chosen)) {
    const normalizedMime = (mimeType ?? "").split(";")[0]?.trim().toLowerCase();
    const ext = (normalizedMime && MIME_TO_EXT[normalizedMime]) || ".png";
    const maxStem = Math.max(1, MAX_IMAGE_FILENAME_LENGTH - ext.length);
    const stem = chosen.slice(0, maxStem).replace(/[. ]+$/, "") || "image";
    chosen = `${stem}${ext}`;
  }
  return chosen;
}

function sanitizeImageFilenameCandidate(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined;
  const leaf = path.posix.basename(raw.replaceAll("\\", "/")).trim();
  if (!leaf) return undefined;
  const ext = path.posix.extname(leaf);
  if (ext && KNOWN_IMAGE_EXTENSIONS.has(ext.toLowerCase())) {
    const rawStem = leaf.slice(0, -ext.length);
    const maxStem = Math.max(1, MAX_IMAGE_FILENAME_LENGTH - ext.length);
    const safeStem = sanitizeFolderSegment(rawStem).slice(0, maxStem);
    const cleanedStem = safeStem.replace(/[. ]+$/, "");
    return cleanedStem ? `${cleanedStem}${ext}` : undefined;
  }
  const safe = sanitizeFolderSegment(leaf);
  return safe || undefined;
}

export interface ContextMenuActions {
  readonly copyImage: () => void;
  readonly saveImage: () => void;
  readonly copyLink: (url: string) => void;
}

export type ContextMenuInput = Pick<
  ContextMenuParams,
  | "altText"
  | "editFlags"
  | "hasImageContents"
  | "isEditable"
  | "linkURL"
  | "mediaType"
  | "selectionText"
  | "srcURL"
  | "suggestedFilename"
  | "x"
  | "y"
>;

/**
 * Builds the native context menu template for the main content view.
 * Returns an empty array when nothing actionable was right-clicked so no
 * blank menu ever pops up. Frontend components that call `preventDefault()`
 * on DOM `contextmenu` bypass Electron's `context-menu` event automatically.
 */
export function buildContextMenuTemplate(
  params: ContextMenuInput,
  actions: ContextMenuActions,
  t: Translate,
): MenuItemConstructorOptions[] {
  const groups: MenuItemConstructorOptions[][] = [];

  if (params.mediaType === "image") {
    const imageItems: MenuItemConstructorOptions[] = [];
    if (params.hasImageContents !== false) {
      imageItems.push({
        label: t(m.copyImage),
        click: actions.copyImage,
      });
    }
    if (isSaveableImageUrl(params.srcURL)) {
      imageItems.push({
        label: t(m.saveImageAs),
        click: actions.saveImage,
      });
    }
    if (imageItems.length > 0) {
      groups.push(imageItems);
    }
  }

  if (isCopyableLinkUrl(params.linkURL)) {
    groups.push([
      {
        label: t(m.copyLink),
        click: () => actions.copyLink(params.linkURL),
      },
    ]);
  }

  if (params.isEditable) {
    groups.push([
      {
        label: t(m.cut),
        role: "cut",
        enabled: params.editFlags.canCut,
      },
      {
        label: t(m.copy),
        role: "copy",
        enabled: params.editFlags.canCopy,
      },
      {
        label: t(m.paste),
        role: "paste",
        enabled: params.editFlags.canPaste,
      },
      {
        label: t(m.selectAll),
        role: "selectAll",
        enabled: params.editFlags.canSelectAll,
      },
    ]);
  } else if (params.selectionText.trim().length > 0) {
    groups.push([
      {
        label: t(m.copy),
        role: "copy",
        enabled: params.editFlags.canCopy !== false,
      },
    ]);
  }

  const template: MenuItemConstructorOptions[] = [];
  for (const group of groups) {
    if (template.length > 0) template.push({ type: "separator" });
    template.push(...group);
  }
  return template;
}

export type SaveImageWebContents = Pick<
  WebContents,
  "downloadURL" | "isDestroyed" | "session"
> & {
  once?: (event: "destroyed", listener: () => void) => unknown;
  off?: (event: "destroyed", listener: () => void) => unknown;
};

/**
 * Triggers Electron's native Save As dialog for an image right-clicked in the
 * renderer (including `blob:` chat thumbnails and enlarged preview images).
 */
export function saveImageFromContextMenu(
  contents: SaveImageWebContents,
  params: Pick<ContextMenuInput, "altText" | "srcURL" | "suggestedFilename">,
  downloadsDir?: string,
  dialogTitle?: string,
): void {
  if (contents.isDestroyed() || !isSaveableImageUrl(params.srcURL)) return;
  const targetUrl = params.srcURL;
  const targetSession = contents.session;
  const isSyntheticUrl =
    targetUrl.startsWith("blob:") || targetUrl.startsWith("data:");

  let cleanup: (() => void) | undefined;
  if (
    targetSession &&
    typeof targetSession.on === "function" &&
    typeof targetSession.off === "function"
  ) {
    cleanup = (): void => {
      clearTimeout(timer);
      targetSession.off("will-download", onWillDownload);
      contents.off?.("destroyed", onDestroyed);
    };
    const onDestroyed = (): void => {
      cleanup?.();
    };
    const onWillDownload = (_event: Event, item: DownloadItem): void => {
      const urlChain =
        typeof item.getURLChain === "function" ? item.getURLChain() : [];
      if (item.getURL() !== targetUrl && !urlChain.includes(targetUrl)) return;
      cleanup?.();
      const chromiumFilename = item.getFilename();
      // For `blob:` and `data:` URLs, Chromium generates `<uuid>.png` or
      // `download.png` with an extension already attached. Prefer the page's
      // suggestedFilename / `<img alt>` attachment name and only fall back to
      // Chromium's synthetic name when neither is available.
      const filename = isSyntheticUrl
        ? resolveImageSaveFilename(
            params.suggestedFilename,
            params.altText,
            item.getMimeType(),
            chromiumFilename,
          )
        : resolveImageSaveFilename(
            chromiumFilename || params.suggestedFilename,
            params.altText,
            item.getMimeType(),
          );
      const defaultPath = downloadsDir
        ? path.join(downloadsDir, filename)
        : filename;
      item.setSaveDialogOptions({
        defaultPath,
        ...(dialogTitle ? { title: dialogTitle } : {}),
      });
    };
    const timer = setTimeout(() => cleanup?.(), SAVE_IMAGE_LISTENER_TIMEOUT_MS);
    timer.unref?.();
    targetSession.on("will-download", onWillDownload);
    contents.once?.("destroyed", onDestroyed);
  }

  try {
    contents.downloadURL(targetUrl);
  } catch {
    cleanup?.();
  }
}

/** Attaches the localized native context menu handler to a main content view. */
export function attachContentContextMenu(options: {
  readonly contents: WebContents;
  readonly getWindow: () => BaseWindow | undefined;
  readonly getT: () => Translate;
  readonly popupMenu: (
    template: MenuItemConstructorOptions[],
    window?: BaseWindow,
  ) => void;
  readonly writeClipboardText: (text: string) => void;
  readonly getDownloadsDir: () => string | undefined;
}): void {
  const {
    contents,
    getDownloadsDir,
    getT,
    getWindow,
    popupMenu,
    writeClipboardText,
  } = options;
  contents.on("context-menu", (_event, params) => {
    if (contents.isDestroyed()) return;
    const t = getT();
    const template = buildContextMenuTemplate(
      params,
      {
        copyImage: () => {
          if (!contents.isDestroyed()) {
            contents.copyImageAt(params.x, params.y);
          }
        },
        saveImage: () => {
          saveImageFromContextMenu(
            contents,
            params,
            getDownloadsDir(),
            t(m.saveImageDialogTitle),
          );
        },
        copyLink: (url) => {
          writeClipboardText(url);
        },
      },
      t,
    );
    if (template.length === 0) return;
    const window = getWindow();
    popupMenu(template, window && !window.isDestroyed() ? window : undefined);
  });
}
