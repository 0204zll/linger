import { isBlockedExecutableFile } from "@linger/service-kit/executable-artifact";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { desktopPlatform, type DesktopPlatform } from "@/app/desktop-shell";
import { useT } from "@/i18n/use-translation";

import { filePreviewMessages as m } from "./file-preview.messages";
import {
  IDLE_FILE_DOWNLOAD_STATE,
  type FileDownloadState,
} from "./use-file-download";

export type DesktopArtifactFileErrorCode =
  | "INVALID_REQUEST"
  | "NOT_AVAILABLE"
  | "NOT_FOUND"
  | "DOWNLOAD_FAILED"
  | "FILE_TOO_LARGE"
  | "EXECUTABLE_BLOCKED"
  | "CANCELLED"
  | "OPEN_FAILED";

export type DesktopArtifactFileActionResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly cached?: boolean;
      readonly redownloaded?: boolean;
      readonly sizeBytes?: number;
    }
  | {
      readonly ok: false;
      readonly code: DesktopArtifactFileErrorCode;
      readonly message?: string;
      readonly path?: string;
    };

export interface DesktopArtifactFileRequest {
  readonly documentId: string;
  readonly versionId?: string;
  readonly filename: string;
  readonly mediaType?: string;
}

export interface DesktopDownloadArtifactFileRequest extends DesktopArtifactFileRequest {
  readonly saveCopy?: boolean;
}

export interface DesktopArtifactFilesApi {
  openWithDefaultApp(
    request: DesktopArtifactFileRequest,
  ): Promise<DesktopArtifactFileActionResult>;
  downloadFile(
    request: DesktopDownloadArtifactFileRequest,
  ): Promise<DesktopArtifactFileActionResult>;
  revealInFolder(
    request: DesktopArtifactFileRequest,
  ): Promise<DesktopArtifactFileActionResult>;
}

interface WindowWithDesktopArtifactFiles {
  lingerDesktop?: {
    artifactFiles?: DesktopArtifactFilesApi;
  };
}

/**
 * Returns the desktop shell's scoped file opener/downloader when running
 * inside Linger Desktop. Always returns `undefined` on Web so browsers keep
 * pure download UX with zero desktop UI residuals.
 */
export function desktopArtifactFiles(): DesktopArtifactFilesApi | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as WindowWithDesktopArtifactFiles).lingerDesktop?.artifactFiles;
}

/**
 * Reports whether an artifact should hide "Open with default app" for safety
 * (delegates to the canonical `@linger/service-kit/executable-artifact` guard
 * shared with the Desktop main process).
 */
export function isBlockedExecutableArtifact(
  filename: string,
  mediaType?: string,
  platform: DesktopPlatform | undefined = desktopPlatform(),
): boolean {
  return isBlockedExecutableFile(filename, mediaType, platform);
}

export type ArtifactRevealKind = "finder" | "explorer" | "folder";

export function artifactRevealActionKind(
  platform: DesktopPlatform | undefined = desktopPlatform(),
): ArtifactRevealKind {
  if (platform === "darwin") return "finder";
  if (platform === "win32") return "explorer";
  return "folder";
}

// Shared downloaded-state registry so downloading a file from the chat card
// immediately switches the preview header & fallback page to "Show in Finder"
// (and vice versa) within the same session.
const downloadedArtifactKeys = new Set<string>();
const storeListeners = new Set<() => void>();

function emitStoreChange() {
  for (const listener of storeListeners) listener();
}

function subscribeStore(listener: () => void) {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

export function artifactFileStateKey(
  documentId: string,
  versionId?: string,
): string {
  return versionId ? `v:${versionId}` : `d:${documentId}`;
}

export function markArtifactFileDownloaded(
  documentId: string,
  versionId?: string,
): void {
  const key = artifactFileStateKey(documentId, versionId);
  if (downloadedArtifactKeys.has(key)) return;
  downloadedArtifactKeys.add(key);
  emitStoreChange();
}

export function resetDesktopArtifactFileStoreForTests(): void {
  downloadedArtifactKeys.clear();
  emitStoreChange();
}

export function useDesktopArtifactFileDownloaded(
  documentId?: string,
  versionId?: string,
): boolean {
  const key = documentId ? artifactFileStateKey(documentId, versionId) : "";
  return useSyncExternalStore(
    subscribeStore,
    () => (key ? downloadedArtifactKeys.has(key) : false),
    () => false,
  );
}

const TOAST_DURATION_MS = 2800;
const COMPLETION_BAR_DURATION_MS = 900;

interface KeyedState<T> {
  readonly key: string;
  readonly value: T;
}

export interface DesktopArtifactFileError {
  readonly canRevealFallback: boolean;
  readonly message: string;
}

export interface DesktopArtifactFileActions {
  readonly actionError: DesktopArtifactFileError | null;
  readonly blockedExecutable: boolean;
  readonly dismissError: () => void;
  readonly downloadCopy: () => void;
  readonly downloadFile: () => void;
  readonly downloadState: FileDownloadState;
  readonly downloaded: boolean;
  readonly feedbackToast: string | null;
  readonly openWithDefaultApp: () => void;
  readonly openingDefault: boolean;
  readonly revealInFolder: () => void;
  readonly revealKind: ArtifactRevealKind;
  readonly revealLabel: string;
  readonly revealing: boolean;
}

/**
 * Drives the desktop-only two-slot file action state machine across single
 * file cards, preview headers, and non-previewable fallback pages. Returns
 * `undefined` on Web so browsers render zero desktop UI.
 */
export function useDesktopArtifactFileActions({
  disabled = false,
  documentId,
  filename,
  mediaType,
  versionId,
}: {
  disabled?: boolean;
  documentId?: string;
  filename: string;
  mediaType?: string;
  versionId?: string;
}): DesktopArtifactFileActions | undefined {
  const t = useT();
  const api = desktopArtifactFiles();
  const platform = desktopPlatform();
  const revealKind = artifactRevealActionKind(platform);
  const downloaded = useDesktopArtifactFileDownloaded(documentId, versionId);
  const targetKey = documentId
    ? artifactFileStateKey(documentId, versionId)
    : "";

  // Scope local UI state by targetKey so switching documentId or versionId
  // never flashes stale download/error/loading state from the previous file.
  const [openingState, setOpeningState] = useState<KeyedState<boolean>>({
    key: targetKey,
    value: false,
  });
  const [revealingState, setRevealingState] = useState<KeyedState<boolean>>({
    key: targetKey,
    value: false,
  });
  const [downloadEntry, setDownloadEntry] = useState<
    KeyedState<FileDownloadState>
  >({
    key: targetKey,
    value: IDLE_FILE_DOWNLOAD_STATE,
  });
  const [toastEntry, setToastEntry] = useState<KeyedState<string | null>>({
    key: targetKey,
    value: null,
  });
  const [errorEntry, setErrorEntry] = useState<
    KeyedState<DesktopArtifactFileError | null>
  >({
    key: targetKey,
    value: null,
  });

  const openingDefault =
    openingState.key === targetKey ? openingState.value : false;
  const revealing =
    revealingState.key === targetKey ? revealingState.value : false;
  const downloadState =
    downloadEntry.key === targetKey
      ? downloadEntry.value
      : IDLE_FILE_DOWNLOAD_STATE;
  const feedbackToast = toastEntry.key === targetKey ? toastEntry.value : null;
  const actionError = errorEntry.key === targetKey ? errorEntry.value : null;

  const toastTimerRef = useRef<number | null>(null);
  const completionTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const activeKeyRef = useRef(targetKey);
  const openSeqRef = useRef(0);
  const downloadSeqRef = useRef(0);
  const revealSeqRef = useRef(0);

  useLayoutEffect(() => {
    activeKeyRef.current = targetKey;
  }, [targetKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      if (completionTimerRef.current !== null) {
        window.clearTimeout(completionTimerRef.current);
        completionTimerRef.current = null;
      }
    };
  }, []);

  // Invalidate in-flight IPC tokens, clear timers, and reset keyed states when
  // switching targets so navigating A -> B -> A never resurrects a stuck
  // spinner or a dismissed toast from the earlier visit.
  useEffect(() => {
    return () => {
      openSeqRef.current += 1;
      downloadSeqRef.current += 1;
      revealSeqRef.current += 1;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      if (completionTimerRef.current !== null) {
        window.clearTimeout(completionTimerRef.current);
        completionTimerRef.current = null;
      }
      setOpeningState({ key: "", value: false });
      setRevealingState({ key: "", value: false });
      setDownloadEntry({ key: "", value: IDLE_FILE_DOWNLOAD_STATE });
      setToastEntry({ key: "", value: null });
      setErrorEntry({ key: "", value: null });
    };
  }, [targetKey]);

  const showToast = useCallback((key: string, text: string) => {
    if (!mountedRef.current || activeKeyRef.current !== key) return;
    setToastEntry({ key, value: text });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      if (mountedRef.current && activeKeyRef.current === key) {
        setToastEntry({ key, value: null });
      }
    }, TOAST_DURATION_MS);
  }, []);

  const revealLabel =
    revealKind === "finder"
      ? t(m.showInFinder)
      : revealKind === "explorer"
        ? t(m.showInExplorer)
        : t(m.showInFolder);

  const shownToastText = useCallback(
    (redownloaded: boolean) => {
      if (redownloaded) {
        return revealKind === "finder"
          ? t(m.redownloadedAndShownInFinder)
          : revealKind === "explorer"
            ? t(m.redownloadedAndShownInExplorer)
            : t(m.redownloadedAndShownInFolder);
      }
      return revealKind === "finder"
        ? t(m.shownInFinder, { name: filename })
        : revealKind === "explorer"
          ? t(m.shownInExplorer, { name: filename })
          : t(m.shownInFolder, { name: filename });
    },
    [filename, revealKind, t],
  );

  const blockedExecutable = isBlockedExecutableArtifact(
    filename,
    mediaType,
    platform,
  );

  const openWithDefaultApp = useCallback(() => {
    if (
      !api ||
      !documentId ||
      disabled ||
      openingDefault ||
      blockedExecutable
    ) {
      return;
    }
    const requestKey = targetKey;
    const seq = ++openSeqRef.current;
    setErrorEntry({ key: requestKey, value: null });
    setOpeningState({ key: requestKey, value: true });
    void api
      .openWithDefaultApp({
        documentId,
        filename,
        ...(mediaType ? { mediaType } : {}),
        ...(versionId ? { versionId } : {}),
      })
      .then((result) => {
        if (
          !mountedRef.current ||
          activeKeyRef.current !== requestKey ||
          openSeqRef.current !== seq
        ) {
          return;
        }
        if (result.ok) {
          showToast(requestKey, t(m.openedWithDefaultApp, { name: filename }));
          return;
        }
        if (result.code === "CANCELLED") return;
        if (result.code === "EXECUTABLE_BLOCKED") {
          setErrorEntry({
            key: requestKey,
            value: {
              canRevealFallback: true,
              message: t(m.executableOpenBlocked),
            },
          });
          return;
        }
        if (result.code === "OPEN_FAILED") {
          setErrorEntry({
            key: requestKey,
            value: {
              canRevealFallback: true,
              message: t(m.openWithDefaultAppFailed),
            },
          });
          return;
        }
        setErrorEntry({
          key: requestKey,
          value: {
            canRevealFallback: false,
            message: t(m.downloadFailed),
          },
        });
      })
      .catch(() => {
        if (
          !mountedRef.current ||
          activeKeyRef.current !== requestKey ||
          openSeqRef.current !== seq
        ) {
          return;
        }
        setErrorEntry({
          key: requestKey,
          value: {
            canRevealFallback: true,
            message: t(m.openWithDefaultAppFailed),
          },
        });
      })
      .finally(() => {
        if (
          mountedRef.current &&
          activeKeyRef.current === requestKey &&
          openSeqRef.current === seq
        ) {
          setOpeningState({ key: requestKey, value: false });
        }
      });
  }, [
    api,
    blockedExecutable,
    disabled,
    documentId,
    filename,
    mediaType,
    openingDefault,
    showToast,
    t,
    targetKey,
    versionId,
  ]);

  const runDesktopDownload = useCallback(
    (saveCopy: boolean) => {
      if (
        !api ||
        !documentId ||
        disabled ||
        downloadState.status === "downloading"
      ) {
        return;
      }
      const requestKey = targetKey;
      const seq = ++downloadSeqRef.current;
      setErrorEntry({ key: requestKey, value: null });
      if (completionTimerRef.current !== null) {
        window.clearTimeout(completionTimerRef.current);
        completionTimerRef.current = null;
      }
      setDownloadEntry({
        key: requestKey,
        value: {
          justCompleted: false,
          loadedBytes: 0,
          status: "downloading",
        },
      });
      void api
        .downloadFile({
          documentId,
          filename,
          ...(mediaType ? { mediaType } : {}),
          ...(versionId ? { versionId } : {}),
          ...(saveCopy ? { saveCopy: true } : {}),
        })
        .then((result) => {
          if (result.ok) {
            // Persist downloaded state for the exact file that completed even
            // if the user navigated to another file while it downloaded.
            markArtifactFileDownloaded(documentId, versionId);
          }
          if (
            !mountedRef.current ||
            activeKeyRef.current !== requestKey ||
            downloadSeqRef.current !== seq
          ) {
            return;
          }
          if (result.ok) {
            setDownloadEntry({
              key: requestKey,
              value: {
                justCompleted: true,
                loadedBytes: result.sizeBytes ?? 0,
                percent: 100,
                status: "done",
                totalBytes: result.sizeBytes,
              },
            });
            if (saveCopy) {
              showToast(
                requestKey,
                t(m.downloadedCopyToast, { name: filename }),
              );
            }
            completionTimerRef.current = window.setTimeout(() => {
              completionTimerRef.current = null;
              if (!mountedRef.current || activeKeyRef.current !== requestKey) {
                return;
              }
              setDownloadEntry((current) =>
                current.key === requestKey && current.value.status === "done"
                  ? {
                      key: requestKey,
                      value: { ...current.value, justCompleted: false },
                    }
                  : current,
              );
            }, COMPLETION_BAR_DURATION_MS);
            return;
          }
          if (result.code === "CANCELLED") {
            setDownloadEntry({
              key: requestKey,
              value: IDLE_FILE_DOWNLOAD_STATE,
            });
            return;
          }
          setDownloadEntry({
            key: requestKey,
            value: {
              errorMessage: result.message ?? t(m.downloadFailed),
              justCompleted: false,
              loadedBytes: 0,
              status: "error",
            },
          });
        })
        .catch(() => {
          if (
            !mountedRef.current ||
            activeKeyRef.current !== requestKey ||
            downloadSeqRef.current !== seq
          ) {
            return;
          }
          setDownloadEntry({
            key: requestKey,
            value: {
              errorMessage: t(m.downloadFailed),
              justCompleted: false,
              loadedBytes: 0,
              status: "error",
            },
          });
        });
    },
    [
      api,
      disabled,
      documentId,
      downloadState.status,
      filename,
      mediaType,
      showToast,
      t,
      targetKey,
      versionId,
    ],
  );

  const downloadFile = useCallback(
    () => runDesktopDownload(false),
    [runDesktopDownload],
  );
  const downloadCopy = useCallback(
    () => runDesktopDownload(true),
    [runDesktopDownload],
  );

  const revealInFolder = useCallback(() => {
    if (!api || !documentId || disabled || revealing) return;
    const requestKey = targetKey;
    const seq = ++revealSeqRef.current;
    setErrorEntry({ key: requestKey, value: null });
    setRevealingState({ key: requestKey, value: true });
    void api
      .revealInFolder({
        documentId,
        filename,
        ...(mediaType ? { mediaType } : {}),
        ...(versionId ? { versionId } : {}),
      })
      .then((result) => {
        if (result.ok) {
          markArtifactFileDownloaded(documentId, versionId);
        }
        if (
          !mountedRef.current ||
          activeKeyRef.current !== requestKey ||
          revealSeqRef.current !== seq
        ) {
          return;
        }
        if (result.ok) {
          // Clear any prior failed download state so cards/previews transition
          // cleanly out of error styling into the verified downloaded state.
          setDownloadEntry({
            key: requestKey,
            value: IDLE_FILE_DOWNLOAD_STATE,
          });
          showToast(requestKey, shownToastText(Boolean(result.redownloaded)));
          return;
        }
        if (result.code === "CANCELLED") return;
        setErrorEntry({
          key: requestKey,
          value: {
            canRevealFallback: false,
            message: t(m.revealInFolderFailed),
          },
        });
      })
      .catch(() => {
        if (
          !mountedRef.current ||
          activeKeyRef.current !== requestKey ||
          revealSeqRef.current !== seq
        ) {
          return;
        }
        setErrorEntry({
          key: requestKey,
          value: {
            canRevealFallback: false,
            message: t(m.revealInFolderFailed),
          },
        });
      })
      .finally(() => {
        if (
          mountedRef.current &&
          activeKeyRef.current === requestKey &&
          revealSeqRef.current === seq
        ) {
          setRevealingState({ key: requestKey, value: false });
        }
      });
  }, [
    api,
    disabled,
    documentId,
    filename,
    mediaType,
    revealing,
    showToast,
    shownToastText,
    t,
    targetKey,
    versionId,
  ]);

  const dismissError = useCallback(
    () => setErrorEntry({ key: targetKey, value: null }),
    [targetKey],
  );

  if (!api || !documentId || disabled) {
    return undefined;
  }

  const effectiveDownloadState: FileDownloadState =
    downloadState.status === "idle" && downloaded
      ? { justCompleted: false, loadedBytes: 0, status: "done" }
      : downloadState;

  return {
    actionError,
    blockedExecutable,
    dismissError,
    downloadCopy,
    downloadFile,
    downloadState: effectiveDownloadState,
    downloaded,
    feedbackToast,
    openWithDefaultApp,
    openingDefault,
    revealInFolder,
    revealKind,
    revealLabel,
    revealing,
  };
}
