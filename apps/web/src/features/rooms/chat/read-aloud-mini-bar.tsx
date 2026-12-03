import {
  Cancel01Icon,
  Loading03Icon,
  PauseIcon,
  PlayIcon,
  StopIcon,
  VolumeHighIcon,
} from "@hugeicons/core-free-icons";
import { useEffect } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ChatComposerNotice } from "./chat-notice-bar";
import { chatMessages } from "./chat.messages";
import type { RoomReadAloudState } from "./use-room-read-aloud";

interface ReadAloudWaveBarsProps {
  readonly animated?: boolean;
  readonly className?: string;
}

/** Three-bar audio level indicator that honors prefers-reduced-motion. */
export function ReadAloudWaveBars({
  animated = true,
  className,
}: ReadAloudWaveBarsProps) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex h-3.5 w-3.5 shrink-0 items-end justify-center gap-[2px] pb-[1px]",
        animated && "read-aloud-wave-animated",
        className,
      )}
    >
      <span className="read-aloud-wave-bar h-2 w-[2px] rounded-full bg-current" />
      <span className="read-aloud-wave-bar h-3 w-[2px] rounded-full bg-current" />
      <span className="read-aloud-wave-bar h-2.5 w-[2px] rounded-full bg-current" />
    </span>
  );
}

interface ReadAloudMiniBarProps {
  readonly className?: string;
  readonly onJumpToMessage?: (messageId: string) => void;
  readonly readAloud: RoomReadAloudState;
  readonly showAutoReadPill?: boolean;
  readonly tenantId: string;
}

function hasOpenOverlay(): boolean {
  return Boolean(
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-modal="true"]',
    ),
  );
}

/**
 * Sticky mini-player and Auto-Read quick-mute pill docked directly above the
 * Room composer so active speech is always visible and immediately stoppable
 * even when the row Read Aloud button is hidden.
 */
export function ReadAloudMiniBar({
  className,
  onJumpToMessage,
  readAloud,
  showAutoReadPill = true,
  tenantId,
}: ReadAloudMiniBarProps) {
  const t = useT();
  const {
    active,
    autoRead,
    autoReadUpdating,
    dismissErrorNotice,
    errorNotice,
    setAutoReadEnabled,
    stop,
    togglePause,
  } = readAloud;
  const hasActive = Boolean(active);

  useEffect(() => {
    if (!hasActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing
      ) {
        return;
      }
      if (hasOpenOverlay()) return;
      event.preventDefault();
      stop();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [hasActive, stop]);

  const showPill = showAutoReadPill && autoRead;
  if (!active && !errorNotice && !showPill) {
    return null;
  }

  const voiceSettingsPath = `/t/${encodeURIComponent(tenantId)}/settings/voice`;
  const paused = active?.phase === "paused";
  const synthesizing = active?.phase === "synthesizing";
  const statusLabel = synthesizing
    ? t(chatMessages.synthesizingSpeech)
    : paused
      ? t(chatMessages.readAloudPaused)
      : t(chatMessages.readingAloudStatus);

  return (
    <div className={cn("shrink-0 px-3", className)}>
      <div className="room-readable mb-1.5 flex flex-col gap-1.5">
        {showPill ? (
          <div className="flex items-center justify-end">
            <button
              aria-label={t(chatMessages.turnOffAutoRead)}
              className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-app-border bg-app-surface px-2.5 text-[11px] font-medium text-app-muted shadow-xs transition-colors hover:border-app-border-strong hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:pointer-events-none disabled:opacity-60"
              data-testid="auto-read-pill"
              disabled={autoReadUpdating}
              onClick={() => void setAutoReadEnabled(false)}
              title={t(chatMessages.turnOffAutoRead)}
              type="button"
            >
              <Icon
                className="shrink-0 text-app-info"
                icon={VolumeHighIcon}
                size={12}
              />
              <span className="truncate">{t(chatMessages.autoReadOnPill)}</span>
              <Icon
                className="shrink-0 text-app-subtle"
                icon={Cancel01Icon}
                size={10}
              />
            </button>
          </div>
        ) : null}

        {active ? (
          <section
            aria-label={t(chatMessages.readAloudControls)}
            className="room-notice-enter rounded-xl border border-app-border bg-app-surface px-2.5 py-1.5 shadow-sm"
            data-phase={active.phase}
            data-testid="read-aloud-mini-bar"
          >
            <div className="flex min-h-7 items-center gap-2">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-app-surface-soft">
                {synthesizing ? (
                  <Icon
                    className="animate-spin text-app-info motion-reduce:animate-none"
                    icon={Loading03Icon}
                    size={14}
                  />
                ) : (
                  <ReadAloudWaveBars
                    animated={!paused}
                    className={paused ? "text-app-muted" : "text-app-info"}
                  />
                )}
              </span>

              <button
                aria-label={t(chatMessages.jumpToSpeakingMessage)}
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-0.5 text-left focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                onClick={() => onJumpToMessage?.(active.messageId)}
                title={t(chatMessages.jumpToSpeakingMessage)}
                type="button"
              >
                {active.speakerName ? (
                  <span className="shrink-0 text-xs font-medium text-app-ink">
                    {active.speakerName}
                  </span>
                ) : null}
                <span
                  className={cn(
                    "shrink-0 text-[11px] font-medium",
                    paused ? "text-app-muted" : "text-app-info",
                  )}
                >
                  {statusLabel}
                </span>
                {active.queuedCount > 0 ? (
                  <span
                    className="shrink-0 rounded-full bg-app-surface-soft px-1.5 py-0.5 text-[10px] font-medium text-app-muted tabular-nums"
                    data-testid="read-aloud-queued-count"
                  >
                    {t(chatMessages.readAloudQueuedCount, {
                      count: active.queuedCount,
                    })}
                  </span>
                ) : null}
                {active.previewText ? (
                  <span className="hidden min-w-0 flex-1 truncate text-xs text-app-muted sm:inline">
                    {active.previewText}
                  </span>
                ) : null}
              </button>

              <div className="flex shrink-0 items-center gap-1">
                <Button
                  aria-label={
                    paused
                      ? t(chatMessages.resumeReadingAloud)
                      : t(chatMessages.pauseReadingAloud)
                  }
                  className="size-7 text-app-ink hover:bg-app-hover"
                  data-testid="read-aloud-pause-toggle"
                  onClick={togglePause}
                  size="compactIcon"
                  title={
                    paused
                      ? t(chatMessages.resumeReadingAloud)
                      : t(chatMessages.pauseReadingAloud)
                  }
                  tone="ghost"
                  type="button"
                >
                  <Icon icon={paused ? PlayIcon : PauseIcon} size={14} />
                </Button>
                <Button
                  aria-label={t(chatMessages.stopReadingAloud)}
                  className="size-7 text-app-muted hover:bg-app-hover hover:text-app-ink"
                  data-testid="read-aloud-stop"
                  onClick={stop}
                  size="compactIcon"
                  title={t(chatMessages.stopReadingAloudShortcut)}
                  tone="ghost"
                  type="button"
                >
                  <Icon icon={StopIcon} size={14} />
                </Button>
              </div>
            </div>

            {active.notice ? (
              <div
                className="mt-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-app-border/70 pt-1.5 text-[11px] text-app-muted"
                data-testid="read-aloud-fallback-notice"
                role="status"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-app-warning"
                  />
                  <span className="truncate">{active.notice}</span>
                </span>
                <Link
                  className="shrink-0 font-medium text-app-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                  to={voiceSettingsPath}
                >
                  {t(chatMessages.openVoiceSettings)}
                </Link>
              </div>
            ) : null}
          </section>
        ) : null}

        {!active && errorNotice ? (
          <ChatComposerNotice
            action={
              <Link
                className="shrink-0 text-xs font-medium text-app-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                to={voiceSettingsPath}
              >
                {t(chatMessages.openVoiceSettings)}
              </Link>
            }
            onDismiss={dismissErrorNotice}
            role="alert"
            tone="warning"
          >
            {errorNotice}
          </ChatComposerNotice>
        ) : null}
      </div>
    </div>
  );
}
