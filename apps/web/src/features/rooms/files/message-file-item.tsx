import type { ReactNode } from "react";

import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/cn";
import { formatBytes } from "@/lib/format-bytes";

import { chatMessages } from "../chat/chat.messages";
import {
  FileDownloadActionButton,
  FileDownloadProgressBar,
  formatFileDownloadProgressText,
} from "./file-download-control";
import { filePreviewMessages } from "./file-preview.messages";
import {
  IDLE_FILE_DOWNLOAD_STATE,
  type FileDownloadState,
} from "./use-file-download";

/**
 * The place of a file whose kind is not known yet: the card's size, with no
 * icon, name or type to replace once it is known.
 */
export function MessageFileItemSkeleton({ name }: { name: string }) {
  const t = useT();
  return (
    <div
      aria-label={t(chatMessages.loadingFile, { name })}
      className="w-[var(--chat-file-width)] max-w-full rounded-xl border border-app-border bg-card shadow-[var(--chat-card-shadow)]"
      data-message-file-item
      role="status"
    >
      <span className="flex items-center gap-3 p-4">
        <Skeleton className="size-10 shrink-0" />
        <span className="min-w-0 flex-1">
          <Skeleton className="h-3.5 w-3/5" />
          <Skeleton className="mt-2 h-3 w-1/4" />
        </span>
      </span>
    </div>
  );
}

/**
 * One file in a chat Message, whatever attached it: an uploaded or delivered
 * file, a shared Document, or a published folder. It sits in a small white box
 * outside the text, as a compact raised card with the file icon, the name
 * and one detail line; the whole card opens or previews it, and a download
 * button at its end saves the file with inline progress, cancel, completion,
 * and retry feedback when the caller offers one.
 */
export function MessageFileItem({
  actionLabel = "Open",
  detail,
  disabled = false,
  downloadState = IDLE_FILE_DOWNLOAD_STATE,
  name,
  onCancelDownload,
  onDownload,
  onOpen,
  visual,
}: {
  actionLabel?: "Open" | "Preview";
  detail: string;
  disabled?: boolean;
  downloadState?: FileDownloadState;
  name: string;
  onCancelDownload?: () => void;
  /** Absent when the file cannot be downloaded here. */
  onDownload?: () => void;
  /** Absent when the file has nothing to open here. */
  onOpen?: () => void;
  /** The icon or thumbnail shown beside the name. */
  visual: ReactNode;
}) {
  const t = useT();
  const download = onDownload && !disabled;
  const isFailed = downloadState.status === "error";
  const row = cn(
    "flex w-full min-w-0 items-center gap-3 rounded-xl p-4 text-left",
    download && "pr-14",
  );

  const detailLine = renderDetailLine({
    detail,
    downloadState,
    t,
  });

  const content = (
    <>
      <span className="flex size-10 shrink-0 items-center justify-center overflow-hidden">
        {visual}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-app-ink">{name}</span>
        <span className="mt-0.5 block truncate text-xs text-app-muted">
          {detailLine}
        </span>
      </span>
    </>
  );

  return (
    <div
      className={cn(
        "relative w-[var(--chat-file-width)] max-w-full rounded-xl border bg-card shadow-[var(--chat-card-shadow)] transition-colors duration-150 motion-reduce:transition-none",
        isFailed ? "border-[var(--app-danger-border)]" : "border-app-border",
        disabled && "opacity-55",
      )}
      data-download-status={downloadState.status}
      data-message-file-item
    >
      {disabled ? (
        <button
          aria-label={t(chatMessages.fileUnavailable, { name })}
          className={cn(row, "cursor-not-allowed")}
          disabled
          type="button"
        >
          {content}
        </button>
      ) : onOpen ? (
        <button
          aria-label={t(
            actionLabel === "Open"
              ? chatMessages.openFile
              : chatMessages.previewFile,
            { name },
          )}
          className={cn(
            row,
            "group/item transition-colors duration-150 hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary/40 motion-reduce:transition-none",
          )}
          onClick={onOpen}
          type="button"
        >
          {content}
        </button>
      ) : (
        <div aria-label={name} className={row} role="group">
          {content}
        </div>
      )}
      {download ? (
        <span className="absolute top-1/2 right-3 flex -translate-y-1/2">
          <FileDownloadActionButton
            filename={name}
            onCancel={onCancelDownload}
            onDownload={onDownload}
            state={downloadState}
          />
        </span>
      ) : null}
      {download ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 overflow-hidden rounded-b-xl">
          <FileDownloadProgressBar filename={name} state={downloadState} />
        </div>
      ) : null}
      {download && downloadState.status === "error" ? (
        <span
          aria-label={t(chatMessages.downloadFileFailed, { name })}
          className="sr-only"
          role="alert"
        >
          {t(filePreviewMessages.downloadFailedShort)}
        </span>
      ) : download &&
        (downloadState.status === "preparing" ||
          downloadState.status === "done") ? (
        <span className="sr-only" role="status">
          {t(
            downloadState.status === "done"
              ? filePreviewMessages.downloaded
              : filePreviewMessages.preparingDownload,
          )}
        </span>
      ) : null}
    </div>
  );
}

function renderDetailLine({
  detail,
  downloadState,
  t,
}: {
  detail: string;
  downloadState: FileDownloadState;
  t: Translate;
}) {
  if (
    downloadState.status === "preparing" ||
    downloadState.status === "downloading"
  ) {
    return (
      <span className="tabular-nums">
        {formatFileDownloadProgressText(downloadState, t)}
      </span>
    );
  }
  if (downloadState.status === "done") {
    const size =
      downloadState.totalBytes !== undefined && downloadState.totalBytes > 0
        ? formatBytes(downloadState.totalBytes)
        : undefined;
    return (
      <>
        <span className="font-medium text-app-success">
          {t(filePreviewMessages.downloaded)}
        </span>
        {size ? ` · ${size}` : null}
      </>
    );
  }
  if (downloadState.status === "error") {
    return (
      <span
        className="font-medium text-destructive"
        title={downloadState.errorMessage}
      >
        {t(filePreviewMessages.downloadFailedShort)}
      </span>
    );
  }
  return detail;
}

/** "Markdown · 12 KB", or just the type when the size is unknown. */
export function fileItemDetail(typeLabel: string, sizeBytes?: number) {
  return sizeBytes ? `${typeLabel} · ${formatBytes(sizeBytes)}` : typeLabel;
}
