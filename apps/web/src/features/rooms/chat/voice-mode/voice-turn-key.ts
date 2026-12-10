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

/** Collects voice turn IDs represented by outgoing/pending chat messages. */
export function collectPendingVoiceTurnIds(
  messages: readonly {
    readonly clientId?: string;
    readonly voiceLiveTurn?: { readonly turn_id?: string | null } | null;
  }[],
): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.voiceLiveTurn?.turn_id) {
      ids.add(message.voiceLiveTurn.turn_id);
    }
    const clientTurnId = voiceTurnEventIdFromKey(message.clientId);
    if (clientTurnId) {
      ids.add(clientTurnId);
    }
  }
  return ids;
}
