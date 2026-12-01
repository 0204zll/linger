const VOICE_TURN_KEY_PREFIX = "voice-mode:";

/** One key per turn, so a retried send never creates a second Message. */
export function voiceTurnIdempotencyKey(eventId: string) {
  return `${VOICE_TURN_KEY_PREFIX}${eventId}`;
}

/** Whether a pending or committed Message key originated from Voice Mode. */
export function isVoiceTurnIdempotencyKey(key: string | undefined) {
  return Boolean(key?.startsWith(VOICE_TURN_KEY_PREFIX));
}
