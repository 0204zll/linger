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
        "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-xs font-medium",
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
 * header render whenever `collapsible ?? enabled` is true so paused bindings
 * remain accessible; notices render in `notice` directly under the header.
 */
export function ChannelCard({
  children,
  collapsible,
  enabled,
  expanded,
  icon,
  notice,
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
  /** Whether the card body can be expanded; defaults to `enabled` so configured-but-paused bindings remain accessible. */
  collapsible?: boolean;
  enabled: boolean;
  expanded: boolean;
  icon: ReactNode;
  notice?: ReactNode;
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
  const canExpand = collapsible ?? enabled;
  const showBody = canExpand && expanded;

  const heading = (
    <>
      <span
        className={cn(
          "shrink-0 transition-opacity duration-150 motion-reduce:transition-none",
          !enabled && "opacity-65",
        )}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground">
          {title}
        </span>
        {subtitle ? (
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            {subtitle}
          </span>
        ) : null}
      </span>
    </>
  );

  return (
    <section aria-label={title} className="rounded-2xl bg-card shadow-outline">
      <div className="flex min-h-14 items-center gap-3 px-4 py-3">
        {canExpand ? (
          <button
            aria-controls={bodyId}
            aria-expanded={showBody}
            className="flex min-w-0 flex-1 items-center gap-3.5 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onToggleExpanded}
            type="button"
          >
            {heading}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-3.5">
            {heading}
          </div>
        )}

        {statusLabel ? (
          <ChannelStatusBadge
            label={statusLabel}
            pending={statusPending}
            tone={statusTone}
          />
        ) : null}

        <input
          aria-label={switchLabel}
          checked={enabled}
          className="agent-connector-switch"
          disabled={switchDisabled}
          onChange={onToggle}
          role="switch"
          type="checkbox"
        />

        {canExpand ? (
          <button
            aria-controls={bodyId}
            aria-expanded={showBody}
            aria-label={title}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onToggleExpanded}
            tabIndex={-1}
            type="button"
          >
            <Icon
              className={cn(
                "transition-transform duration-150 motion-reduce:transition-none",
                showBody ? "rotate-0" : "-rotate-90",
              )}
              icon={ArrowDown01Icon}
              size={14}
            />
          </button>
        ) : null}
      </div>

      {!showBody && notice ? (
        <div className="px-4 pb-3 before:mb-3 before:block before:h-px before:bg-border/60">
          {notice}
        </div>
      ) : null}

      <AutoHeight open={showBody}>
        <div
          className="flex flex-col gap-4 px-4 pb-4 before:block before:h-px before:bg-border/60"
          id={bodyId}
        >
          {showBody ? notice : null}
          {children}
        </div>
      </AutoHeight>
    </section>
  );
}
