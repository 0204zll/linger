import type { TeamHubVoiceProvider } from "@/features/teamhub/teamhub-types";

import sonioxLogo from "./logos/soniox.svg";
import xaiLogo from "./logos/xai.svg";
import openaiLogo from "@/features/local-models/logos/openai.svg";

// Kept apart from voice-provider-keys.ts so Room voice setup dialogs do not
// bundle the provider logo SVGs into the initial Room graph.
const logos: Record<TeamHubVoiceProvider, string> = {
  soniox: sonioxLogo,
  xai: xaiLogo,
  openai: openaiLogo,
};

/** The bundled logo of a cloud voice provider. */
export function voiceProviderLogo(provider: TeamHubVoiceProvider): string {
  return logos[provider];
}
