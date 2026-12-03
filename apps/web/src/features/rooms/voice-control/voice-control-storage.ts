import type { TeamHubVoiceCapture } from "@/features/teamhub/teamhub-types";

import {
  isContinuityMicrophone,
  type VoiceMicrophoneBinding,
} from "./microphone-devices";

export function deviceStorageKey(tenantId: string) {
  return `linger.voice.device.${tenantId}`;
}

function createTenantFlagStore(prefix: string) {
  const listeners = new Set<() => void>();
  const storageKey = (tenantId: string) => `${prefix}${tenantId}`;
  const read = (tenantId: string): boolean =>
    readStorage(storageKey(tenantId)) !== "false";
  const write = (tenantId: string, enabled: boolean) => {
    writeStorage(storageKey(tenantId), enabled ? "true" : "false");
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key.startsWith(prefix)) {
        listener();
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("storage", onStorage);
    }
    return () => {
      listeners.delete(listener);
      if (typeof window !== "undefined") {
        window.removeEventListener("storage", onStorage);
      }
    };
  };
  return { read, storageKey, subscribe, write };
}

const liveModeStore = createTenantFlagStore("linger.voice.live_enabled.");
const asrEnabledStore = createTenantFlagStore("linger.voice.asr_enabled.");
const ttsEnabledStore = createTenantFlagStore("linger.voice.tts_enabled.");

export function liveModeStorageKey(tenantId: string) {
  return liveModeStore.storageKey(tenantId);
}

/** Whether the user allows Voice Mode to use xAI Live when a key is present. */
export function readLiveModeEnabled(tenantId: string): boolean {
  return liveModeStore.read(tenantId);
}

export function writeLiveModeEnabled(tenantId: string, enabled: boolean) {
  liveModeStore.write(tenantId, enabled);
}

export function subscribeLiveModeEnabled(listener: () => void): () => void {
  return liveModeStore.subscribe(listener);
}

export function asrEnabledStorageKey(tenantId: string) {
  return asrEnabledStore.storageKey(tenantId);
}

/** Whether the user enables Speech-to-text voice dictation. */
export function readAsrEnabled(tenantId: string): boolean {
  return asrEnabledStore.read(tenantId);
}

export function writeAsrEnabled(tenantId: string, enabled: boolean) {
  asrEnabledStore.write(tenantId, enabled);
}

export function subscribeAsrEnabled(listener: () => void): () => void {
  return asrEnabledStore.subscribe(listener);
}

export function ttsEnabledStorageKey(tenantId: string) {
  return ttsEnabledStore.storageKey(tenantId);
}

/** Whether the user enables Text-to-speech spoken replies and read-aloud. */
export function readTtsEnabled(tenantId: string): boolean {
  return ttsEnabledStore.read(tenantId);
}

export function writeTtsEnabled(tenantId: string, enabled: boolean) {
  ttsEnabledStore.write(tenantId, enabled);
}

export function subscribeTtsEnabled(listener: () => void): () => void {
  return ttsEnabledStore.subscribe(listener);
}

export function readDeviceBinding(
  tenantId: string,
): VoiceMicrophoneBinding | undefined {
  const value = readStorage(deviceStorageKey(tenantId));
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as Partial<VoiceMicrophoneBinding>;
    if (
      typeof parsed.deviceId === "string" &&
      typeof parsed.groupId === "string" &&
      typeof parsed.label === "string"
    ) {
      const binding: VoiceMicrophoneBinding = {
        deviceId: parsed.deviceId,
        groupId: parsed.groupId,
        label: parsed.label,
        ...(parsed.manual === true ? { manual: true } : {}),
      };
      // Drop legacy auto-selected Continuity iPhone/iPad bindings so opening
      // recording does not keep waking the user's phone unless explicitly chosen.
      if (!binding.manual && isContinuityMicrophone(binding)) {
        removeStorage(deviceStorageKey(tenantId));
        return undefined;
      }
      return binding;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readStorage(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // A blocked preference store must not disable the microphone session.
  }
}

export function removeStorage(key: string) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // A blocked preference store must not prevent explicit disconnect.
  }
}

export function readSelectedVoiceRoom(tenantId: string) {
  try {
    return window.sessionStorage.getItem(`linger.voice.target.${tenantId}`);
  } catch {
    return null;
  }
}

export function writeSelectedVoiceRoom(tenantId: string, roomId: string) {
  try {
    window.sessionStorage.setItem(`linger.voice.target.${tenantId}`, roomId);
  } catch {
    /* Recording works even when browser preferences are unavailable. */
  }
}

interface VoiceListeningCapture {
  captureId: string;
  createdAt: string;
  stopped: boolean;
}

export function readVoiceListeningCapture(
  tenantId: string,
): VoiceListeningCapture | undefined {
  try {
    const value = JSON.parse(
      readStorage(`linger.voice.listening.${tenantId}`) ?? "null",
    );
    if (
      value &&
      typeof value.captureId === "string" &&
      typeof value.createdAt === "string" &&
      Number.isFinite(Date.parse(value.createdAt)) &&
      typeof value.stopped === "boolean"
    )
      return value;
  } catch {
    // An unavailable preference store does not prevent explicit microphone use.
  }
  return undefined;
}

export function rememberVoiceListeningCapture(
  tenantId: string,
  capture: TeamHubVoiceCapture,
) {
  const previous = readVoiceListeningCapture(tenantId);
  const value: VoiceListeningCapture = {
    captureId: capture.id,
    createdAt: capture.created_at,
    stopped: capture.status !== "starting" && capture.status !== "recording",
  };
  if (previous && previous.captureId !== capture.id) {
    const newerBy =
      Date.parse(previous.createdAt) - Date.parse(capture.created_at);
    if (newerBy > 0 || (newerBy === 0 && !previous.stopped && value.stopped))
      return;
  }
  writeStorage(`linger.voice.listening.${tenantId}`, JSON.stringify(value));
}

export function resumeVoiceListening(tenantId: string) {
  const previous = readVoiceListeningCapture(tenantId);
  if (previous?.stopped)
    writeStorage(
      `linger.voice.listening.${tenantId}`,
      JSON.stringify({ ...previous, stopped: false }),
    );
}
