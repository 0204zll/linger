export function voiceSettingsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "voice-settings"] as const;
}

export function tenantLocalSpeechQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-speech"] as const;
}

export function localSpeechQueryKey(tenantId: string, computerId: string) {
  return [...tenantLocalSpeechQueryKey(tenantId), computerId] as const;
}

export function tenantLocalTtsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-tts"] as const;
}

export function localTtsQueryKey(tenantId: string, computerId: string) {
  return [...tenantLocalTtsQueryKey(tenantId), computerId] as const;
}
