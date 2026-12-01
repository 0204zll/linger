import { type QueryClient, queryOptions } from "@tanstack/react-query";

import {
  publishSpeechConfigChanged,
  publishVoiceMediaPolicy,
} from "@/features/rooms/voice-control/use-voice-media-policy";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalSpeechActionRequest,
  TeamHubLocalTtsActionRequest,
  TeamHubLocalTtsSynthesizeRequest,
  TeamHubUpdateVoiceSettingsRequest,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";

const voiceSettingsPath = "/v0/tenants/{tenantId}/voice-settings";
const localSpeechPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech";
const localSpeechActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions";
const localTtsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts";
const localTtsActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions";
const localTtsSynthesizePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/synthesize";

export const DEFAULT_VOICE_SETTINGS: TeamHubVoiceSettings = {
  keep_loaded_seconds: 900,
  language: "auto",
  silence_timeout_seconds: 0,
  speech_provider: "auto",
  tts_auto_read_reply: false,
  tts_coexist_policy: "yield_to_llm",
  tts_engine: "local",
  tts_show_read_button: true,
  tts_speed: 1,
  tts_volume: 100,
  use_gpu: true,
};

export type SpeechInventoryComputer = TeamHubLocalComputerPage["items"][number];

export interface ResolveSpeechComputerInput {
  computers: readonly SpeechInventoryComputer[];
  configuredComputerId?: string | null;
  desktopComputerId?: string | null;
  selectedComputerId?: string | null;
}

/**
 * Picks the target Computer for local speech using consistent online-preferred
 * rules across Settings → Voice and the voice quick-setup dialog:
 * 1. Explicit picker selection (when present in inventory)
 * 2. Online Computer: configured -> desktop -> first online
 * 3. Offline fallback (configured -> desktop -> first) only when none are online
 */
export function resolveSpeechComputer({
  computers,
  configuredComputerId,
  desktopComputerId,
  selectedComputerId,
}: ResolveSpeechComputerInput): SpeechInventoryComputer | undefined {
  if (selectedComputerId) {
    const selected = computers.find(
      (item) => item.computer_id === selectedComputerId,
    );
    if (selected) return selected;
  }
  const online = computers.filter((item) => item.status === "online");
  if (online.length > 0) {
    if (configuredComputerId) {
      const configured = online.find(
        (item) => item.computer_id === configuredComputerId,
      );
      if (configured) return configured;
    }
    if (desktopComputerId) {
      const desktop = online.find(
        (item) => item.computer_id === desktopComputerId,
      );
      if (desktop) return desktop;
    }
    return online[0];
  }
  if (configuredComputerId) {
    const configured = computers.find(
      (item) => item.computer_id === configuredComputerId,
    );
    if (configured) return configured;
  }
  if (desktopComputerId) {
    const desktop = computers.find(
      (item) => item.computer_id === desktopComputerId,
    );
    if (desktop) return desktop;
  }
  return computers[0];
}

export function voiceSettingsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "voice-settings"] as const;
}

export function tenantLocalSpeechQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-speech"] as const;
}

export function localSpeechQueryKey(tenantId: string, computerId: string) {
  return [...tenantLocalSpeechQueryKey(tenantId), computerId] as const;
}

export function localSpeechActionMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-speech-action", computerId] as const;
}

export function tenantLocalTtsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-tts"] as const;
}

export function localTtsQueryKey(tenantId: string, computerId: string) {
  return [...tenantLocalTtsQueryKey(tenantId), computerId] as const;
}

export function localTtsActionMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-tts-action", computerId] as const;
}

export function voiceSettingsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(voiceSettingsPath, {
          params: { path: { tenantId } },
          signal,
        }),
      ),
    queryKey: voiceSettingsQueryKey(tenantId),
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 30_000,
  });
}

export async function updateVoiceSettings(
  client: TeamHubClient,
  tenantId: string,
  body: TeamHubUpdateVoiceSettingsRequest,
) {
  const updated = await teamHubData(
    client.api.PUT(voiceSettingsPath, {
      body,
      params: { path: { tenantId } },
    }),
  );
  if (
    body.speech_provider !== undefined ||
    body.local_computer_id !== undefined ||
    body.local_model_id !== undefined ||
    body.language !== undefined ||
    body.use_gpu !== undefined
  ) {
    publishSpeechConfigChanged(tenantId);
  }
  return updated;
}

export function localSpeechQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localSpeechPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localSpeechQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function refreshLocalComputerSpeech(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return teamHubData(
    client.api.POST(localSpeechPath, {
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function actOnLocalComputerSpeech(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: TeamHubLocalSpeechActionRequest,
) {
  return teamHubData(
    client.api.POST(localSpeechActionPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function localTtsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localTtsPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localTtsQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function refreshLocalComputerTts(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return teamHubData(
    client.api.POST(localTtsPath, {
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function actOnLocalComputerTts(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: TeamHubLocalTtsActionRequest,
) {
  return teamHubData(
    client.api.POST(localTtsActionPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function synthesizeLocalComputerTts(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: TeamHubLocalTtsSynthesizeRequest,
  signal?: AbortSignal,
) {
  return teamHubData(
    client.api.POST(localTtsSynthesizePath, {
      body,
      params: { path: { computerId, tenantId } },
      signal,
    }),
  );
}

/**
 * Forwards persisted TTS settings to an online Computer's local TTS runtime.
 * Transport errors are ignored because the Computer reconciles from settings.
 */
export async function configureLocalComputerTts(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  settings: TeamHubVoiceSettings,
  overrides?: {
    modelId?: string;
    voice?: string;
  },
) {
  const resolvedModelId = overrides?.modelId ?? settings.tts_model_id;
  const resolvedVoice = overrides?.voice ?? settings.tts_voice;
  const keepLoadedSeconds =
    settings.tts_coexist_policy === "keep_both" ? 900 : 600;
  const useGpu =
    settings.tts_coexist_policy === "unload_chat" ? true : settings.use_gpu;
  await actOnLocalComputerTts(client, tenantId, computerId, {
    action: "configure",
    keep_loaded_seconds: keepLoadedSeconds,
    language: settings.language,
    ...(resolvedModelId ? { model_id: resolvedModelId } : {}),
    response_format: "wav",
    speed: settings.tts_speed ?? DEFAULT_VOICE_SETTINGS.tts_speed,
    use_gpu: useGpu,
    ...(resolvedVoice ? { voice: resolvedVoice } : {}),
  }).catch(() => undefined);
}

/**
 * Forwards persisted voice settings to an online Computer's local speech
 * runtime. Transport errors are ignored because the Computer reconciles from
 * TeamHub settings on reconnect.
 */
export async function configureLocalComputerSpeech(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  settings: TeamHubVoiceSettings,
  modelId?: string,
) {
  const resolvedModelId = modelId ?? settings.local_model_id;
  await actOnLocalComputerSpeech(client, tenantId, computerId, {
    action: "configure",
    keep_loaded_seconds: DEFAULT_VOICE_SETTINGS.keep_loaded_seconds,
    language: settings.language,
    ...(resolvedModelId ? { model_id: resolvedModelId } : {}),
    use_gpu: settings.use_gpu,
  }).catch(() => undefined);
}

/**
 * Persists a local speech model as active, forwards the runtime configure
 * action to the target Computer, triggers a non-blocking background prewarm
 * (`load`) so the sidecar and weights initialize before the first recording,
 * updates the shared React Query settings cache, and refreshes the workspace
 * VoiceMediaPolicy.
 */
export async function activateLocalSpeechModel(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  modelId: string,
  queryClient?: QueryClient,
) {
  const settings = await updateVoiceSettings(client, tenantId, {
    local_computer_id: computerId,
    local_model_id: modelId,
    speech_provider: "local",
  });
  queryClient?.setQueryData(voiceSettingsQueryKey(tenantId), settings);
  await configureLocalComputerSpeech(
    client,
    tenantId,
    computerId,
    settings,
    modelId,
  );
  // Best-effort non-blocking prewarm so first-time runtime setup and weight
  // loading happen before the user presses record.
  void actOnLocalComputerSpeech(client, tenantId, computerId, {
    action: "load",
    model_id: modelId,
    use_gpu: settings.use_gpu,
  }).catch(() => undefined);
  const policy = await refreshVoiceMediaPolicy(client, tenantId);
  return { policy, settings };
}

/**
 * Reads the latest VoiceMediaPolicy and broadcasts it to every in-tab
 * subscriber so Voice Mode, Pocket Notes, and Meeting Recording reflect
 * local/cloud speech changes immediately.
 */
export async function refreshVoiceMediaPolicy(
  client: TeamHubClient,
  tenantId: string,
) {
  const policy = await teamHubData(
    client.api.GET("/v0/tenants/{tenantId}/voice-media-policy", {
      params: { path: { tenantId } },
    }),
  ).catch(() => undefined);
  if (policy) publishVoiceMediaPolicy(tenantId, policy);
  return policy;
}
