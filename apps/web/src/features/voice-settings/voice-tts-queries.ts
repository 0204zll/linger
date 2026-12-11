import { type QueryClient, queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubLocalTtsActionRequest,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsSynthesizeRequest,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";

import {
  DEFAULT_VOICE_SETTINGS,
  localTtsQueryKey,
  refreshVoiceMediaPolicy,
  updateVoiceSettings,
  voiceSettingsQueryKey,
} from "./voice-settings-queries";
import { sortLocalTtsVoices } from "./voice-tts-copy";

const localTtsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts";
const localTtsActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions";
const localTtsSynthesizePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/synthesize";

const LOCAL_TTS_VOICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const PREFERRED_LOCAL_TTS_MODEL_ID = "moss-tts-nano-100m";

/** Orders local TTS models consistently across Settings and quick setup, placing MOSS first. */
export function sortLocalTtsModels(
  models: readonly TeamHubLocalTtsModel[],
): TeamHubLocalTtsModel[] {
  return [...models].sort(
    (left, right) =>
      Number(right.id === PREFERRED_LOCAL_TTS_MODEL_ID) -
      Number(left.id === PREFERRED_LOCAL_TTS_MODEL_ID),
  );
}

export function isValidLocalTtsVoiceId(
  voice: string | null | undefined,
): voice is string {
  return typeof voice === "string" && LOCAL_TTS_VOICE_ID_PATTERN.test(voice);
}

export function localTtsActionMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-tts-action", computerId] as const;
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
  const candidateVoice = overrides?.voice ?? settings.tts_voice;
  const resolvedVoice = isValidLocalTtsVoiceId(candidateVoice)
    ? candidateVoice
    : undefined;
  const keepLoadedSeconds =
    settings.tts_coexist_policy === "keep_both" ? 900 : 600;
  await actOnLocalComputerTts(client, tenantId, computerId, {
    action: "configure",
    keep_loaded_seconds: keepLoadedSeconds,
    ...(resolvedModelId ? { model_id: resolvedModelId } : {}),
    response_format: "wav",
    speed: settings.tts_speed ?? DEFAULT_VOICE_SETTINGS.tts_speed,
    use_gpu: settings.use_gpu,
    ...(resolvedVoice ? { voice: resolvedVoice } : {}),
  }).catch(() => undefined);
}

/**
 * Persists a local TTS model as active, forwards the runtime configure action
 * to the target Computer, updates the shared React Query settings cache, and
 * refreshes the workspace VoiceMediaPolicy.
 */
export async function activateLocalTtsModel(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  model: Pick<TeamHubLocalTtsModel, "default_voice" | "id" | "voices">,
  queryClient?: QueryClient,
) {
  const nextVoice =
    sortLocalTtsVoices(model.voices ?? [])[0]?.id ??
    model.default_voice ??
    null;
  const settings = await updateVoiceSettings(client, tenantId, {
    local_computer_id: computerId,
    tts_engine: "local",
    tts_model_id: model.id,
    tts_voice: nextVoice,
  });
  queryClient?.setQueryData(voiceSettingsQueryKey(tenantId), settings);
  await configureLocalComputerTts(client, tenantId, computerId, settings, {
    modelId: model.id,
    voice: nextVoice ?? undefined,
  });
  const policy = await refreshVoiceMediaPolicy(client, tenantId);
  return { policy, settings };
}
