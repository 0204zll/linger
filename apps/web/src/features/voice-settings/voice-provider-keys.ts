import { voiceKeyMessages as m } from "@/features/rooms/voice-control/voice-key.messages";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { TeamHubVoiceProvider } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

// Where TeamHub keeps saved keys; a server without it can only read keys
// from its environment.
export const VOICE_KEY_STORAGE_VARIABLE = "TEAMHUB_SECRET_ENCRYPTION_KEY";

export interface VoiceProviderDetails {
  readonly environmentVariable: string;
  readonly href: string;
  readonly name: string;
  readonly purpose: Message<string>;
}

export const VOICE_PROVIDER_DETAILS: Readonly<
  Record<TeamHubVoiceProvider, VoiceProviderDetails>
> = {
  soniox: {
    environmentVariable: "SONIOX_API_KEY",
    href: "https://console.soniox.com/",
    name: "Soniox",
    purpose: m.sonioxPurpose,
  },
  openai: {
    environmentVariable: "OPENAI_LIVE_API_KEY",
    href: "https://platform.openai.com/api-keys",
    name: "OpenAI",
    purpose: m.openaiPurpose,
  },
  xai: {
    environmentVariable: "XAI_API_KEY",
    href: "https://console.x.ai/",
    name: "xAI",
    purpose: m.livePurpose,
  },
};

export function voiceProviderSettingsPath(
  tenantId: string,
  provider: TeamHubVoiceProvider,
): string {
  return `/t/${encodeURIComponent(tenantId)}/settings/voice?provider=${provider}`;
}

export function describeVoiceProviderSaveError(
  error: Error,
  provider: TeamHubVoiceProvider,
  t: Translate,
): string {
  const { environmentVariable, name } = VOICE_PROVIDER_DETAILS[provider];
  switch (error instanceof TeamHubError ? error.code : undefined) {
    case "INVALID_REQUEST":
      return t(m.invalidKey);
    case "VOICE_KEY_REJECTED":
      return t(m.keyRejected, { provider: name });
    case "VOICE_KEY_NO_BALANCE":
      return t(m.noBalance, { provider: name });
    case "VOICE_KEY_NO_REALTIME_PERMISSION":
      return t(m.noRealtimePermission, { provider: name });
    case "VOICE_KEY_FROM_ENVIRONMENT":
      return t(m.keyFromEnvironment, {
        provider: name,
        variable: environmentVariable,
      });
    case "VOICE_KEY_STORAGE_UNAVAILABLE":
      return t(m.storageUnavailable, {
        storageVariable: VOICE_KEY_STORAGE_VARIABLE,
      });
    case "VOICE_PROVIDER_RATE_LIMITED":
      return t(m.rateLimited, { provider: name });
    case "VOICE_PROVIDER_UNAVAILABLE":
      return t(m.providerUnreachable, { provider: name });
    case "VOICE_MEDIA_OFF":
      return t(m.voiceOff);
    default:
      return t(m.saveFailed);
  }
}
