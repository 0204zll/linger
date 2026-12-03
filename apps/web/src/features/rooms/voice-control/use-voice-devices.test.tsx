import { act, cleanup, render } from "@testing-library/react";
import type { LocalAudioTrack } from "livekit-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { VoiceMicrophoneError } from "./microphone-devices";
import type { VoiceControlState } from "./use-voice-control-state";
import { useVoiceDevices } from "./use-voice-devices";

const microphone = {
  deviceId: "mic-2",
  groupId: "group-2",
  label: "USB Microphone",
};

function makeState(track: LocalAudioTrack | undefined): VoiceControlState {
  const refs = {
    bindingRef: { current: undefined },
    capturePollGenerationRef: { current: 0 },
    captureRef: { current: undefined },
    connectionControllerRef: { current: undefined },
    enablePromiseRef: { current: undefined },
    manuallyDisabledRef: { current: false },
    microphoneMutedRef: { current: false },
    mountedRef: { current: true },
    publisherLeaseRef: { current: undefined },
    roomRef: { current: undefined },
    sessionStartedAtRef: { current: undefined },
    silenceCleanupRef: { current: undefined },
    startPromiseRef: { current: undefined },
    trackRef: { current: track },
  } as unknown as VoiceControlState["refs"];

  return {
    devices: [microphone],
    refs,
    setBoundDevice: vi.fn(),
    setDevices: vi.fn(),
    setListenerStatus: vi.fn(),
    setMicrophoneMutedState: vi.fn(),
    setMicrophoneSilent: vi.fn(),
    setSelectedDeviceId: vi.fn(),
  } as unknown as VoiceControlState;
}

function mountDevices(
  state: VoiceControlState,
  observeTrackSilence: (track: LocalAudioTrack) => void,
) {
  let api!: ReturnType<typeof useVoiceDevices>;
  function Harness() {
    api = useVoiceDevices(
      state,
      "tenant-1",
      vi.fn(async () => undefined),
      vi.fn(async () => undefined),
      observeTrackSilence,
    );
    return null;
  }
  render(<Harness />);
  return api;
}

afterEach(() => cleanup());

describe("useVoiceDevices.selectDevice", () => {
  it("re-attaches silence observation to the active track after switching devices", async () => {
    const track = {
      setDeviceId: vi.fn(async () => undefined),
    } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const observeTrackSilence = vi.fn();
    const api = mountDevices(state, observeTrackSilence);

    await act(async () => {
      await api.selectDevice(microphone.deviceId);
    });

    expect(track.setDeviceId).toHaveBeenCalledWith(microphone.deviceId);
    expect(observeTrackSilence).toHaveBeenCalledExactlyOnceWith(track);
  });

  it("skips silence observation if media tears down while setDeviceId is in flight", async () => {
    let resolveSwitch!: () => void;
    const track = {
      setDeviceId: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveSwitch = resolve;
          }),
      ),
    } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const observeTrackSilence = vi.fn();
    const api = mountDevices(state, observeTrackSilence);

    const pending = api.selectDevice(microphone.deviceId);
    // Media tears down before setDeviceId settles.
    state.refs.trackRef.current = undefined;
    resolveSwitch();
    await expect(pending).resolves.toBeUndefined();
    expect(observeTrackSilence).not.toHaveBeenCalled();
  });

  it("skips silence observation if the hook unmounts or the track is replaced during setDeviceId", async () => {
    let resolveSwitch!: () => void;
    const track = {
      setDeviceId: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveSwitch = resolve;
          }),
      ),
    } as unknown as LocalAudioTrack;
    const replacement = {
      setDeviceId: vi.fn(async () => undefined),
    } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const observeTrackSilence = vi.fn();
    const api = mountDevices(state, observeTrackSilence);

    const pending = api.selectDevice(microphone.deviceId);
    state.refs.trackRef.current = replacement;
    state.refs.mountedRef.current = false;
    resolveSwitch();
    await expect(pending).resolves.toBeUndefined();
    expect(observeTrackSilence).not.toHaveBeenCalled();
  });

  it("refreshes enumerated devices on a cache miss and throws unavailable when gone", async () => {
    const enumerateDevices = vi.fn(async () => [
      {
        deviceId: "built-in",
        groupId: "group-built-in",
        kind: "audioinput",
        label: "MacBook Pro Microphone",
      } as MediaDeviceInfo,
    ]);
    vi.stubGlobal("navigator", {
      mediaDevices: { enumerateDevices },
    });
    try {
      const state = makeState(undefined);
      const api = mountDevices(state, vi.fn());

      await act(async () => {
        await api.selectDevice("built-in", { manual: true });
      });
      expect(enumerateDevices).toHaveBeenCalledOnce();
      expect(state.setBoundDevice).toHaveBeenCalledWith({
        deviceId: "built-in",
        groupId: "group-built-in",
        label: "MacBook Pro Microphone",
        manual: true,
      });

      await expect(api.selectDevice("vanished-iphone")).rejects.toMatchObject({
        name: "VoiceMicrophoneError",
        code: "unavailable",
      } satisfies Partial<VoiceMicrophoneError>);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
