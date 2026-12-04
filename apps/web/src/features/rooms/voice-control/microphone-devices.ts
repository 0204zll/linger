import { displayText } from "@linger/service-kit";

import { translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { recordingMessages as m } from "./recording.messages";
import {
  describeVoiceAsrFailure,
  VoiceAsrFailureError,
} from "./voice-asr-failure";

export interface VoiceMicrophoneDevice {
  deviceId: string;
  groupId: string;
  label: string;
}

export interface VoiceMicrophoneBinding extends VoiceMicrophoneDevice {
  /** True when the user explicitly chose this device in Voice settings. */
  manual?: boolean;
}

export type VoiceMicrophoneErrorCode = "no-binding" | "timeout" | "unavailable";

const microphoneErrorText = {
  "no-binding": m.connectMicrophone,
  timeout: m.microphoneTimedOut,
  unavailable: m.selectedMicrophoneUnavailable,
} as const;

const continuityMicrophonePattern =
  /(?:^|[^a-z0-9])i(?:phone|pad)(?:[^a-z0-9]|$)/i;

/**
 * macOS Continuity Camera exposes a nearby iPhone or iPad as an audio input
 * and can promote it to the system default; automatic selection avoids waking
 * it whenever a local computer microphone is available.
 */
export function isContinuityMicrophone(
  device: Pick<VoiceMicrophoneDevice, "label">,
) {
  return continuityMicrophonePattern.test(device.label);
}

/**
 * A microphone that is not bound or did not connect in time. Code tells it
 * apart by its code; people see it worded from the code.
 */
export class VoiceMicrophoneError extends Error {
  readonly code: VoiceMicrophoneErrorCode;

  constructor(code: VoiceMicrophoneErrorCode) {
    super(microphoneErrorText[code].source);
    this.name = "VoiceMicrophoneError";
    this.code = code;
  }
}

const voiceMediaAbortRetryDelaysMs = [0, 120, 240] as const;

/** The one set of audio constraints every voice input opens with. */
export const voiceMicrophoneConstraints = {
  autoGainControl: true,
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: true,
  // Keep one clean WebRTC APM/AEC pipeline instead of stacking OS voice
  // isolation (livekit-client's default) on top of browser echo cancellation.
  voiceIsolation: false,
} as const;

/**
 * Opens the bound microphone, or a local fallback when that device is gone
 * (M11-N10). Callers then bind whichever device actually opened.
 */
export async function openBoundMicrophone<T>(
  deviceId: string | undefined,
  open: (device: { exact: string } | undefined) => Promise<T>,
  mediaDevices?: Pick<MediaDevices, "enumerateDevices">,
) {
  if (deviceId) {
    try {
      return await open({ exact: deviceId });
    } catch (error) {
      if (!["NotFoundError", "OverconstrainedError"].includes(errorName(error)))
        throw error;
    }
  }
  const devicesSource =
    mediaDevices ??
    (typeof navigator === "undefined" ? undefined : navigator.mediaDevices);
  if (devicesSource?.enumerateDevices) {
    const enumerated = await devicesSource.enumerateDevices().catch(() => []);
    const defaultEntry = findLabeledDefaultAudioInput(enumerated);
    if (!defaultEntry || isContinuityMicrophone(defaultEntry)) {
      const listed = normalizeVoiceMicrophones(enumerated);
      const hasContinuity = listed.some((device) =>
        isContinuityMicrophone(device),
      );
      const localFallback = hasContinuity
        ? listed.find((device) => !isContinuityMicrophone(device))
        : undefined;
      if (localFallback) {
        try {
          return await open({ exact: localFallback.deviceId });
        } catch (error) {
          if (
            !["NotFoundError", "OverconstrainedError"].includes(
              errorName(error),
            )
          )
            throw error;
        }
      }
    }
  }
  return open(undefined);
}

export function isVoiceAbortError(error: unknown) {
  return errorName(error) === "AbortError";
}

export function describeVoiceMediaError(error: unknown) {
  if (error instanceof VoiceAsrFailureError) {
    return describeVoiceAsrFailure(error.code, translate);
  }
  if (error instanceof VoiceMicrophoneError) {
    return translate(microphoneErrorText[error.code]);
  }
  if (isMicrophoneRefused(error)) {
    return describeMicrophoneRefused(m.microphoneDenied);
  }
  if (isVoiceAbortError(error)) {
    return translate(m.microphoneInterrupted);
  }
  const message = errorMessage(error);
  return message || String(error);
}

/**
 * A refused microphone. The Mac desktop app gets it from macOS, not from a
 * browser setting, so it is allowed again in System Settings.
 */
export function describeMicrophoneRefused(inBrowser: Message) {
  const desktop =
    typeof window === "undefined"
      ? undefined
      : (window as { lingerDesktop?: { platform?: string } }).lingerDesktop;
  return translate(
    desktop?.platform === "darwin" ? m.microphoneBlockedOnMac : inBrowser,
  );
}

/** Whether getUserMedia refused the microphone, by the browser or the system. */
export function isMicrophoneRefused(error: unknown) {
  return errorName(error) === "NotAllowedError";
}

export async function retryOnVoiceMediaAbort<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
) {
  let lastError: unknown;
  for (let index = 0; index < voiceMediaAbortRetryDelaysMs.length; index += 1) {
    signal?.throwIfAborted();
    const delayMs = voiceMediaAbortRetryDelaysMs[index]!;
    if (delayMs > 0) await waitForVoiceMediaDelay(delayMs);
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      signal?.throwIfAborted();
      if (
        !isVoiceAbortError(error) ||
        index === voiceMediaAbortRetryDelaysMs.length - 1
      ) {
        throw error;
      }
    }
  }
  throw lastError;
}

export async function discoverVoiceMicrophones(
  input: {
    mediaDevices?: Pick<MediaDevices, "enumerateDevices" | "getUserMedia">;
    preferredDeviceId?: string;
    timeoutMs?: number;
  } = {},
) {
  const mediaDevices = input.mediaDevices ?? navigator.mediaDevices;
  if (!mediaDevices) throw new Error(translate(m.microphoneUnavailable));
  const enumerated = await mediaDevices.enumerateDevices();
  const labeled = enumerated.filter(isLabeledAudioInput);
  const defaultEntry = findLabeledDefaultAudioInput(enumerated);
  // Without a remembered device, ask the browser which microphone it grants:
  // that is the one the person chose in its prompt or site settings. When
  // macOS exposes a Continuity iPhone/iPad alongside a local microphone, skip
  // unfiltered getUserMedia so we do not wake the user's phone unnecessarily,
  // while still honoring a non-Continuity OS default (such as AirPods or USB).
  const preferredMatched = labeled.some(
    (device) => device.deviceId === input.preferredDeviceId,
  );
  const hasContinuity = labeled.some((device) =>
    isContinuityMicrophone(device),
  );
  const hasLocal = labeled.some((device) => !isContinuityMicrophone(device));
  if (preferredMatched || (hasContinuity && hasLocal)) {
    const listed = normalizeVoiceMicrophones(enumerated);
    const localDevices = listed.filter(
      (device) => !isContinuityMicrophone(device),
    );
    const defaultPhysical = matchDefaultVoiceMicrophone(
      localDevices,
      defaultEntry,
    );
    if (
      preferredMatched ||
      !defaultEntry ||
      isContinuityMicrophone(defaultEntry) ||
      defaultPhysical
    ) {
      return selectVoiceMicrophones(
        listed,
        input.preferredDeviceId,
        defaultPhysical?.deviceId,
      );
    }
  }
  return requestVoiceMicrophones({
    mediaDevices,
    preferredDeviceId: input.preferredDeviceId,
    timeoutMs: input.timeoutMs,
  });
}

export async function requestVoiceMicrophones(input: {
  mediaDevices?: Pick<MediaDevices, "enumerateDevices" | "getUserMedia">;
  preferredDeviceId?: string;
  timeoutMs?: number;
}) {
  const mediaDevices = input.mediaDevices ?? navigator.mediaDevices;
  const permissionStream = await getUserMediaWithTimeout({
    constraints: { audio: true },
    getUserMedia: mediaDevices.getUserMedia.bind(mediaDevices),
    timeoutMs: input.timeoutMs,
  });
  const grantedDeviceId = permissionStream
    .getAudioTracks()[0]
    ?.getSettings().deviceId;
  for (const track of permissionStream.getTracks()) track.stop();
  return selectVoiceMicrophones(
    await listVoiceMicrophones(mediaDevices),
    input.preferredDeviceId,
    grantedDeviceId,
  );
}

export async function listVoiceMicrophones(
  mediaDevices: Pick<MediaDevices, "enumerateDevices"> = navigator.mediaDevices,
) {
  return normalizeVoiceMicrophones(await mediaDevices.enumerateDevices());
}

function normalizeVoiceMicrophones(
  enumerated: MediaDeviceInfo[],
): VoiceMicrophoneDevice[] {
  const devices = enumerated
    .filter(
      (device): device is MediaDeviceInfo & { deviceId: string } =>
        device.kind === "audioinput" &&
        Boolean(device.deviceId) &&
        !isSystemDeviceAlias(device.deviceId),
    )
    .map((device, index) => ({
      deviceId: device.deviceId,
      groupId: device.groupId,
      label: device.label || `Microphone ${index + 1}`,
    }));
  const seen = new Set<string>();
  return devices.filter((device) => {
    const identity = device.groupId
      ? `${device.groupId}\u0000${device.label}`
      : `${device.deviceId}\u0000${device.label}`;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function findLabeledDefaultAudioInput(enumerated: MediaDeviceInfo[]) {
  return enumerated.find(
    (device) =>
      device.kind === "audioinput" &&
      device.deviceId === "default" &&
      device.label.trim() !== "",
  );
}

function matchesDefaultLabel(defaultLabel: string, deviceLabel: string) {
  return (
    Boolean(deviceLabel) &&
    (defaultLabel === deviceLabel || defaultLabel.endsWith(` - ${deviceLabel}`))
  );
}

function matchDefaultVoiceMicrophone(
  localDevices: VoiceMicrophoneDevice[],
  defaultEntry: MediaDeviceInfo | undefined,
) {
  if (!defaultEntry || isContinuityMicrophone(defaultEntry)) return undefined;
  const byGroup = defaultEntry.groupId
    ? localDevices.filter((device) => device.groupId === defaultEntry.groupId)
    : [];
  return (
    byGroup.find((device) =>
      matchesDefaultLabel(defaultEntry.label, device.label),
    ) ??
    byGroup[0] ??
    localDevices.find((device) =>
      matchesDefaultLabel(defaultEntry.label, device.label),
    )
  );
}

function isSystemDeviceAlias(deviceId: string) {
  return deviceId === "default" || deviceId === "communications";
}

function isLabeledAudioInput(device: MediaDeviceInfo) {
  return (
    device.kind === "audioinput" &&
    Boolean(device.deviceId) &&
    !isSystemDeviceAlias(device.deviceId) &&
    device.label.trim() !== ""
  );
}

function selectVoiceMicrophones(
  devices: VoiceMicrophoneDevice[],
  preferredDeviceId?: string,
  grantedDeviceId?: string,
) {
  if (devices.length === 0) {
    throw new DOMException(translate(m.noAudioInput), "NotFoundError");
  }
  const localDevices = devices.filter(
    (device) => !isContinuityMicrophone(device),
  );
  const preferred = devices.find(
    (device) => device.deviceId === preferredDeviceId,
  );
  const granted = devices.find((device) => device.deviceId === grantedDeviceId);
  const preferredGranted =
    granted && (!isContinuityMicrophone(granted) || localDevices.length === 0)
      ? granted
      : undefined;
  const selectedDeviceId =
    preferred?.deviceId ??
    preferredGranted?.deviceId ??
    localDevices[0]?.deviceId ??
    devices[0]!.deviceId;
  return { devices, selectedDeviceId };
}

function getUserMediaWithTimeout(input: {
  constraints: MediaStreamConstraints;
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  timeoutMs?: number;
}) {
  return retryOnVoiceMediaAbort(() => getUserMediaAttempt(input));
}

function getUserMediaAttempt(input: {
  constraints: MediaStreamConstraints;
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  timeoutMs?: number;
}) {
  const pending = input.getUserMedia(input.constraints);
  const timeoutMs = input.timeoutMs ?? 10_000;
  let expired = false;
  return new Promise<MediaStream>((resolve, reject) => {
    const timeout = globalThis.setTimeout(() => {
      expired = true;
      reject(new VoiceMicrophoneError("timeout"));
    }, timeoutMs);
    void pending.then(
      (stream) => {
        globalThis.clearTimeout(timeout);
        if (expired) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        resolve(stream);
      },
      (error: unknown) => {
        globalThis.clearTimeout(timeout);
        if (!expired) reject(error);
      },
    );
  });
}

function waitForVoiceMediaDelay(milliseconds: number) {
  return new Promise<void>((resolve) => {
    globalThis.setTimeout(resolve, milliseconds);
  });
}

function errorName(error: unknown) {
  return typeof error === "object" && error !== null && "name" in error
    ? String(error.name)
    : "";
}

function errorMessage(error: unknown) {
  if (error instanceof Error && error.message) return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    error.message
  ) {
    return displayText(error.message);
  }
  return "";
}

export function matchBoundVoiceMicrophone(
  devices: VoiceMicrophoneDevice[],
  binding: VoiceMicrophoneBinding,
) {
  return (
    devices.find((device) => device.deviceId === binding.deviceId) ??
    devices.find(
      (device) =>
        Boolean(binding.groupId) && device.groupId === binding.groupId,
    ) ??
    devices.find(
      (device) => Boolean(binding.label) && device.label === binding.label,
    )
  );
}
