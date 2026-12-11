import type { KeyboardEvent, ReactElement, ReactNode } from "react";

import { cn } from "@/lib/cn";

export interface SegmentedTab<K extends string> {
  id: K;
  label: ReactNode;
  /** Wraps the tab, for example in a hint, without changing its behaviour. */
  wrap?: (tab: ReactElement) => ReactNode;
}

/** The muted track of a segmented control, shared by tabs and radio switches. */
export const segmentedTrackClassName =
  "inline-flex w-fit max-w-full items-center gap-0.5 self-start rounded-lg bg-muted p-0.5";

/** One segment; the selected one is raised and nothing else about it changes, so labels never move. */
export function segmentedItemClassName(selected: boolean) {
  return cn(
    "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed motion-reduce:transition-none",
    selected
      ? "bg-card text-foreground shadow-sm"
      : "text-muted-foreground hover:text-foreground",
  );
}

/**
 * A few views of one surface as a segmented control: a muted track with the
 * selected tab raised. Left and Right move between tabs, as a tablist does.
 */
export function SegmentedTabs<K extends string>({
  className,
  disabled = false,
  items,
  label,
  marked,
  onChange,
  value,
}: {
  className?: string;
  disabled?: boolean;
  items: readonly SegmentedTab<K>[];
  label: string;
  /**
   * The tab marked with a green dot, such as the source in use. While a tab is
   * marked every tab keeps room for the dot, so moving the mark never resizes
   * the tabs.
   */
  marked?: { id?: K; label: string };
  onChange: (id: K) => void;
  value: K;
}) {
  function handleKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (disabled) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const step = event.key === "ArrowRight" ? 1 : -1;
    const nextIndex = (index + step + items.length) % items.length;
    const next = items[nextIndex];
    if (!next) return;
    onChange(next.id);
    const tabs = event.currentTarget
      .closest('[role="tablist"]')
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[nextIndex]?.focus();
  }

  // A mark on no listed tab (a source this control does not offer) reserves nothing.
  const markedId = items.some((item) => item.id === marked?.id)
    ? marked?.id
    : undefined;

  return (
    <div
      aria-label={label}
      className={cn(segmentedTrackClassName, className)}
      role="tablist"
    >
      {items.map((item, index) => {
        const selected = item.id === value;
        const tab = (
          <button
            aria-selected={selected}
            className={segmentedItemClassName(selected)}
            disabled={disabled}
            onClick={() => {
              if (disabled) return;
              onChange(item.id);
            }}
            onKeyDown={(event) => handleKeyDown(event, index)}
            role="tab"
            tabIndex={selected ? 0 : -1}
            type="button"
          >
            {marked && markedId ? (
              <span
                aria-hidden={item.id === markedId ? undefined : true}
                aria-label={item.id === markedId ? marked.label : undefined}
                className={cn(
                  "size-1.5 rounded-full bg-app-success",
                  item.id !== markedId && "invisible",
                )}
                role="img"
              />
            ) : null}
            {item.label}
          </button>
        );
        return (
          <span className="inline-flex shrink-0" key={item.id}>
            {item.wrap ? item.wrap(tab) : tab}
          </span>
        );
      })}
    </div>
  );
}
