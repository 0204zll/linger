/* oxlint-disable react-doctor/no-create-object-url-without-revoke -- Preview URLs are revoked on normal cleanup and late-response races; download URLs are revoked immediately after the browser receives the click. */
import {
  ArrowExpand01Icon,
  ArrowShrink02Icon,
  Cancel01Icon,
  Download04Icon,
  FileNotFoundIcon,
  LinkSquare02Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { Spinner } from "@/components/ui/spinner";
import { Icon } from "@/components/ui/icon";
import { useEffect, useRef, useState } from "react";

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
  FileDownloadActionButton,
  FileDownloadProgressBar,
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
  const download = useFileDownload({
    download: preview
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
    filename: preview?.version.filename ?? displayName,
    resetKey: `${documentId}:${versionId ?? ""}`,
    sizeBytes: isHistoricalVersion ? preview?.version.size_bytes : undefined,
  });

  const downloadError =
    download.state.status === "error"
      ? (download.state.errorMessage ?? t(m.downloadFailed))
      : null;

  function close() {
    activeTransferRef.current?.abort();
    download.cancel?.();
    onClose?.();
  }

  return (
    <section className="group/artifact relative flex h-full w-full flex-col overflow-hidden bg-app-surface">
      {variant === "sidebar" ? (
        <>
          <ArtifactPreviewSidebarActions
            displayName={displayName}
            downloadState={download.state}
            onCancelDownload={download.cancel}
            onDownload={download.start}
            openDocumentHref={openDocumentHref}
            preview={preview}
          />
          <div className="pointer-events-none absolute inset-x-0 top-0 z-10">
            <FileDownloadProgressBar
              filename={displayName}
              state={download.state}
            />
          </div>
        </>
      ) : (
        <ArtifactPreviewHeader
          documentActions={documentActions}
          displayName={displayName}
          downloadState={download.state}
          fullScreen={fullScreen}
          onCancelDownload={download.cancel}
          onClose={onClose ? close : undefined}
          onDownload={download.start}
          openDocumentHref={openDocumentHref}
          onToggleFullScreen={onToggleFullScreen}
          preview={preview}
        />
      )}

      {!error &&
      preview &&
      downloadError &&
      preview.decision.kind !== "download" ? (
        <div
          className="flex items-center justify-between gap-2 border-b border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-1.5 text-xs text-destructive sm:px-4"
          role="alert"
        >
          <span className="truncate">{downloadError}</span>
          {download.start ? (
            <Button onClick={download.start} size="compact" tone="ghost">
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
            downloadError={downloadError}
            downloadState={download.state}
            filename={displayName}
            onCancelDownload={download.cancel}
            onDownload={preview ? download.start : undefined}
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
            description={preview.decision.reason ?? t(m.previewUnavailable)}
            downloadError={downloadError}
            downloadState={download.state}
            filename={preview.version.filename}
            onCancelDownload={download.cancel}
            onDownload={download.start}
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
    </section>
  );
}

function ArtifactPreviewSidebarActions({
  displayName,
  downloadState,
  onCancelDownload,
  onDownload,
  openDocumentHref,
  preview,
}: {
  displayName: string;
  downloadState: FileDownloadState;
  onCancelDownload?: () => void;
  onDownload?: () => void;
  openDocumentHref?: string;
  preview: LoadedArtifactPreview | null;
}) {
  const t = useT();
  const keepVisible = downloadState.status !== "idle";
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
          <Icon icon={LinkSquare02Icon} size={14} />
        </a>
      ) : null}
      <FileDownloadActionButton
        compact
        disabled={!preview || !onDownload}
        filename={displayName}
        onCancel={onCancelDownload}
        onDownload={() => onDownload?.()}
        state={downloadState}
      />
    </div>
  );
}

function ArtifactPreviewHeader({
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
  return (
    <header className="relative flex h-[58px] shrink-0 items-center justify-between gap-3 px-3 sm:px-4">
      <div className="min-w-0">
        <h2 className="truncate text-sm font-semibold">{displayName}</h2>
        {preview ? (
          <p className="mt-0.5 text-[12px] text-app-subtle">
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
        <FileDownloadActionButton
          disabled={!preview || !onDownload}
          filename={displayName}
          onCancel={onCancelDownload}
          onDownload={() => onDownload?.()}
          state={downloadState}
        />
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
  downloadError,
  downloadState,
  filename,
  onCancelDownload,
  onDownload,
  onRetry,
}: {
  description: string;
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
  const progressText =
    downloadState.status === "preparing"
      ? t(m.preparingDownload)
      : downloadState.status === "downloading" &&
          downloadState.loadedBytes > 0 &&
          downloadState.totalBytes &&
          downloadState.percent !== undefined
        ? t(m.downloadingProgress, {
            loaded: formatBytes(downloadState.loadedBytes),
            percent: downloadState.percent,
            total: formatBytes(downloadState.totalBytes),
          })
        : downloadState.status === "downloading" &&
            downloadState.loadedBytes > 0
          ? t(m.downloadingLoaded, {
              loaded: formatBytes(downloadState.loadedBytes),
            })
          : t(m.downloading);

  return (
    <div className="flex h-full items-center justify-center p-6 text-center">
      <div className="max-w-sm">
        <span className="mx-auto flex size-12 items-center justify-center rounded-lg bg-app-rail text-app-muted">
          <Icon icon={FileNotFoundIcon} size={20} />
        </span>
        <h3 className="mt-4 truncate text-sm font-semibold">{filename}</h3>
        <p className="mt-2 text-sm leading-6 text-app-muted">{description}</p>
        {downloadError ? (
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
        <div className="mt-5 flex items-center justify-center gap-2">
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
          {onDownload ? (
            isActive ? (
              <Button
                aria-label={t(m.cancelDownloadFile, { name: filename })}
                onClick={onCancelDownload}
                tone="secondary"
              >
                <Icon icon={Cancel01Icon} />
                {t(m.cancelDownload)}
              </Button>
            ) : (
              <Button onClick={onDownload}>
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
