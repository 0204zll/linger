import { useEffect, useState } from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";

type VoiceMediaPolicyListener = (
  tenantId: string,
  policy: TeamHubVoiceMediaPolicy,
) => void;
const policyListeners = new Set<VoiceMediaPolicyListener>();

/**
 * Hands a freshly read policy to every reader in this tab, so a key saved here
 * turns voice on without each reader polling. Other tabs see it on their next
 * read.
 */
export function publishVoiceMediaPolicy(
  tenantId: string,
  policy: TeamHubVoiceMediaPolicy,
) {
  for (const listener of policyListeners) listener(tenantId, policy);
}

export function subscribeVoiceMediaPolicy(listener: VoiceMediaPolicyListener) {
  policyListeners.add(listener);
  return () => {
    policyListeners.delete(listener);
  };
}

type SpeechConfigChangedListener = (tenantId: string) => void;
const speechConfigListeners = new Set<SpeechConfigChangedListener>();

/**
 * Notifies active in-tab voice controllers when the caller switches speech
 * provider, local model, language, or GPU settings so an idle VoiceSession
 * closes and reopens with the updated speech configuration.
 */
export function publishSpeechConfigChanged(tenantId: string) {
  for (const listener of speechConfigListeners) listener(tenantId);
}

export function subscribeSpeechConfigChanged(
  listener: SpeechConfigChangedListener,
) {
  speechConfigListeners.add(listener);
  return () => {
    speechConfigListeners.delete(listener);
  };
}

// The policy follows its Tenant's Computers and their local speech/TTS reports:
// a Computer that reconnects or downloads a local TTS model updates availability.
const policyResources = new Set(["computers", "local-speech", "local-tts"]);

/** Whether an event-stream signal can change `tenantId`'s voice policy. */
export function changesVoicePolicy(
  signal: TeamHubEventSignal,
  tenantId: string,
) {
  if (signal.type === "stream.resync") return true;
  return (
    signal.type === "resource.invalidated" &&
    signal.hint.tenant_id === tenantId &&
    policyResources.has(signal.hint.resource)
  );
}

/**
 * The Voice media policy of `tenantId`, undefined until it answers for this
 * Space. `voice_media_supported` is Soniox transcription (meetings, dictation
 * and Voice Mode dictation); `live_supported` is xAI Live, which turns Voice
 * Mode into a live conversation on its own.
 */
export function useVoiceMediaPolicy(
  tenantId: string,
  enabled = true,
): TeamHubVoiceMediaPolicy | undefined {
  const runtime = useOptionalTeamHubRuntime();
  const [answer, setAnswer] = useState<{
    policy: TeamHubVoiceMediaPolicy;
    tenantId: string;
  }>();
  useEffect(() => {
    if (!runtime || !enabled) return;
    const abort = new AbortController();
    const unsubscribe = subscribeVoiceMediaPolicy((published, policy) => {
      if (published === tenantId) setAnswer({ policy, tenantId });
    });
    const read = () =>
      void teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/voice-media-policy", {
          params: { path: { tenantId } },
          signal: abort.signal,
        }),
      ).then(
        (policy) => {
          if (!abort.signal.aborted) setAnswer({ policy, tenantId });
        },
        () => undefined,
      );
    read();
    const unsubscribeSignals = runtime.events.subscribeSignals((signal) => {
      if (changesVoicePolicy(signal, tenantId)) read();
    });
    return () => {
      abort.abort();
      unsubscribe();
      unsubscribeSignals();
    };
  }, [enabled, runtime, tenantId]);
  return answer?.tenantId === tenantId ? answer.policy : undefined;
}
