/* oxlint-disable react-doctor/no-create-object-url-without-revoke -- Preview URLs are revoked on normal cleanup and late-response races; download URLs are revoked immediately after the browser receives the click. */
import {
  ArrowExpand01Icon,
  ArrowShrink02Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Download04Icon,
  File01Icon,
  FileNotFoundIcon,
  Folder01Icon,
  LinkSquare02Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { Spinner } from "@/components/ui/spinner";
import { Icon } from "@/components/ui/icon";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui/button";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { formatBytes } from "@/lib/format-bytes";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";
import {
  DocumentActionsMenu,
  type RoomDocumentMenuActions,
} from "../documents/room-document-actions-menu";

import { ArtifactReadingViewport } from "./artifact-reading-viewport";
import { ArtifactContentRendererLoader } from "./artifact-content-renderer-loader";
import {
  downloadArtifactPreview,
  loadArtifactPreview,
  type LoadedArtifactPreview,
} from "./artifact-preview-loader";
import {
  useDesktopArtifactFileActions,
  type DesktopArtifactFileActions,
} from "./desktop-artifact-files";
import {
  FileDownloadActionButton,
  FileDownloadProgressBar,
  formatFileDownloadProgressText,
} from "./file-download-control";
import { PreviewSessionExpiryNotice } from "./preview-session-expiry-notice";
import { resolveArtifactPreviewMediaType } from "./artifact-renderer-policy";
import { filePreviewMessages as m } from "./file-preview.messages";
import { useFileDownload, type FileDownloadState } from "./use-file-download";

export type DocumentPreviewTarget = Pick<
  TeamHubDocument,
  "current_version" | "id" | "title"
>;

export function ArtifactPreviewSurface({
  documentActions,
  fullScreen,
  knownVersion,
  node,
  onClose,
  openDocumentHref,
  onToggleFullScreen,
  variant = "default",
  versionId: requestedVersionId,
}: {
  documentActions?: RoomDocumentMenuActions;
  fullScreen?: boolean;
  knownVersion?: TeamHubDocumentVersion;
  node: DocumentPreviewTarget;
  onClose?: () => void;
  openDocumentHref?: string;
  onToggleFullScreen?: () => void;
  variant?: "default" | "sidebar";
  versionId?: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [preview, setPreview] = useState<LoadedArtifactPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const activeTransferRef = useRef<AbortController | null>(null);
  const documentId = node.id;
  const versionId = requestedVersionId ?? node.current_version?.id;
  const displayName = preview?.version.filename ?? node.title;

  useEffect(() => {
    let active = true;
    let disposePreview: () => void = () => undefined;
    const controller = new AbortController();
    activeTransferRef.current = controller;

    setError(null);
    setPreview(null);

    if (!versionId) {
      setError(translate(m.noPublishedVersion));
      activeTransferRef.current = null;
      return () => controller.abort();
    }

    void loadArtifactPreview({
      client,
      documentId,
      knownVersion,
      signal: controller.signal,
      versionId,
    })
      .then((loadedPreview) => {
        if (!active) {
          loadedPreview.dispose();
          return;
        }
        disposePreview = loadedPreview.dispose;
        setPreview(loadedPreview);
      })
      .catch((loadError: unknown) => {
        if (active && !controller.signal.aborted) {
          setError(
            loadError instanceof Error
              ? loadError.message
              : translate(m.previewLoadFailed),
          );
        }
      })
      .finally(() => {
        if (activeTransferRef.current === controller) {
          activeTransferRef.current = null;
        }
      });

    return () => {
      active = false;
      controller.abort();
      activeTransferRef.current?.abort();
      activeTransferRef.current = null;
      disposePreview();
    };
  }, [client, documentId, knownVersion, loadAttempt, versionId]);

  const isHistoricalVersion = Boolean(
    requestedVersionId && requestedVersionId !== node.current_version?.id,
  );
  const resolvedFilename = preview?.version.filename ?? displayName;
  const desktopActions = useDesktopArtifactFileActions({
    disabled: !preview,
    documentId,
    filename: resolvedFilename,
    mediaType: preview?.version.media_type,
    ...(isHistoricalVersion ? { versionId } : {}),
  });
  const download = useFileDownload({
    download:
      preview && !desktopActions
        ? async ({ onProgress, signal }) =>
            isHistoricalVersion
              ? downloadArtifactPreview({
                  client,
                  onProgress,
                  preview,
                  signal,
                })
              : (
                  await client.downloadLatestDocument(documentId, {
                    onProgress,
                    signal,
                  })
                ).blob
        : undefined,
    filename: resolvedFilename,
    resetKey: `${documentId}:${versionId ?? ""}`,
    sizeBytes: isHistoricalVersion ? preview?.version.size_bytes : undefined,
  });

  const effectiveDownloadState = desktopActions
    ? desktopActions.downloadState
    : download.state;
  const effectiveOnDownload = desktopActions
    ? desktopActions.downloadFile
    : download.start;
  const effectiveOnCancel = desktopActions ? undefined : download.cancel;

  const downloadError =
    effectiveDownloadState.status === "error"
      ? (effectiveDownloadState.errorMessage ?? t(m.downloadFailed))
      : null;

  function close() {
    activeTransferRef.current?.abort();
    effectiveOnCancel?.();
    onClose?.();
  }

  return (
    <section className="group/artifact relative flex h-full w-full flex-col overflow-hidden bg-app-surface">
      {variant === "sidebar" ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 z-10">
          <FileDownloadProgressBar
            filename={displayName}
            state={effectiveDownloadState}
          />
        </div>
      ) : (
        <ArtifactPreviewHeader
          desktopActions={desktopActions}
          documentActions={documentActions}
          displayName={displayName}
          downloadState={effectiveDownloadState}
          fullScreen={fullScreen}
          onCancelDownload={effectiveOnCancel}
          onClose={onClose ? close : undefined}
          onDownload={effectiveOnDownload}
          openDocumentHref={openDocumentHref}
          onToggleFullScreen={onToggleFullScreen}
          preview={preview}
        />
      )}

      {!error &&
      preview &&
      (downloadError || desktopActions?.actionError) &&
      preview.decision.kind !== "download" ? (
        <div
          className="flex items-center justify-between gap-2 border-b border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-1.5 text-xs text-destructive sm:px-4"
          role="alert"
        >
          <span className="truncate">
            {desktopActions?.actionError?.message ?? downloadError}
          </span>
          {desktopActions?.actionError?.canRevealFallback ? (
            <Button
              onClick={() => {
                desktopActions.dismissError();
                desktopActions.revealInFolder();
              }}
              size="compact"
              tone="ghost"
            >
              <Icon icon={Folder01Icon} size={14} />
              {desktopActions.revealLabel}
            </Button>
          ) : effectiveOnDownload ? (
            <Button onClick={effectiveOnDownload} size="compact" tone="ghost">
              <Icon icon={RefreshIcon} size={14} />
              {t(m.retryDownload)}
            </Button>
          ) : null}
        </div>
      ) : null}

      {!error && preview ? (
        <PreviewSessionExpiryNotice
          expiresAt={preview.expiresAt}
          onRefresh={() => setLoadAttempt((attempt) => attempt + 1)}
        />
      ) : null}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {variant === "sidebar" ? (
          <ArtifactPreviewSidebarActions
            desktopActions={desktopActions}
            displayName={displayName}
            downloadState={effectiveDownloadState}
            onCancelDownload={effectiveOnCancel}
            onDownload={effectiveOnDownload}
            openDocumentHref={openDocumentHref}
            preview={preview}
          />
        ) : null}
        <ArtifactReadingViewport
          position={
            preview && ["text", "markdown"].includes(preview.decision.kind)
              ? preview.readingPosition
              : undefined
          }
        >
          {error ? (
            <PreviewFallback
              description={error}
              desktopActions={preview ? desktopActions : undefined}
              downloadError={downloadError}
              downloadState={effectiveDownloadState}
              filename={displayName}
              onCancelDownload={effectiveOnCancel}
              onDownload={preview ? effectiveOnDownload : undefined}
              onRetry={
                versionId
                  ? () => setLoadAttempt((attempt) => attempt + 1)
                  : undefined
              }
            />
          ) : !preview ? (
            <div
              className="flex h-full items-center justify-center gap-2 text-sm text-app-muted"
              role="status"
            >
              <Spinner size={16} />
              {t(m.loadingPreview)}
            </div>
          ) : preview.decision.kind === "download" ? (
            <PreviewFallback
              description={
                desktopActions && !desktopActions.blockedExecutable
                  ? t(m.desktopPreviewFallbackDescription)
                  : (preview.decision.reason ?? t(m.previewUnavailable))
              }
              desktopActions={desktopActions}
              downloadError={downloadError}
              downloadState={effectiveDownloadState}
              filename={preview.version.filename}
              onCancelDownload={effectiveOnCancel}
              onDownload={effectiveOnDownload}
            />
          ) : (
            <ArtifactContentRendererLoader
              blob={preview.blob}
              filename={preview.version.filename}
              kind={preview.decision.kind}
              mediaType={resolveArtifactPreviewMediaType(
                preview.version.filename,
                preview.version.media_type,
              )}
              objectUrl={preview.objectUrl}
              onError={setError}
              previewUrl={preview.previewUrl}
              sourceSizeBytes={preview.sourceSizeBytes}
              readingPosition={preview.readingPosition}
              textContent={preview.textContent}
            />
          )}
        </ArtifactReadingViewport>
      </div>
      {desktopActions?.feedbackToast && typeof document !== "undefined"
        ? createPortal(
            <div aria-live="polite" className="folder-deck-toast" role="status">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              <span>{desktopActions.feedbackToast}</span>
            </div>,
            document.body,
          )
        : null}
    </section>
  );
}

function ArtifactPreviewSidebarActions({
  desktopActions,
  displayName,
  downloadState,
  onCancelDownload,
  onDownload,
  openDocumentHref,
  preview,
}: {
  desktopActions?: DesktopArtifactFileActions;
  displayName: string;
  downloadState: FileDownloadState;
  onCancelDownload?: () => void;
  onDownload?: () => void;
  openDocumentHref?: string;
  preview: LoadedArtifactPreview | null;
}) {
  const t = useT();
  const isDownloading =
    downloadState.status === "preparing" ||
    downloadState.status === "downloading";
  const keepVisible =
    downloadState.status !== "idle" ||
    Boolean(desktopActions?.openingDefault) ||
    Boolean(desktopActions?.revealing);
  const showOpenDefault =
    Boolean(desktopActions) && !desktopActions!.blockedExecutable;
  const showRevealInPlace =
    Boolean(desktopActions) && desktopActions!.downloaded && !isDownloading;

  return (
    <div
      className={
        keepVisible
          ? "absolute right-2 top-2 z-10 flex items-center gap-0.5 rounded-md bg-popover p-0.5 opacity-100 shadow-md transition-opacity"
          : "absolute right-2 top-2 z-10 flex items-center gap-0.5 rounded-md bg-popover p-0.5 opacity-0 shadow-md transition-opacity group-hover/artifact:opacity-100 focus-within:opacity-100"
      }
    >
      {openDocumentHref ? (
        <a
          aria-label={t(m.openDocument)}
          className="flex size-7 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-accent hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          href={openDocumentHref}
          title={t(m.openDocument)}
        >
          <Icon icon={File01Icon} size={14} />
        </a>
      ) : null}
      {showOpenDefault && desktopActions ? (
        <button
          aria-label={t(m.openFileWithDefaultApp, { name: displayName })}
          className="flex size-7 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-accent hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
          data-preview-open-default
          disabled={!preview || desktopActions.openingDefault}
          onClick={desktopActions.openWithDefaultApp}
          title={t(m.openWithDefaultApp)}
          type="button"
        >
          {desktopActions.openingDefault ? (
            <Spinner size={14} />
          ) : (
            <Icon icon={LinkSquare02Icon} size={14} />
          )}
        </button>
      ) : null}
      {showRevealInPlace && desktopActions ? (
        <button
          aria-label={desktopActions.revealLabel}
          className="flex size-7 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-accent hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
          data-preview-reveal-folder
          disabled={desktopActions.revealing}
          onClick={desktopActions.revealInFolder}
          title={desktopActions.revealLabel}
          type="button"
        >
          {desktopActions.revealing ? (
            <Spinner size={14} />
          ) : (
            <Icon icon={Folder01Icon} size={14} />
          )}
        </button>
      ) : (
        <FileDownloadActionButton
          compact
          disabled={!preview || !onDownload}
          filename={displayName}
          onCancel={onCancelDownload}
          onDownload={() => onDownload?.()}
          state={downloadState}
        />
      )}
    </div>
  );
}

function ArtifactPreviewHeader({
  desktopActions,
  documentActions,
  displayName,
  downloadState,
  fullScreen,
  onCancelDownload,
  onClose,
  onDownload,
  openDocumentHref,
  onToggleFullScreen,
  preview,
}: {
  desktopActions?: DesktopArtifactFileActions;
  documentActions?: RoomDocumentMenuActions;
  displayName: string;
  downloadState: FileDownloadState;
  fullScreen?: boolean;
  onCancelDownload?: () => void;
  onClose?: () => void;
  onDownload?: () => void;
  openDocumentHref?: string;
  onToggleFullScreen?: () => void;
  preview: LoadedArtifactPreview | null;
}) {
  const t = useT();
  const isDownloading =
    downloadState.status === "preparing" ||
    downloadState.status === "downloading";
  const showOpenDefault =
    Boolean(desktopActions) && !desktopActions!.blockedExecutable;
  const showRevealInPlace =
    Boolean(desktopActions) && desktopActions!.downloaded && !isDownloading;

  return (
    <header className="relative flex h-[58px] shrink-0 items-center justify-between gap-3 px-3 sm:px-4">
      <div className="min-w-0">
        <h2 className="truncate text-sm font-semibold">{displayName}</h2>
        {preview ? (
          <p className="mt-0.5 truncate text-[12px] text-app-subtle">
            {t(m.versionDetails, {
              mediaType: preview.version.media_type,
              size: formatBytes(preview.version.size_bytes),
              version: preview.version.version_number,
            })}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {openDocumentHref ? (
          <a
            aria-label={t(m.openDocument)}
            className="ui-button-icon relative inline-flex shrink-0 items-center justify-center border border-transparent bg-transparent text-app-muted transition-colors duration-150 hover:bg-app-selected hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:ring-offset-1"
            href={openDocumentHref}
            title={t(m.openDocument)}
          >
            <Icon icon={LinkSquare02Icon} />
          </a>
        ) : null}
        {documentActions ? (
          <DocumentActionsMenu actions={documentActions} />
        ) : null}
        {showOpenDefault && desktopActions ? (
          <>
            <button
              aria-label={t(m.openFileWithDefaultApp, { name: displayName })}
              className="artifact-hdr-btn"
              data-preview-open-default
              disabled={!preview || desktopActions.openingDefault}
              onClick={desktopActions.openWithDefaultApp}
              type="button"
            >
              {desktopActions.openingDefault ? (
                <Spinner size={14} />
              ) : (
                <Icon icon={LinkSquare02Icon} size={14} />
              )}
              <span>{t(m.openWithDefaultAppShort)}</span>
            </button>
            <span aria-hidden="true" className="artifact-hdr-divider" />
          </>
        ) : null}
        {showRevealInPlace && desktopActions ? (
          <span className="artifact-hdr-tip-wrap">
            <button
              aria-label={desktopActions.revealLabel}
              className="ui-button-icon relative inline-flex shrink-0 items-center justify-center font-medium text-muted-foreground transition-[color,background-color,transform] duration-150 hover:bg-accent hover:text-foreground active:scale-(--chat-press-scale) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none motion-reduce:active:scale-100"
              data-preview-reveal-folder
              disabled={desktopActions.revealing}
              onClick={desktopActions.revealInFolder}
              type="button"
            >
              {desktopActions.revealing ? (
                <Spinner size={14} />
              ) : (
                <Icon icon={Folder01Icon} size={16} />
              )}
            </button>
            <span className="artifact-hdr-tip" role="tooltip">
              {desktopActions.revealLabel}
            </span>
          </span>
        ) : desktopActions ? (
          <span className="artifact-hdr-tip-wrap">
            <FileDownloadActionButton
              disabled={!preview || !onDownload}
              filename={displayName}
              onCancel={onCancelDownload}
              onDownload={() => onDownload?.()}
              state={downloadState}
              suppressTitle
            />
            <span className="artifact-hdr-tip" role="tooltip">
              {t(isDownloading ? m.downloading : m.download)}
            </span>
          </span>
        ) : (
          <FileDownloadActionButton
            disabled={!preview || !onDownload}
            filename={displayName}
            onCancel={onCancelDownload}
            onDownload={() => onDownload?.()}
            state={downloadState}
          />
        )}
        {onToggleFullScreen ? (
          <span className="hidden sm:block">
            <Button
              aria-label={t(fullScreen ? m.exitFullScreen : m.openFullScreen)}
              onClick={onToggleFullScreen}
              size="icon"
              title={t(fullScreen ? m.exitFullScreen : m.fullScreen)}
              tone="ghost"
            >
              {fullScreen ? (
                <Icon icon={ArrowShrink02Icon} />
              ) : (
                <Icon icon={ArrowExpand01Icon} />
              )}
            </Button>
          </span>
        ) : null}
        {onClose ? (
          <Button
            aria-label={t(m.closeFilePreview)}
            data-voice-close
            onClick={onClose}
            size="icon"
            title={t(commonMessages.close)}
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} />
          </Button>
        ) : null}
      </div>
      <div className="pointer-events-none absolute inset-x-0 bottom-0">
        <FileDownloadProgressBar filename={displayName} state={downloadState} />
      </div>
    </header>
  );
}

function PreviewFallback({
  description,
  desktopActions,
  downloadError,
  downloadState,
  filename,
  onCancelDownload,
  onDownload,
  onRetry,
}: {
  description: string;
  desktopActions?: DesktopArtifactFileActions;
  downloadError?: string | null;
  downloadState: FileDownloadState;
  filename: string;
  onCancelDownload?: () => void;
  onDownload?: () => void;
  onRetry?: () => void;
}) {
  const t = useT();
  const isActive =
    downloadState.status === "preparing" ||
    downloadState.status === "downloading";
  const isDone = downloadState.status === "done";
  const progressText = formatFileDownloadProgressText(downloadState, t);
  const showOpenDefault =
    Boolean(desktopActions) && !desktopActions!.blockedExecutable;
  const showRevealInPlace =
    Boolean(desktopActions) && desktopActions!.downloaded && !isActive;

  return (
    <div className="flex h-full items-center justify-center p-6 text-center">
      <div className="max-w-sm">
        <span className="mx-auto flex size-12 items-center justify-center rounded-lg bg-app-rail text-app-muted">
          <Icon icon={FileNotFoundIcon} size={20} />
        </span>
        <h3 className="mt-4 truncate text-sm font-semibold">{filename}</h3>
        <p className="mt-2 text-sm leading-6 text-app-muted">{description}</p>
        {desktopActions?.blockedExecutable ? (
          <p
            className="mt-2 text-xs leading-5 text-app-subtle"
            data-executable-safety-note
          >
            {t(m.executableFallbackNote)}
          </p>
        ) : null}
        {desktopActions?.actionError ? (
          <p className="mt-2 text-xs font-medium text-destructive" role="alert">
            {desktopActions.actionError.message}
          </p>
        ) : downloadError ? (
          <p className="mt-2 text-xs font-medium text-destructive" role="alert">
            {downloadError}
          </p>
        ) : isActive ? (
          <p
            className="mt-2 flex items-center justify-center gap-1.5 text-xs text-app-muted tabular-nums"
            role="status"
          >
            <Spinner size={12} />
            {progressText}
          </p>
        ) : isDone ? (
          <p
            className="mt-2 inline-flex items-center justify-center gap-1 text-xs font-medium text-app-success"
            role="status"
          >
            <Icon icon={Tick02Icon} size={14} />
            {t(m.downloaded)}
          </p>
        ) : null}
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {onRetry ? (
            <Button
              aria-label={t(m.retryPreview, { name: filename })}
              onClick={onRetry}
              title={t(m.retryPreview, { name: filename })}
              tone="secondary"
            >
              <Icon icon={RefreshIcon} />
              {t(commonMessages.retry)}
            </Button>
          ) : null}
          {showOpenDefault && desktopActions ? (
            <Button
              data-fallback-open-default
              disabled={desktopActions.openingDefault}
              onClick={desktopActions.openWithDefaultApp}
              tone="primary"
            >
              {desktopActions.openingDefault ? (
                <Spinner size={14} />
              ) : (
                <Icon icon={LinkSquare02Icon} size={15} />
              )}
              {t(
                desktopActions.openingDefault
                  ? m.openingWithDefaultApp
                  : m.openWithDefaultApp,
              )}
            </Button>
          ) : null}
          {showRevealInPlace && desktopActions ? (
            <Button
              data-fallback-reveal-folder
              disabled={desktopActions.revealing}
              onClick={desktopActions.revealInFolder}
              tone={showOpenDefault ? "secondary" : "primary"}
            >
              {desktopActions.revealing ? (
                <Spinner size={14} />
              ) : (
                <Icon icon={Folder01Icon} size={15} />
              )}
              {desktopActions.revealLabel}
            </Button>
          ) : onDownload ? (
            isActive ? (
              onCancelDownload ? (
                <Button
                  aria-label={t(m.cancelDownloadFile, { name: filename })}
                  onClick={onCancelDownload}
                  tone="secondary"
                >
                  <Icon icon={Cancel01Icon} />
                  {t(m.cancelDownload)}
                </Button>
              ) : (
                <Button disabled tone="secondary">
                  <Spinner size={14} />
                  {t(m.downloading)}
                </Button>
              )
            ) : (
              <Button
                onClick={onDownload}
                tone={showOpenDefault ? "secondary" : "primary"}
              >
                <Icon icon={Download04Icon} />
                {t(isDone ? m.downloadAgain : m.download)}
              </Button>
            )
          ) : null}
        </div>
      </div>
    </div>
  );
}
