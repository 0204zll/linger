import { ArrowRight01Icon, Tick02Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { VoiceModelFeatureBadge } from "./voice-model-feature-badge";
import { voiceSettingsMessages as m } from "./voice-settings.messages";

export const voiceModelSelectClassName =
  "w-full rounded-lg border-border/80! bg-card! shadow-none focus-visible:border-app-model-accuracy-text/40! focus-visible:shadow-[0_0_0_2px_var(--app-model-accuracy-surface)]! aria-expanded:border-app-model-accuracy-text/40! aria-expanded:shadow-[0_0_0_2px_var(--app-model-accuracy-surface)]!";

export const voiceModelPopupClassName =
  "rounded-xl! border border-border/80 p-1.5! shadow-lg! [&_.dropdown-option]:min-h-11! [&_.dropdown-option]:rounded-lg! [&_.dropdown-option]:px-3! [&_.dropdown-option-label]:max-w-none! [&_.dropdown-option-label]:flex-1";

export function VoiceModelOption({
  detail,
  modelId,
  name,
  selected,
  setup = false,
}: {
  readonly detail?: string;
  readonly modelId?: string;
  readonly name: string;
  readonly selected: boolean;
  readonly setup?: boolean;
}) {
  const t = useT();
  return (
    <span className="flex min-w-56 items-center gap-2">
      <span
        className={cn("min-w-0 flex-1 truncate", selected && "font-medium")}
      >
        {name}
      </span>{" "}
      {modelId ? <VoiceModelFeatureBadge modelId={modelId} /> : null}
      {setup || detail ? (
        <span className="shrink-0 text-xs text-muted-foreground">
          {setup ? t(m.modelActionSetUp) : detail}
        </span>
      ) : null}
      <span
        aria-hidden
        className="inline-flex size-4 shrink-0 items-center justify-center"
      >
        {setup ? (
          <Icon
            className="text-muted-foreground"
            icon={ArrowRight01Icon}
            size={14}
          />
        ) : selected ? (
          <Icon
            className="text-app-model-accuracy-text"
            icon={Tick02Icon}
            size={15}
          />
        ) : null}
      </span>
    </span>
  );
}
