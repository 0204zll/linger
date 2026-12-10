import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

import { Hint } from "./computer-hint";

/** The building blocks the Computers list and detail share. */

export function StatusDot({
  tone,
}: {
  tone: "neutral" | "success" | "warning";
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        tone === "success"
          ? "bg-app-success"
          : tone === "warning"
            ? "bg-app-warning"
            : "bg-muted-foreground/50",
      )}
    />
  );
}

/** A clean settings list row: a quiet icon tile, title, subtitle, and optional action. */
export function ComputerRow({
  action,
  dimmed = false,
  hint,
  mark,
  onClick,
  showChevron,
  subtitle,
  title,
}: {
  action?: ReactNode;
  dimmed?: boolean;
  hint?: string;
  mark: ReactNode;
  onClick?: () => void;
  /** Forces a trailing chevron beside custom actions on navigable rows. */
  showChevron?: boolean;
  subtitle: ReactNode;
  title: ReactNode;
}) {
  const body = (
    <>
      <span
        className={cn("relative shrink-0", dimmed && "opacity-50 grayscale")}
      >
        {mark}
      </span>
      <span className="min-w-0 flex-1 text-left">
        <span
          className={cn(
            "block truncate text-sm font-medium",
            dimmed ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {title}
        </span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
          {subtitle}
        </span>
      </span>
    </>
  );
  const trailingChevron = (
    <Icon
      className="shrink-0 text-muted-foreground/45 transition-transform duration-150 group-hover/row:translate-x-0.5 group-hover/row:text-muted-foreground motion-reduce:transition-none"
      icon={ArrowRight01Icon}
      size={15}
    />
  );
  const row = onClick ? (
    <button
      className="group/row flex min-h-14 w-full items-center gap-3.5 px-4 py-3 transition-colors duration-150 hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
      onClick={onClick}
      type="button"
    >
      {body}
      {action}
      {showChevron || !action ? trailingChevron : null}
    </button>
  ) : (
    <div className="flex min-h-14 w-full items-center gap-3.5 px-4 py-3">
      {body}
      {action}
    </div>
  );
  return hint ? (
    <Hint align="start" fullWidth placement="top" text={hint}>
      {row}
    </Hint>
  ) : (
    row
  );
}

const rowMarkTones = {
  card: "bg-card text-foreground shadow-outline",
  neutral: "bg-muted/55 text-foreground/65",
} as const;

export type RowMarkTone = keyof typeof rowMarkTones;

export function RowMark({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: RowMarkTone;
}) {
  return (
    <span
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-lg",
        rowMarkTones[tone],
      )}
    >
      {children}
    </span>
  );
}
