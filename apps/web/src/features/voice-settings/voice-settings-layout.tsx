import { CloudIcon, ComputerIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import {
  segmentedItemClassName,
  segmentedTrackClassName,
} from "@/components/ui/segmented-tabs";
import { useT } from "@/i18n/use-translation";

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
      className={segmentedTrackClassName}
      role="radiogroup"
    >
      {options.map((option) => {
        const selected = option.id === value;
        return (
          <button
            aria-checked={selected}
            className={segmentedItemClassName(selected)}
            data-voice-source={option.id}
            disabled={disabled && !selected}
            key={option.id}
            onClick={() => onChange(option.id)}
            role="radio"
            type="button"
          >
            <Icon icon={option.icon} size={13} />
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
