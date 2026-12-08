import { CloudIcon, ComputerIcon } from "@hugeicons/core-free-icons";
import { type ReactNode, useId } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { voiceSettingsMessages as m } from "./voice-settings.messages";

/** Where voice runs: cloud providers, or models on the Human's Computer. */
export type VoiceSource = "cloud" | "local";

/** Shared Cloud / Local pill toggle used by Settings → Voice and quick voice setup. */
export function VoiceSourceSwitch({
  disabled,
  onChange,
  value,
}: {
  disabled: boolean;
  onChange: (next: VoiceSource) => void;
  value: VoiceSource;
}) {
  const t = useT();
  const options: readonly {
    icon: typeof CloudIcon;
    id: VoiceSource;
    label: string;
  }[] = [
    { icon: CloudIcon, id: "cloud", label: t(m.sourceCloud) },
    { icon: ComputerIcon, id: "local", label: t(m.sourceLocal) },
  ];
  return (
    <div
      aria-label={t(m.voiceModeLabel)}
      className="inline-flex items-center gap-0.5 rounded-full bg-muted p-0.5"
      role="radiogroup"
    >
      {options.map((option) => {
        const selected = option.id === value;
        return (
          <button
            aria-checked={selected}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed motion-reduce:transition-none",
              selected
                ? "bg-primary text-primary-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
            data-voice-source={option.id}
            disabled={disabled && !selected}
            key={option.id}
            onClick={() => onChange(option.id)}
            role="radio"
            type="button"
          >
            <Icon icon={option.icon} size={14} />
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

// Shared building blocks so every block on Settings → Voice reads the same:
// a plain heading over white cards whose rows put a label left of its control.

export function SettingsSection({
  children,
  title,
}: {
  children: ReactNode;
  title: string;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="space-y-2.5">
      <h2 className="px-1 text-sm font-medium text-foreground" id={headingId}>
        {title}
      </h2>
      {children}
    </section>
  );
}

export function SettingsCard({ children }: { children: ReactNode }) {
  return (
    <div className="divide-y divide-border/50 rounded-2xl bg-card shadow-sm">
      {children}
    </div>
  );
}

export function SettingRow({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <p className="min-w-0 flex-1 text-sm font-medium text-foreground">
        {label}
      </p>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}
