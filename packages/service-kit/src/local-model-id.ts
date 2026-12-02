/** Maximum length of a localmodels model identifier (matches Go `ValidModelID`). */
export const MAX_LOCAL_MODEL_ID_LENGTH = 160;

/**
 * Pattern accepted for localmodels model identifiers across LLM library,
 * speech, and TTS. Keep in sync with `modelIDPattern` in
 * `apps/computer/local-daemon/internal/localmodels/status.go`.
 */
export const LOCAL_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

/** Reports whether `value` is a valid localmodels model identifier. */
export function isLocalModelId(value: unknown): value is string {
  return typeof value === "string" && LOCAL_MODEL_ID_PATTERN.test(value);
}
