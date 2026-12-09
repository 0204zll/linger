const VOICE_TURN_KEY_PREFIX = "voice-mode:";

/** One key per turn, so a retried send never creates a second Message. */
export function voiceTurnIdempotencyKey(eventId: string) {
  return `${VOICE_TURN_KEY_PREFIX}${eventId}`;
}

/** Whether a pending or committed Message key originated from Voice Mode. */
export function isVoiceTurnIdempotencyKey(key: string | undefined) {
  return Boolean(key?.startsWith(VOICE_TURN_KEY_PREFIX));
}

/** Extracts the voice turn event ID from a Voice Mode idempotency key. */
export function voiceTurnEventIdFromKey(key: string | undefined) {
  if (!key || !key.startsWith(VOICE_TURN_KEY_PREFIX)) return undefined;
  return key.slice(VOICE_TURN_KEY_PREFIX.length) || undefined;
}
