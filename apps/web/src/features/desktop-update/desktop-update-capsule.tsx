import {
  AlertCircleIcon,
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  Clock01Icon,
  Download04Icon,
  Loading03Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { useDesktopUpdate } from "@/features/auth/desktop-update";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { desktopChangelogMessages as m } from "./desktop-changelog.messages";

interface CapsuleView {
  readonly tone?: "rollback" | "failed";
  readonly iconTone?: "sage" | "muted" | "danger";
  readonly icon: typeof RefreshIcon;
  readonly spin?: boolean;
  readonly text: ReactNode;
  readonly cta: string;
  readonly onAction: () => void;
  readonly dismissible: boolean;
}

const capsuleRichTags = {
  ver: (text: string) => (
    <span className="font-semibold text-app-ink">{text}</span>
  ),
  long: (text: string) => (
    <span className="desktop-update-cap-long font-normal text-app-muted">
      {text}
    </span>
  ),
  muted: (text: string) => (
    <span className="font-normal text-app-muted">{text}</span>
  ),
} as const;

const capsulePrefixLongTags = {
  ver: (text: string) => (
    <span className="font-semibold text-app-ink">{text}</span>
  ),
  long: (text: string) => (
    <span className="desktop-update-cap-long">{text}</span>
  ),
  muted: (text: string) => (
    <span className="font-normal text-app-muted">{text}</span>
  ),
} as const;

/** Single-layer porcelain update capsule anchored inside the active content stage. */
export function DesktopUpdateCapsule() {
  const desktop = useDesktopUpdate();
  const t = useT();

  if (
    !desktop?.capsuleVisible ||
    !desktop.openChangelog ||
    !desktop.dismissCapsule
  ) {
    return null;
  }

  const {
    dismissCapsule,
    info,
    isPostUpdateUnseen,
    openChangelog,
    state,
    version,
  } = desktop;
  let view: CapsuleView | null = null;

  // Active updater states always take precedence over an unacknowledged
  // rollback notice so subsequent updates or check failures stay reachable.
  if (state?.kind === "failed") {
    view = {
      tone: "failed",
      iconTone: "danger",
      icon: AlertCircleIcon,
      text: t(m.capsuleFailedText),
      cta: t(m.capsuleFailedAction),
      onAction: desktop.check,
      dismissible: true,
    };
  } else if (state?.kind === "ready") {
    view = {
      icon: RefreshIcon,
      text: (
        <RichMessage
          message={m.capsuleReady}
          tags={capsuleRichTags}
          values={{ version: state.version }}
        />
      ),
      cta: t(m.capsuleReadyAction),
      onAction: () => openChangelog(state.version),
      dismissible: true,
    };
  } else if (state?.kind === "waiting") {
    view = {
      icon: Clock01Icon,
      iconTone: "muted",
      text: (
        <RichMessage
          message={m.capsuleWaiting}
          tags={capsuleRichTags}
          values={{ version: state.version }}
        />
      ),
      cta: t(m.capsuleWaitingAction),
      onAction: () => openChangelog(state.version),
      dismissible: true,
    };
  } else if (state?.kind === "downloading") {
    const percent =
      state.progress && state.progress.bytesTotal > 0
        ? Math.min(
            100,
            Math.max(
              0,
              Math.round(
                (state.progress.bytesDownloaded / state.progress.bytesTotal) *
                  100,
              ),
            ),
          )
        : null;
    view = {
      icon: Loading03Icon,
      iconTone: "muted",
      spin: true,
      text:
        percent !== null ? (
          <RichMessage
            message={m.capsuleDownloadingPercent}
            tags={capsulePrefixLongTags}
            values={{ percent: String(percent), version: state.version }}
          />
        ) : (
          <RichMessage
            message={m.capsuleDownloading}
            tags={capsulePrefixLongTags}
            values={{ version: state.version }}
          />
        ),
      cta: t(m.capsuleDownloadingAction),
      onAction: () => openChangelog(state.version),
      dismissible: true,
    };
  } else if (state?.kind === "available") {
    view = {
      icon: Download04Icon,
      text: (
        <RichMessage
          message={m.capsuleAvailable}
          tags={capsulePrefixLongTags}
          values={{ version: state.version }}
        />
      ),
      cta: t(m.capsuleAvailableAction),
      onAction: () => openChangelog(state.version),
      dismissible: true,
    };
  } else if (state?.kind === "installing") {
    view = {
      icon: Loading03Icon,
      iconTone: "muted",
      spin: true,
      text: t(m.capsuleInstallingText),
      cta: t(m.capsuleWaitingAction),
      onAction: () => openChangelog(state.version),
      dismissible: false,
    };
  } else if (info?.rollbackNotice) {
    const rb = info.rollbackNotice;
    view = {
      tone: "rollback",
      icon: ArrowTurnBackwardIcon,
      text: (
        <RichMessage
          message={m.capsuleRollback}
          tags={capsuleRichTags}
          values={{ version: rb.toVersion }}
        />
      ),
      cta: t(m.capsuleRollbackAction),
      onAction: () => openChangelog(rb.toVersion),
      dismissible: true,
    };
  } else if (isPostUpdateUnseen) {
    view = {
      icon: Tick02Icon,
      iconTone: "sage",
      text: (
        <RichMessage
          message={m.capsulePostUpdate}
          tags={capsuleRichTags}
          values={{ version }}
        />
      ),
      cta: t(m.capsulePostUpdateAction),
      onAction: () => openChangelog(version),
      dismissible: true,
    };
  }

  if (!view) return null;

  return (
    <div className="desktop-update-capsule-layer relative z-20 w-full shrink-0">
      <div className="desktop-update-capsule-anchor flex justify-end px-[18px] pt-3 pb-1">
        <div
          aria-label={t(m.capsuleRegion)}
          className={cn(
            "inline-flex h-[34px] max-w-full items-center rounded-full pl-[9px] text-[12.5px] leading-none text-app-ink backdrop-blur-md transition-[opacity,transform] duration-150 motion-reduce:transition-none",
            view.dismissible ? "pr-1" : "pr-1.5",
            view.tone === "rollback" &&
              "border border-(--app-status-warning-border) bg-(--app-status-warning-surface) shadow-md",
            view.tone === "failed" &&
              "border border-(--app-status-danger-border) bg-(--app-status-danger-surface) shadow-md",
            !view.tone && "bg-card/95 shadow-lg",
          )}
          data-testid="desktop-update-capsule"
          role="status"
        >
          <span className="inline-flex min-w-0 items-center gap-[7px] whitespace-nowrap">
            <span
              aria-hidden="true"
              className={cn(
                "inline-flex size-3.5 shrink-0 items-center justify-center",
                !view.iconTone && "text-app-warning",
                view.iconTone === "sage" && "text-app-success",
                view.iconTone === "muted" && "text-app-muted",
                view.iconTone === "danger" && "text-app-danger",
              )}
            >
              <Icon
                className={
                  view.spin
                    ? "animate-spin motion-reduce:animate-none"
                    : undefined
                }
                icon={view.icon}
                size={14}
              />
            </span>
            <span className="truncate font-medium tabular-nums">
              {view.text}
            </span>
          </span>
          <span
            aria-hidden="true"
            className="mx-[9px] h-[13px] w-px shrink-0 bg-border"
          />
          <button
            className="inline-flex h-[26px] cursor-pointer items-center rounded-full bg-transparent px-2 text-xs font-semibold whitespace-nowrap text-app-ink transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
            onClick={view.onAction}
            type="button"
          >
            {view.cta}
          </button>
          {view.dismissible ? (
            <button
              aria-label={t(m.capsuleDismiss)}
              className="ml-px inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-transparent text-app-muted transition-colors duration-150 hover:bg-muted hover:text-app-ink focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
              data-voice-close
              onClick={dismissCapsule}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
