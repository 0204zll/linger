import type { ReactNode } from "react";

/**
 * The rarely used actions of an Agent or Room panel, such as leaving or
 * removing it. They sit quietly at the bottom of the panel as text buttons
 * rather than as cards that compete with the settings above.
 */
export function PanelFooterActions({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div
      aria-label={label}
      className="sticky bottom-0 z-10 mt-auto flex shrink-0 flex-wrap items-center justify-center gap-2 border-t border-foreground/[0.07] bg-card px-3.5 py-2.5"
      role="group"
    >
      {children}
    </div>
  );
}

export function PanelFooterAction({
  children,
  danger = false,
  onClick,
  "data-voice-risk": voiceRisk,
}: {
  children: ReactNode;
  danger?: boolean;
  onClick: () => void;
  "data-voice-risk"?: "never";
}) {
  return (
    <button
      className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        danger
          ? "font-medium text-destructive hover:bg-destructive/[0.065]"
          : "font-normal text-muted-foreground hover:bg-foreground/[0.055] hover:text-foreground"
      }`}
      data-voice-risk={voiceRisk}
      onClick={onClick}
      type="button"
    >
      {children}
    </button>
  );
}
