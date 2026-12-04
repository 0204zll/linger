import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  speechModelFeatureLabel,
  speechModelFeatureTone,
} from "./voice-speech-copy";

const featureTones = {
  accuracy: "bg-app-model-accuracy-surface text-app-model-accuracy-text",
  efficiency: "bg-app-model-efficiency-surface text-app-model-efficiency-text",
  multilingual:
    "bg-app-model-multilingual-surface text-app-model-multilingual-text",
};

export function VoiceModelFeatureBadge({
  modelId,
}: {
  readonly modelId: string;
}) {
  const t = useT();
  const tone = speechModelFeatureTone(modelId);
  if (!tone) return null;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] leading-4 font-semibold",
        featureTones[tone],
      )}
    >
      {speechModelFeatureLabel({ id: modelId }, t)}
    </span>
  );
}
