import {
  Cancel01Icon,
  Download04Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatBytes } from "@/lib/format-bytes";

import { filePreviewMessages } from "./file-preview.messages";
import type { FileDownloadState } from "./use-file-download";

/** Formats active download progress copy shared across cards and preview fallbacks. */
export function formatFileDownloadProgressText(
  state: FileDownloadState,
  t: Translate,
): string {
  if (state.status === "preparing") {
    return t(filePreviewMessages.preparingDownload);
  }
  if (
    state.status === "downloading" &&
    state.loadedBytes > 0 &&
    state.totalBytes !== undefined &&
    state.totalBytes > 0 &&
    state.percent !== undefined
  ) {
    return t(filePreviewMessages.downloadingProgress, {
      loaded: formatBytes(state.loadedBytes),
      percent: state.percent,
      total: formatBytes(state.totalBytes),
    });
  }
  if (state.status === "downloading" && state.loadedBytes > 0) {
    return t(filePreviewMessages.downloadingLoaded, {
      loaded: formatBytes(state.loadedBytes),
    });
  }
  return t(filePreviewMessages.downloading);
}

/**
 * Interactive download action control mirroring mainstream chat/file surfaces:
 * idle download icon -> circular progress ring with cancel -> completed check
 * (reveals download-again on hover) -> error retry. Renders one consistent
 * button element across all states so keyboard focus never drops on transition.
 */
export function FileDownloadActionButton({
  className,
  compact = false,
  disabled = false,
  filename,
  onCancel,
  onDownload,
  state,
  suppressTitle = false,
  tone = "ghost",
}: {
  className?: string;
  /** Compact 28px sizing for dense toolbars and file lists. */
  compact?: boolean;
  disabled?: boolean;
  filename: string;
  onCancel?: () => void;
  onDownload: () => void;
  state: FileDownloadState;
  /** Omits the native `title` attribute when a custom hover tooltip wraps the control. */
  suppressTitle?: boolean;
  tone?: "ghost" | "subtle";
}) {
  const t = useT();
  const isActive =
    state.status === "preparing" || state.status === "downloading";
  const isDone = state.status === "done";
  const isError = state.status === "error";

  const ringSize = compact ? 22 : 28;
  const strokeWidth = 2;
  const radius = (ringSize - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const determinate =
    state.status === "downloading" &&
    state.percent !== undefined &&
    state.loadedBytes > 0;
  const visibleFraction = determinate
    ? Math.max(0.06, Math.min(1, state.percent! / 100))
    : 0.28;
  const dashOffset = circumference * (1 - visibleFraction);

  const ariaLabel = isActive
    ? onCancel
      ? t(filePreviewMessages.cancelDownloadFile, { name: filename })
      : t(filePreviewMessages.downloadProgress, { name: filename })
    : isDone
      ? t(filePreviewMessages.downloadFileAgain, { name: filename })
      : isError
        ? t(filePreviewMessages.retryDownloadFile, { name: filename })
        : t(filePreviewMessages.downloadFile, { name: filename });

  const title = isActive
    ? onCancel
      ? t(filePreviewMessages.cancelDownload)
      : t(filePreviewMessages.downloading)
    : isDone
      ? t(filePreviewMessages.downloadAgain)
      : isError
        ? (state.errorMessage ?? t(filePreviewMessages.retryDownload))
        : t(filePreviewMessages.download);

  const toneClass = isActive
    ? tone === "subtle"
      ? "bg-secondary text-secondary-foreground hover:bg-primary/[0.09]"
      : "hover:bg-accent"
    : isDone
      ? tone === "subtle"
        ? "bg-secondary text-app-success hover:bg-primary/[0.09] hover:text-app-ink"
        : "text-app-success hover:bg-accent hover:text-app-ink focus-visible:bg-accent focus-visible:text-app-ink"
      : isError
        ? cn(
            "text-destructive hover:bg-[var(--app-danger-hover)]",
            tone === "subtle" && "bg-secondary",
          )
        : tone === "subtle"
          ? "bg-secondary text-secondary-foreground hover:bg-primary/[0.09]"
          : "text-muted-foreground hover:bg-accent hover:text-foreground";

  return (
    <button
      aria-label={ariaLabel}
      className={cn(
        "group/dl relative inline-flex shrink-0 items-center justify-center font-medium transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-(--chat-press-scale) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none motion-reduce:active:scale-100 disabled:pointer-events-none disabled:opacity-40",
        compact ? "size-7 rounded-sm" : "ui-button-icon",
        toneClass,
        isActive && !onCancel && "cursor-default",
        className,
      )}
      disabled={isActive ? !onCancel : disabled}
      onClick={isActive ? onCancel : onDownload}
      title={suppressTitle ? undefined : title}
      type="button"
    >
      {isActive ? (
        <>
          <svg
            aria-hidden="true"
            className={cn(
              "shrink-0",
              !determinate && "animate-spin motion-reduce:animate-none",
            )}
            height={ringSize}
            viewBox={`0 0 ${ringSize} ${ringSize}`}
            width={ringSize}
          >
            <circle
              className="stroke-[var(--app-progress-track)]"
              cx={ringSize / 2}
              cy={ringSize / 2}
              fill="none"
              r={radius}
              strokeWidth={strokeWidth}
            />
            <circle
              className="stroke-[var(--app-progress-fill)] transition-[stroke-dashoffset] duration-150 ease-out motion-reduce:transition-none"
              cx={ringSize / 2}
              cy={ringSize / 2}
              fill="none"
              r={radius}
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              strokeLinecap="round"
              strokeWidth={strokeWidth}
              transform={
                determinate
                  ? `rotate(-90 ${ringSize / 2} ${ringSize / 2})`
                  : undefined
              }
            />
          </svg>
          {onCancel ? (
            <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-app-muted transition-colors group-hover/dl:text-app-ink">
              <Icon icon={Cancel01Icon} size={compact ? 10 : 12} />
            </span>
          ) : null}
        </>
      ) : isDone ? (
        <>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-100 transition-opacity duration-150 group-hover/dl:opacity-0 group-focus-visible/dl:opacity-0 motion-reduce:transition-none"
          >
            <span
              className={cn(
                "inline-flex items-center justify-center rounded-full",
                compact ? "size-[22px]" : "size-7",
                tone !== "subtle" && "bg-[var(--app-status-success-surface)]",
              )}
            >
              <Icon icon={Tick02Icon} size={compact ? 13 : 15} />
            </span>
          </span>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-150 group-hover/dl:opacity-100 group-focus-visible/dl:opacity-100 motion-reduce:transition-none"
          >
            <Icon icon={Download04Icon} size={compact ? 14 : 16} />
          </span>
        </>
      ) : isError ? (
        <Icon icon={RefreshIcon} size={compact ? 14 : 16} />
      ) : (
        <Icon icon={Download04Icon} size={compact ? 14 : 16} />
      )}
    </button>
  );
}

/**
 * Flush bottom hairline progress bar for file cards, rows, and preview headers.
 * Renders while preparing, streaming, or briefly holding at 100% upon completion.
 */
export function FileDownloadProgressBar({
  filename,
  state,
}: {
  filename: string;
  state: FileDownloadState;
}) {
  const t = useT();
  const visible =
    state.status === "preparing" ||
    state.status === "downloading" ||
    (state.status === "done" && state.justCompleted);
  if (!visible) return null;

  const isDone = state.status === "done";
  const determinate =
    isDone ||
    (state.status === "downloading" &&
      state.percent !== undefined &&
      state.loadedBytes > 0);
  const percent = isDone ? 100 : (state.percent ?? 0);

  return (
    <div
      aria-label={t(filePreviewMessages.downloadProgress, { name: filename })}
      aria-valuemax={100}
      aria-valuemin={0}
      aria-valuenow={determinate ? percent : undefined}
      className="pointer-events-none h-[2px] w-full overflow-hidden bg-[var(--app-progress-track)]"
      data-download-progress-bar
      role="progressbar"
    >
      {determinate ? (
        <div
          className={cn(
            "h-full transition-[width,background-color] duration-150 ease-out motion-reduce:transition-none",
            isDone ? "bg-app-success" : "bg-[var(--app-progress-fill)]",
          )}
          style={{ width: `${percent}%` }}
        />
      ) : (
        <div className="file-download-bar-indeterminate h-full rounded-full bg-[var(--app-progress-fill)]" />
      )}
    </div>
  );
}
