import { useEffect, useState, type ReactNode } from "react";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

const MORPH_CLEANUP_MS = 340;

/**
 * In-place 320ms blur-morph text slot. Keeps the outgoing and incoming strings
 * stacked in a single `inline-grid` cell (`grid-area: 1 / 1`) so line height
 * never jumps while live tool actions relay in place. Applies `activity-morph-in`
 * on the outer grid item and `activity-shimmer` on an inner span so the 1.8s
 * shimmer sweep is never overridden by the blur-in animation.
 */
export function ActivityMorphText({
  className,
  morphKey,
  shimmer = false,
  text,
}: {
  className?: string;
  morphKey?: string;
  shimmer?: boolean;
  text: string;
}) {
  const [state, setState] = useState<{
    current: string;
    morphKey?: string;
    morphing: boolean;
    previous?: string;
    seq: number;
  }>({ current: text, morphKey, morphing: false, seq: 0 });

  if (text !== state.current) {
    const inPlace = morphKey !== undefined && morphKey === state.morphKey;
    setState(
      inPlace
        ? {
            ...state,
            current: text,
          }
        : {
            current: text,
            morphKey,
            morphing: true,
            previous: state.current,
            seq: state.seq + 1,
          },
    );
  } else if (morphKey !== state.morphKey) {
    setState({ ...state, morphKey });
  }

  useEffect(() => {
    if (!state.morphing && state.previous === undefined) return;
    const timer = window.setTimeout(() => {
      setState((current) =>
        !current.morphing && current.previous === undefined
          ? current
          : {
              current: current.current,
              morphKey: current.morphKey,
              morphing: false,
              seq: current.seq,
            },
      );
    }, MORPH_CLEANUP_MS);
    return () => window.clearTimeout(timer);
  }, [state.morphing, state.previous, state.seq]);

  return (
    <span
      className={cn(
        "activity-morph-stack min-w-0",
        morphKey !== undefined && "tabular-nums",
        className,
      )}
    >
      {state.previous !== undefined ? (
        <span
          aria-hidden="true"
          className="activity-morph-out truncate"
          key={`out:${state.seq}`}
        >
          {state.previous}
        </span>
      ) : null}
      <span
        className={cn(
          "block min-w-0 truncate",
          state.morphing && "activity-morph-in",
        )}
        key={`in:${state.seq}`}
      >
        <span className={cn(shimmer && "activity-shimmer")}>
          {state.current}
        </span>
      </span>
    </span>
  );
}

/**
 * Single live action row with a stationary unblurred 14px icon on the left
 * (cleanly swapped on frame 0 when the tool kind changes) and an in-place
 * 320ms blur-morphing text slot on the right.
 */
export function ActivityMorphLine({
  className,
  icon,
  liveLabel,
  messageDelivery = false,
  morphKey,
  shimmer = true,
  text,
}: {
  className?: string;
  icon: IconSvgElement;
  liveLabel?: string;
  messageDelivery?: boolean;
  morphKey?: string;
  shimmer?: boolean;
  text: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-[7px] py-0.5 text-[13.5px] leading-[21px] font-normal",
        messageDelivery ? "text-app-ink" : "text-app-activity-muted",
        className,
      )}
    >
      <span
        aria-label={liveLabel}
        className="inline-flex size-[15px] shrink-0 items-center justify-center"
        role={liveLabel ? "img" : undefined}
      >
        <Icon icon={icon} size={14} />
      </span>
      <ActivityMorphText
        morphKey={morphKey}
        shimmer={shimmer && !messageDelivery}
        text={text}
      />
    </span>
  );
}

/**
 * Silky 240ms CSS Grid Row accordion (`0fr -> 1fr`) that pushes sibling content
 * smoothly without jarring height snaps. Closed bodies are marked `inert` and
 * `aria-hidden` so keyboard focus skips collapsed controls.
 */
export function ActivityAccordion({
  children,
  className,
  id,
  open,
}: {
  children: ReactNode;
  className?: string;
  id?: string;
  open: boolean;
}) {
  return (
    <div
      className={cn("activity-accordion", className)}
      data-open={open ? "true" : "false"}
      id={id}
    >
      <div
        aria-hidden={!open || undefined}
        className="activity-accordion-inner"
        inert={!open || undefined}
      >
        {children}
      </div>
    </div>
  );
}
