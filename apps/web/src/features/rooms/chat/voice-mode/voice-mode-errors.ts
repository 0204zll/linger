import { VoiceAsrFailureError } from "@/features/rooms/voice-control/voice-asr-failure";

/** Transport loss after a successful open; the controller reconnects only for this type. */
export class VoiceModeDisconnectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceModeDisconnectedError";
  }
}

/** Structured Voice Mode transport/runtime failure carrying its machine-readable code. */
export class VoiceModeFailureError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "VoiceModeFailureError";
    this.code = code;
  }
}

/** Extracts a structured failure code without inspecting translated error prose. */
export function voiceModeErrorCode(error: unknown): string | undefined {
  if (error instanceof VoiceModeFailureError) return error.code;
  if (error instanceof VoiceAsrFailureError) return error.code;
  return undefined;
}
