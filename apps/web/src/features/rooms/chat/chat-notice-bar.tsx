import { Cancel01Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

export type ChatNoticeTone = "danger" | "neutral" | "warning";

const dotClassByTone: Record<ChatNoticeTone, string> = {
  danger: "bg-app-danger",
  neutral: "bg-app-muted",
  warning: "bg-app-warning",
};

interface ChatComposerNoticeProps {
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  dismissLabel?: string;
  onDismiss?: () => void;
  pulse?: boolean;
  role?: "alert" | "status";
  title?: string;
  tone?: ChatNoticeTone;
}

/**
 * Quiet single-row notice aligned above the Room composer. Semantic color stays
 * on the 6px dot rather than flooding the text or drawing a box around it.
 */
export function ChatComposerNotice({
  action,
  children,
  className,
  dismissLabel,
  onDismiss,
  pulse = false,
  role = "status",
  title,
  tone = "neutral",
}: ChatComposerNoticeProps) {
  const t = useT();
  const closeLabel = dismissLabel ?? t(commonMessages.close);
  return (
    <div
      className={cn(
        "room-notice-enter room-readable flex min-h-7 items-center gap-2 px-1 py-1 text-xs",
        tone === "neutral" ? "text-app-muted" : "text-app-ink",
        className,
      )}
      role={role}
      title={title}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          dotClassByTone[tone],
          pulse && "motion-safe:animate-pulse",
        )}
      />
      <div className="min-w-0 flex-1 leading-5">{children}</div>
      {action ? (
        <div className="flex shrink-0 items-center gap-1">{action}</div>
      ) : null}
      {onDismiss ? (
        <Button
          aria-label={closeLabel}
          className="size-7 shrink-0 text-app-subtle hover:text-app-ink"
          data-voice-close=""
          onClick={onDismiss}
          size="compactIcon"
          title={closeLabel}
          tone="ghost"
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </Button>
      ) : null}
    </div>
  );
}

export function ChatNoticeRetryButton({
  className,
  onClick,
}: {
  className?: string;
  onClick: () => void;
}) {
  const t = useT();
  const label = t(commonMessages.retry);
  return (
    <Button
      aria-label={label}
      className={cn(
        "size-7 shrink-0 text-app-subtle hover:text-app-ink",
        className,
      )}
      onClick={onClick}
      size="compactIcon"
      title={label}
      tone="ghost"
      type="button"
    >
      <Icon icon={RefreshIcon} size={14} />
    </Button>
  );
}

export function ChatTimelineNotice({
  action,
  children,
  onClick,
  role = "status",
  title,
  tone,
}: {
  action?: ReactNode;
  children: ReactNode;
  onClick?: () => void;
  role?: "alert" | "note" | "status";
  title?: string;
  tone?: ChatNoticeTone;
}) {
  const pillClass =
    "inline-flex max-w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 rounded-xl bg-muted px-3 py-1 text-center text-xs leading-[18px] text-muted-foreground [overflow-wrap:anywhere]";
  const inner = (
    <>
      {tone ? (
        <span
          aria-hidden="true"
          className={cn("size-1.5 shrink-0 rounded-full", dotClassByTone[tone])}
        />
      ) : null}
      <span>{children}</span>
    </>
  );
  return (
    <div
      className="room-notice-row flex flex-wrap items-center justify-center gap-1.5 py-1 [text-autospace:normal]"
      role={role}
    >
      {onClick ? (
        <button
          className={cn(
            pillClass,
            "cursor-pointer transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          )}
          onClick={onClick}
          title={title}
          type="button"
        >
          {inner}
        </button>
      ) : (
        <span className={pillClass} title={title}>
          {inner}
        </span>
      )}
      {action}
    </div>
  );
}

interface ChatSoftBannerProps {
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  role?: "alert" | "status";
  tone?: ChatNoticeTone;
}

/**
 * Borderless soft-surface bar used for composer-replacing states (unavailable
 * directory, Room settings rejoin prompt).
 */
export function ChatSoftBanner({
  action,
  children,
  className,
  role = "status",
  tone,
}: ChatSoftBannerProps) {
  return (
    <div
      className={cn(
        "room-readable flex min-h-11 flex-wrap items-center justify-between gap-2.5 rounded-xl bg-app-surface-soft px-3.5 py-2.5 text-sm text-app-ink",
        className,
      )}
      role={role}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {tone ? (
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              dotClassByTone[tone],
            )}
          />
        ) : null}
        <div className="min-w-0 flex-1 leading-5">{children}</div>
      </div>
      {action ? (
        <div className="flex shrink-0 items-center gap-1.5">{action}</div>
      ) : null}
    </div>
  );
}
