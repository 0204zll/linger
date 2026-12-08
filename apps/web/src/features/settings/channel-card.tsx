import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useId, type ReactNode } from "react";

import { AutoHeight } from "@/components/ui/auto-height";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

export type ChannelStatusTone =
  | "danger"
  | "info"
  | "neutral"
  | "success"
  | "warning";

export function ChannelStatusBadge({
  label,
  pending = false,
  tone = "neutral",
}: {
  label: string;
  pending?: boolean;
  tone?: ChannelStatusTone;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium",
        tone === "success"
          ? "bg-[var(--app-status-success-surface)] text-app-success"
          : tone === "warning"
            ? "bg-[var(--app-status-warning-surface)] text-app-warning"
            : tone === "danger"
              ? "bg-[var(--app-status-danger-surface)] text-app-danger"
              : "bg-muted text-muted-foreground",
      )}
      role="status"
    >
      {pending ? (
        <span className="town-shimmer-text">{label}</span>
      ) : (
        <>
          <span
            aria-hidden
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              tone === "success"
                ? "bg-app-success"
                : tone === "warning"
                  ? "bg-app-warning"
                  : tone === "danger"
                    ? "bg-destructive"
                    : "bg-muted-foreground/50",
            )}
          />
          {label}
        </>
      )}
    </span>
  );
}

/**
 * Shared collapsible card shell for every IM channel on Settings › Channels
 * (WeChat, iMessage, and future channels). The expand chevron and clickable
 * header only appear when the channel switch is enabled; errors that occur
 * while collapsed or off render in `collapsedNotice` directly below the header.
 */
export function ChannelCard({
  children,
  collapsedNotice,
  enabled,
  expanded,
  icon,
  onToggle,
  onToggleExpanded,
  statusLabel,
  statusPending = false,
  statusTone = "neutral",
  subtitle,
  switchDisabled = false,
  switchLabel,
  title,
}: {
  children?: ReactNode;
  collapsedNotice?: ReactNode;
  enabled: boolean;
  expanded: boolean;
  icon: ReactNode;
  onToggle: () => void;
  onToggleExpanded: () => void;
  statusLabel?: string;
  statusPending?: boolean;
  statusTone?: ChannelStatusTone;
  subtitle?: string;
  switchDisabled?: boolean;
  switchLabel: string;
  title: string;
}) {
  const bodyId = useId();
  const showBody = enabled && expanded;

  const heading = (
    <>
      {icon}
      <div className="min-w-0">
        <span className="block truncate text-[15px] font-medium text-foreground">
          {title}
        </span>
        {subtitle ? (
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            {subtitle}
          </span>
        ) : null}
      </div>
    </>
  );

  return (
    <section
      aria-label={title}
      className="overflow-hidden rounded-2xl border border-border/70 bg-card/60"
    >
      <div className="flex min-h-[68px] items-center justify-between gap-4 px-5 py-3.5">
        {enabled ? (
          <button
            aria-controls={bodyId}
            aria-expanded={showBody}
            className="-mx-2 -my-1.5 flex min-w-0 flex-1 items-center gap-3.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onToggleExpanded}
            type="button"
          >
            {heading}
          </button>
        ) : (
          <div className="-mx-2 -my-1.5 flex min-w-0 flex-1 items-center gap-3.5 px-2 py-1.5 text-left">
            {heading}
          </div>
        )}

        <div className="flex shrink-0 items-center gap-2.5">
          {statusLabel ? (
            <ChannelStatusBadge
              label={statusLabel}
              pending={statusPending}
              tone={statusTone}
            />
          ) : null}

          <button
            aria-checked={enabled}
            aria-label={switchLabel}
            className={cn(
              "relative inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
              enabled ? "bg-foreground" : "bg-muted-foreground/25",
            )}
            disabled={switchDisabled}
            onClick={onToggle}
            role="switch"
            type="button"
          >
            <span
              aria-hidden
              className={cn(
                "block size-5 rounded-full bg-background shadow-sm transition-transform",
                enabled ? "translate-x-4" : "translate-x-0",
              )}
            />
          </button>

          {enabled ? (
            <button
              aria-controls={bodyId}
              aria-expanded={showBody}
              aria-label={title}
              className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={onToggleExpanded}
              type="button"
            >
              <Icon
                className={cn(
                  "transition-transform duration-200",
                  showBody && "rotate-180",
                )}
                icon={ArrowDown01Icon}
                size={15}
              />
            </button>
          ) : null}
        </div>
      </div>

      {!showBody && collapsedNotice ? (
        <div className="px-5 pb-4">{collapsedNotice}</div>
      ) : null}

      <AutoHeight open={showBody}>
        <div className="border-t border-border/60 px-5 pb-5 pt-4" id={bodyId}>
          {children}
        </div>
      </AutoHeight>
    </section>
  );
}
