import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { useT } from "@/i18n/use-translation";

import { voiceSettingsMessages as m } from "./voice-settings.messages";

/** Where voice runs: cloud providers, or models on the Human's Computer. */
export type VoiceSource = "cloud" | "local";

/**
 * Shared Local / Cloud segmented tabs matching Settings › Models'
 * ModelSourceTabs. The tabs only change the view; the dot marks the source
 * in use.
 */
export function VoiceSourceSwitch({
  active,
  disabled = false,
  onChange,
  value,
}: {
  active?: VoiceSource;
  disabled?: boolean;
  onChange: (next: VoiceSource) => void;
  value: VoiceSource;
}) {
  const t = useT();
  const options: readonly {
    id: VoiceSource;
    label: string;
  }[] = [
    { id: "local", label: t(m.sourceLocal) },
    { id: "cloud", label: t(m.sourceCloud) },
  ];
  return (
    <SegmentedTabs
      disabled={disabled}
      items={options.map((option) => ({
        id: option.id,
        label: option.label,
        wrap: (tab) => (
          <span className="inline-flex" data-voice-source={option.id}>
            {tab}
          </span>
        ),
      }))}
      label={t(m.voiceModeLabel)}
      marked={{ id: active, label: t(m.statusInUse) }}
      onChange={onChange}
      value={value}
    />
  );
}
