import { AutoSubscribe, type JobContext } from "@livekit/agents";
import { describe, expect, it, vi } from "vitest";

import type { ASREvent, ASRStream } from "./asr.js";
import {
  claimVoiceMediaEpochWithRetry,
  eventId,
  giveUpOnVoiceAsrFailure,
  localAsrFlushTimeoutMs,
  localRecordingAsrFlushTimeoutMs,
  publisherAbsence,
  reportVoiceObservationWithRetry,
  retryVoiceTrackConsumer,
  shutdownFlushTimeoutMs,
  shutdownTailReserveMs,
  teamHubCallbackRetryDelaysMs,
  VoiceTrackWorker,
  waitForAudioCompletionOrEventFailure,
  waitForASRFlush,
  voiceSessionCreatedAtFromMetadata,
  voiceSessionFromRoom,
  voiceSpeechFromMetadata,
  voiceTrackFailureCode,
} from "./livekit-worker.js";
import { runCaptureRecorder } from "./recorder-agent.js";
import { VoiceFailure } from "./voice-failure.js";
import { TeamHubVoiceRuntimeError } from "@linger/wire-contracts/teamhub-internal/client";

// Hands out media epochs the way TeamHub does: every claim takes a new number.
function claimEpochs() {
  let next = 0;
  return async (_voiceSessionId: string) => next++;
}

describe("VoiceTrackWorker identities", () => {
  it("retains the selected cloud engine through LiveKit dispatch", () => {
    expect(
      voiceSpeechFromMetadata(
        JSON.stringify({
          voice_purpose: "chat_live",
          speech: { provider: "cloud", live_engine: "openai" },
        }),
      ),
    ).toMatchObject({ provider: "cloud", liveEngine: "openai" });
  });

  it("rejects an unknown explicit Live engine while accepting legacy metadata", () => {
    expect(() =>
      voiceSpeechFromMetadata(
        JSON.stringify({
          speech: { provider: "cloud", live_engine: "future" },
        }),
      ),
    ).toThrow("Live engine is invalid");
    expect(
      voiceSpeechFromMetadata(JSON.stringify({ speech: { provider: "cloud" } }))
        ?.liveEngine,
    ).toBeUndefined();
  });

  it("reports the code carried by a typed failure", () => {
    expect(
      voiceTrackFailureCode(
        new VoiceFailure(
          "asr_final_ack_timeout",
          "Soniox ASR final acknowledgement timed out",
          { recoverable: true },
        ),
      ),
    ).toBe("asr_final_ack_timeout");
    expect(voiceTrackFailureCode(new TeamHubVoiceRuntimeError(503))).toBe(
      "teamhub_http_503",
    );
    expect(
      voiceTrackFailureCode(
        Object.assign(new Error("socket reset"), { code: "ECONNRESET" }),
      ),
    ).toBe("network_reset");
  });

  it.each([
    ["ENOTFOUND", "network_dns"],
    ["EAI_AGAIN", "network_dns"],
    ["ECONNREFUSED", "network_refused"],
    ["EPROTO", "network_tls"],
    ["ERR_PROXY_TUNNEL", "network_proxy"],
    ["ERR_SSL_WRONG_VERSION_NUMBER", "network_tls"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "network_tls"],
    ["CERT_HAS_EXPIRED", "network_tls"],
    ["SELF_SIGNED_CERT_IN_CHAIN", "network_tls"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "network_tls"],
    ["EACCES", "unknown"],
  ])("reports the network error code %s as %s", (code, expected) => {
    expect(
      voiceTrackFailureCode(Object.assign(new Error("connect"), { code })),
    ).toBe(expected);
  });

  it.each([
    "Soniox ASR stream is closed",
    "ASR final overlaps with an accepted final",
    "Soniox ASR rejected the stream with code 401",
    "Unexpected server response: 401",
    "provider echoed private transcript and token",
  ])("never classifies an untyped error by its message %s", (message) => {
    expect(voiceTrackFailureCode(new Error(message))).toBe("unknown");
  });

  it("reports typed timeouts from the flush helpers", async () => {
    vi.useFakeTimers();
    try {
      const flushed = waitForASRFlush(
        { finish: () => new Promise<void>(() => undefined) },
        Promise.resolve(),
        10,
      ).catch((error: unknown) => voiceTrackFailureCode(error));
      await vi.advanceTimersByTimeAsync(10);
      await expect(flushed).resolves.toBe("asr_finish_timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds combined finish and event drain inside the shutdown deadline while reserving track_ended and cleanup budget", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const flushDeadlineMs =
        startedAt + shutdownFlushTimeoutMs - shutdownTailReserveMs;
      let finishDoneAt = 0;
      const slowFinish = () =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            finishDoneAt = Date.now();
            resolve();
          }, 44_000);
        });
      const slowDrain = new Promise<void>((resolve) => {
        setTimeout(resolve, 69_000); // 25s after finish at t=44s
      });
      const flushed = waitForASRFlush(
        { finish: slowFinish },
        slowDrain,
        localRecordingAsrFlushTimeoutMs,
        30_000,
        () => flushDeadlineMs,
      ).catch((error: unknown) => ({
        code: voiceTrackFailureCode(error),
        at: Date.now() - startedAt,
      }));

      await vi.advanceTimersByTimeAsync(44_000);
      expect(finishDoneAt - startedAt).toBe(44_000);

      // Remaining budget until flushDeadlineMs (55s) is 11s, leaving 10s before
      // the 65s shutdown ceiling for reportTrackEnded, readinessUpdate, and cleanup.
      await vi.advanceTimersByTimeAsync(11_000);
      await expect(flushed).resolves.toEqual({
        code: "asr_drain_timeout",
        at: 55_000,
      });

      // When drain finishes within the remaining 11s window, flush succeeds
      // with full shutdown tail headroom left before 65s.
      const okStart = Date.now();
      const okDeadline =
        okStart + shutdownFlushTimeoutMs - shutdownTailReserveMs;
      const okFlush = waitForASRFlush(
        {
          finish: () =>
            new Promise<void>((resolve) => {
              setTimeout(resolve, 44_000);
            }),
        },
        new Promise<void>((resolve) => {
          setTimeout(resolve, 54_000);
        }),
        localRecordingAsrFlushTimeoutMs,
        30_000,
        () => okDeadline,
      );
      await vi.advanceTimersByTimeAsync(54_000);
      await expect(okFlush).resolves.toBeUndefined();
      expect(Date.now() - okStart).toBe(54_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps callback retry bounded across an ordinary TeamHub restart", () => {
    expect(
      teamHubCallbackRetryDelaysMs.reduce((sum, value) => sum + value, 0),
    ).toBe(7_850);
  });

  it("restarts consumption on the same subscribed track after an outage", async () => {
    const attempts: number[] = [];
    const failures: unknown[] = [];
    const waits: number[] = [];

    await retryVoiceTrackConsumer({
      consume: async () => {
        attempts.push(attempts.length);
        if (attempts.length < 3) throw new Error("dependency unavailable");
      },
      isStopped: () => false,
      onFailure: (error) => {
        failures.push(error);
      },
      retryDelaysMs: [250, 500, 1_000],
      wait: async (delayMs) => {
        waits.push(delayMs);
      },
    });

    expect(attempts).toHaveLength(3);
    expect(failures).toHaveLength(2);
    expect(waits).toEqual([250, 500]);
  });

  it("stops retrying terminal cloud account and local model failures while keeping transient retries", async () => {
    for (const code of [
      "asr_balance_exhausted",
      "asr_auth_rejected",
      "asr_permission_denied",
    ]) {
      const terminalCloud = new VoiceFailure(
        code,
        `Soniox ASR rejected the stream (${code})`,
      );
      let attempts = 0;
      const waits: number[] = [];
      const failures: unknown[] = [];
      await expect(
        retryVoiceTrackConsumer({
          consume: async () => {
            attempts += 1;
            throw terminalCloud;
          },
          giveUp: giveUpOnVoiceAsrFailure,
          isStopped: () => false,
          onFailure: (error) => {
            failures.push(error);
          },
          retryDelaysMs: [250, 500, 1_000, 2_000, 4_000, 8_000],
          wait: async (delayMs) => {
            waits.push(delayMs);
          },
        }),
      ).rejects.toBe(terminalCloud);
      expect(attempts).toBe(1);
      expect(waits).toEqual([]);
      expect(failures).toEqual([]);
    }

    const loadFailure = new VoiceFailure(
      "local_asr_model_sidecar_http_500",
      "sensevoice-small worker exited with status 3221225477",
    );
    const flaky = new VoiceFailure(
      "local_asr_model_sidecar_http_500",
      "worker exited",
      { recoverable: true },
    );
    for (const [failure, expectedAttempts] of [
      [loadFailure, 1],
      [flaky, 3],
    ] as const) {
      let attempts = 0;
      const waits: number[] = [];
      await expect(
        retryVoiceTrackConsumer({
          consume: async () => {
            attempts += 1;
            throw failure;
          },
          giveUp: giveUpOnVoiceAsrFailure,
          isStopped: () => false,
          onFailure: () => undefined,
          retryDelaysMs: [250, 500, 1_000, 2_000, 4_000, 8_000],
          wait: async (delayMs) => {
            waits.push(delayMs);
          },
        }),
      ).rejects.toBe(failure);
      expect(attempts).toBe(expectedAttempts);
      expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(1_000);
    }

    // An offline Computer, a timeout, or a transient network/provider error may
    // come back: keep backing off so brief blips recover cleanly.
    for (const transient of [
      new VoiceFailure("local_asr_local_computer_offline", "computer offline", {
        recoverable: true,
      }),
      new VoiceFailure("local_asr_timeout", "timed out", {
        recoverable: true,
      }),
      new VoiceFailure("asr_connect_timeout", "timed out"),
      new VoiceFailure("asr_http_503", "service unavailable"),
      new VoiceFailure("asr_provider_429", "rate limited"),
      Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" }),
      Object.assign(new Error("proxy refused"), { code: "ERR_PROXY_TUNNEL" }),
      Object.assign(new Error("dns lookup failed"), { code: "ENOTFOUND" }),
      Object.assign(new Error("connection reset"), { code: "ECONNRESET" }),
    ]) {
      expect(giveUpOnVoiceAsrFailure(transient, 10)).toBe(false);
      let attempts = 0;
      await retryVoiceTrackConsumer({
        consume: async () => {
          attempts += 1;
          if (attempts < 4) throw transient;
        },
        giveUp: giveUpOnVoiceAsrFailure,
        isStopped: () => false,
        onFailure: () => undefined,
        retryDelaysMs: [250, 500, 1_000, 2_000, 4_000, 8_000],
        wait: async () => undefined,
      });
      expect(attempts).toBe(4);
    }
  });

  it.each([false, true])(
    "keeps one physical track boundary across retry (lost PCM: %s)",
    async (lost) => {
      const observations: Array<{
        kind: string;
        start_offset_ms: number;
        end_offset_ms: number;
      }> = [];
      const client = {
        claimMediaEpoch: claimEpochs(),
        reportObservation: async (event: (typeof observations)[number]) => {
          observations.push(event);
          return { status: "accepted" };
        },
      };
      let attempts = 0;
      let nextFrame = 0;
      let oldest = 1000;
      const input = {
        waitForFirstFrame: async () => undefined,
        oldestRetainedAtMs: () => oldest,
        firstFrameAtMs: () => 1000,
        takeDroppedSamples: () => 0,
        next: async () =>
          nextFrame++ === 0
            ? {
                data: new Int16Array(1600),
                samplesPerChannel: 1600,
                sampleRate: 16000,
              }
            : undefined,
        stop: () => undefined,
      };
      const provider = {
        open: async () => {
          if (attempts++ === 0) throw new Error("ASR connection timed out");
          let end!: () => void;
          const done = new Promise<void>((resolve) => {
            end = resolve;
          });
          return {
            sendPCM: async () => undefined,
            finish: async () => {
              end();
            },
            close: async () => {
              end();
            },
            async *events() {
              await done;
              yield* [];
            },
          };
        },
      };
      const worker = new VoiceTrackWorker(client as never, provider);
      const controller = new AbortController();
      const current = { input, controller, track: {}, commits: [] };
      // Exercise the real consumer, including callback ordering and ASR cleanup.
      const consume = () =>
        (
          worker as unknown as { consume(...args: unknown[]): Promise<void> }
        ).consume(
          { room: {} },
          "voice_session_retry",
          {},
          input,
          { attributes: {} },
          controller.signal,
          current,
        );
      await expect(consume()).rejects.toThrow("ASR connection timed out");
      if (lost) oldest = 1200;
      await consume();
      expect(
        observations.filter((event) => event.kind === "track_started"),
      ).toHaveLength(1);
      expect(
        observations.filter((event) => event.kind === "track_ended"),
      ).toEqual([
        expect.objectContaining({
          start_offset_ms: oldest,
          end_offset_ms: oldest + 100,
        }),
      ]);
      expect(
        observations.filter((event) => event.kind === "input_gap"),
      ).toEqual(
        lost
          ? [
              expect.objectContaining({
                start_offset_ms: 1000,
                end_offset_ms: 1200,
              }),
            ]
          : [],
      );
    },
  );

  it("does not retry a failed consumer once job shutdown begins", async () => {
    let stopped = false;
    const wait = vi.fn(async () => undefined);

    await retryVoiceTrackConsumer({
      consume: async () => {
        throw new Error("dependency unavailable");
      },
      isStopped: () => stopped,
      onFailure: () => {
        stopped = true;
      },
      retryDelaysMs: [250],
      wait,
    });

    expect(wait).not.toHaveBeenCalled();
  });

  it("resets retry backoff after a healthy consumption interval", async () => {
    let now = 0;
    let attempts = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const delays: number[] = [];
    try {
      await retryVoiceTrackConsumer({
        consume: async () => {
          attempts++;
          if (attempts === 3) now += 60_000;
          if (attempts < 5) throw new Error("transient failure");
        },
        isStopped: () => false,
        onFailure: () => undefined,
        retryDelaysMs: [250, 500, 1_000, 2_000],
        wait: async (delay) => {
          delays.push(delay);
        },
      });
      expect(delays).toEqual([250, 500, 250, 500]);
    } finally {
      clock.mockRestore();
    }
  });

  it("reports a flush failure after the publisher stops instead of swallowing it", async () => {
    let stopped = false;
    const failure = new Error("ASR final drain timed out");
    const onFailure = vi.fn();
    const wait = vi.fn();
    await expect(
      retryVoiceTrackConsumer({
        consume: async () => {
          stopped = true;
          throw failure;
        },
        isStopped: () => stopped,
        onFailure,
        retryDelaysMs: [250],
        wait,
      }),
    ).rejects.toBe(failure);
    expect(onFailure).toHaveBeenCalledWith(failure, 0);
    expect(wait).not.toHaveBeenCalled();
  });

  it("fails the active consumer as soon as its event forwarder fails", async () => {
    const audioTask = new Promise<number>(() => undefined);
    const eventFailure = Promise.reject(new Error("TeamHub unavailable"));

    await expect(
      waitForAudioCompletionOrEventFailure(audioTask, eventFailure),
    ).rejects.toThrow("TeamHub unavailable");
  });

  it.each([
    ["asr", "hardware_control", AutoSubscribe.SUBSCRIBE_ALL],
    ["recorder", "hardware_control", AutoSubscribe.SUBSCRIBE_ALL],
    ["asr", "chat_dictation", AutoSubscribe.AUDIO_ONLY],
  ] as const)(
    "connects %s for %s and returns control to the SDK",
    async (role, purpose, subscription) => {
      let shutdownCallback: (() => Promise<void>) | undefined;
      const context = {
        addShutdownCallback: vi.fn((callback: () => Promise<void>) => {
          shutdownCallback = callback;
        }),
        connect: vi.fn(async () => undefined),
        job: {
          metadata: JSON.stringify({
            voice_purpose: purpose,
            voice_session_created_at: "2026-09-03T12:00:00Z",
          }),
          room: { name: "voice-voice_session_123" },
        },
        room: { on: vi.fn() },
      } as unknown as JobContext;
      const job =
        role === "recorder"
          ? runCaptureRecorder(context, {} as never)
          : new VoiceTrackWorker({} as never, {} as never).run(context);

      await expect(
        Promise.race([
          job,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error("entrypoint did not return")),
              20,
            ),
          ),
        ]),
      ).resolves.toBeUndefined();
      expect(context.connect).toHaveBeenCalledOnce();
      expect(context.connect).toHaveBeenCalledWith(undefined, subscription);
      expect(shutdownCallback).toBeTypeOf("function");
      await shutdownCallback?.();
    },
  );

  it("reports publisher absence only for a newer generation beyond the tolerance", () => {
    const ended = { generation: 1, inputEndedMs: 10_000 };
    expect(publisherAbsence(ended, 2, 10_251)).toEqual({
      startOffsetMs: 10_000,
      endOffsetMs: 10_251,
    });
    expect(publisherAbsence(ended, 2, 10_250)).toBeUndefined();
    expect(publisherAbsence(ended, 1, 20_000)).toBeUndefined();
    expect(publisherAbsence({ generation: 1 }, 2, 20_000)).toBeUndefined();
    expect(publisherAbsence(undefined, 2, 20_000)).toBeUndefined();
  });

  it("extracts only TeamHub VoiceSession rooms", () => {
    expect(voiceSessionFromRoom("voice-voice_session_123")).toBe(
      "voice_session_123",
    );
    expect(() => voiceSessionFromRoom("ordinary-room")).toThrow();
  });

  it("uses stable event IDs that include media identity", () => {
    const first = eventId("voice_session_1", 0, "final", 10, 20, "hello");
    expect(first).toBe(eventId("voice_session_1", 0, "final", 10, 20, "hello"));
    expect(first).not.toBe(
      eventId("voice_session_1", 1, "final", 10, 20, "hello"),
    );
    // Progress that commits further over the same words is a new event, not a conflict.
    expect(
      eventId("voice_session_1", 0, "progress", 10, 20, "hi", 500),
    ).not.toBe(eventId("voice_session_1", 0, "progress", 10, 20, "hi", 1000));
  });

  it("reports only committed ASR progress to TeamHub", async () => {
    const observations: Array<{
      kind: string;
      start_offset_ms: number;
      end_offset_ms: number;
      committed_through_ms?: number;
    }> = [];
    const client = {
      reportObservation: async (observation: (typeof observations)[number]) => {
        observations.push(observation);
        return { event_id: "voice-event", status: "accepted" as const };
      },
    };
    const worker = new VoiceTrackWorker(client as never, {} as never);
    const events: ASREvent[] = [
      {
        kind: "progress",
        startOffsetMs: 0,
        endOffsetMs: 640,
      },
      {
        kind: "progress",
        startOffsetMs: 0,
        endOffsetMs: 640,
        committedThroughMs: 640,
      },
      {
        kind: "final",
        startOffsetMs: 0,
        endOffsetMs: 640,
        text: "hello",
      },
      // The ASR provider rotates without changing the media epoch.
      ...[28_000, 56_000].map((startOffsetMs) => ({
        kind: "progress" as const,
        startOffsetMs,
        endOffsetMs: startOffsetMs + 3_000,
        committedThroughMs: startOffsetMs + 3_000,
      })),
    ];
    const stream = {
      async *events() {
        yield* events;
      },
    } as unknown as ASRStream;

    await (
      worker as unknown as {
        forwardEvents(
          voiceSessionId: string,
          epoch: number,
          epochStartMs: number,
          stream: ASRStream,
          signal: AbortSignal,
        ): Promise<void>;
      }
    ).forwardEvents(
      "voice_session_1",
      0,
      1_000,
      stream,
      new AbortController().signal,
    );

    expect(observations).toHaveLength(4);
    expect(observations[0]).toMatchObject({
      kind: "progress",
      start_offset_ms: 1_000,
      end_offset_ms: 1_640,
      committed_through_ms: 1_640,
    });
    expect(observations.slice(2)).toEqual([
      expect.objectContaining({
        start_offset_ms: 1_000,
        committed_through_ms: 32_000,
      }),
      expect.objectContaining({
        start_offset_ms: 1_000,
        committed_through_ms: 60_000,
      }),
    ]);
    expect(observations[1]).toMatchObject({
      kind: "final",
      start_offset_ms: 1_000,
      end_offset_ms: 1_640,
    });
  });

  it("restores the TeamHub VoiceSession epoch from dispatch metadata", () => {
    expect(
      voiceSessionCreatedAtFromMetadata(
        JSON.stringify({ voice_session_created_at: "2026-09-03T12:00:00Z" }),
      ),
    ).toBe(Date.parse("2026-09-03T12:00:00Z"));
    expect(() => voiceSessionCreatedAtFromMetadata("{}")).toThrow(
      "Voice Runtime dispatch metadata",
    );
  });

  it("bounds ASR final draining so a job can shut down", async () => {
    await expect(
      waitForASRFlush(
        { finish: async () => undefined },
        new Promise<void>(() => undefined),
        10,
      ),
    ).rejects.toThrow("ASR final drain timed out");
  });

  it("retries transient TeamHub final callback failures with the same observation", async () => {
    const observation = {
      event_id: "voice-event-1",
      voice_session_id: "voice_session_1",
      media_epoch: 0,
      lane: "live" as const,
      kind: "final" as const,
      text: "accepted final",
      start_offset_ms: 0,
      end_offset_ms: 100,
    };
    const received: (typeof observation)[] = [];
    const client = {
      reportObservation: async (value: typeof observation) => {
        received.push(value);
        if (received.length < 3) throw new TeamHubVoiceRuntimeError(500);
        return { event_id: value.event_id, status: "accepted" as const };
      },
    };

    await reportVoiceObservationWithRetry(client, observation, [0, 0]);

    expect(received).toEqual([observation, observation, observation]);
  });

  it("does not retry non-transient TeamHub callback failures", async () => {
    const client = {
      reportObservation: async () => {
        throw new TeamHubVoiceRuntimeError(400);
      },
    };
    await expect(
      reportVoiceObservationWithRetry(
        client,
        {
          event_id: "voice-event-1",
          voice_session_id: "voice_session_1",
          media_epoch: 0,
          lane: "live",
          kind: "progress",
          start_offset_ms: 0,
          end_offset_ms: 100,
        },
        [0, 0],
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("retries a transient epoch claim and gives up on a missing session", async () => {
    let calls = 0;
    const flaky = {
      claimMediaEpoch: async () => {
        if (++calls < 3) throw new TeamHubVoiceRuntimeError(503);
        return 7;
      },
    };
    await expect(
      claimVoiceMediaEpochWithRetry(flaky, "voice_session_1", [0, 0]),
    ).resolves.toBe(7);
    expect(calls).toBe(3);

    let missingCalls = 0;
    const missing = {
      claimMediaEpoch: async () => {
        missingCalls += 1;
        throw new TeamHubVoiceRuntimeError(404);
      },
    };
    await expect(
      claimVoiceMediaEpochWithRetry(missing, "voice_session_1", [0, 0]),
    ).rejects.toMatchObject({ status: 404 });
    expect(missingCalls).toBe(1);
  });

  it("gives a restarted job a fresh epoch for the same session", async () => {
    // One TeamHub counter outlives both worker instances, as PostgreSQL does.
    const teamHubClaims = claimEpochs();
    const observations: Array<{ kind: string; media_epoch: number }> = [];
    const client = {
      claimMediaEpoch: teamHubClaims,
      reportObservation: async (event: (typeof observations)[number]) => {
        observations.push(event);
        return { status: "accepted" };
      },
    };
    const provider = {
      open: async () => {
        let end!: () => void;
        const done = new Promise<void>((resolve) => {
          end = resolve;
        });
        return {
          sendPCM: async () => undefined,
          finish: async () => end(),
          close: async () => end(),
          async *events() {
            await done;
            yield* [];
          },
        };
      },
    };
    const consumeOneTrack = async (worker: VoiceTrackWorker) => {
      let sent = false;
      const input = {
        waitForFirstFrame: async () => undefined,
        oldestRetainedAtMs: () => 1000,
        firstFrameAtMs: () => 1000,
        takeDroppedSamples: () => 0,
        next: async () => {
          if (sent) return undefined;
          sent = true;
          return {
            data: new Int16Array(1600),
            samplesPerChannel: 1600,
            sampleRate: 16000,
          };
        },
        stop: () => undefined,
      };
      const controller = new AbortController();
      await (
        worker as unknown as { consume(...args: unknown[]): Promise<void> }
      ).consume(
        { room: {} },
        "voice_session_restart",
        {},
        input,
        { attributes: {} },
        controller.signal,
        { input, controller, track: {}, commits: [] },
      );
    };

    await consumeOneTrack(new VoiceTrackWorker(client as never, provider));
    const beforeRestart = observations.length;
    await consumeOneTrack(new VoiceTrackWorker(client as never, provider));

    expect(
      observations
        .filter((event) => event.kind === "track_started")
        .map((event) => event.media_epoch),
    ).toEqual([0, 1]);
    expect(
      observations.slice(beforeRestart).map((event) => event.media_epoch),
    ).toEqual(observations.slice(beforeRestart).map(() => 1));
  });

  const runDictationConsume = (options: {
    asrFlushTimeoutMs?: number;
    finishDelayMs?: number;
    closeDelayMs?: number;
  }) => {
    const observations: { kind: string; failure_code?: string }[] = [];
    const client = {
      claimMediaEpoch: vi.fn(async () => ({ media_epoch: 0 })),
      reportObservation: vi.fn(
        async (obs: { kind: string; failure_code?: string }) => {
          observations.push(obs);
          return { accepted: true, voice_session_status: "active" };
        },
      ),
    };
    const provider = {
      open: async (signal: AbortSignal) => {
        let end!: () => void;
        const done = new Promise<void>((resolve) => {
          end = resolve;
        });
        signal.addEventListener("abort", () => end(), { once: true });
        return {
          sendPCM: async () => undefined,
          finalize: async () => undefined,
          finish: async () => {
            if (options.finishDelayMs === undefined) {
              await new Promise<void>((resolve) => {
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
              return;
            }
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                end();
                resolve();
              }, options.finishDelayMs);
              signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            });
          },
          close: async () => {
            if (options.closeDelayMs) {
              await new Promise<void>((resolve) =>
                setTimeout(resolve, options.closeDelayMs),
              );
            }
            end();
          },
          async *events() {
            await done;
            yield* [];
          },
        };
      },
    };
    const worker = new VoiceTrackWorker(
      client as never,
      provider,
      undefined,
      options.asrFlushTimeoutMs === undefined
        ? undefined
        : { asrFlushTimeoutMs: options.asrFlushTimeoutMs },
    );
    (worker as unknown as { dictation: boolean }).dictation = true;
    let sent = false;
    const input = {
      waitForFirstFrame: async () => undefined,
      oldestRetainedAtMs: () => 1000,
      firstFrameAtMs: () => 1000,
      takeDroppedSamples: () => 0,
      next: async () => {
        if (sent) return undefined;
        sent = true;
        return {
          data: new Int16Array(1600),
          samplesPerChannel: 1600,
          sampleRate: 16000,
        };
      },
      stop: () => undefined,
    };
    const controller = new AbortController();
    const promise = (
      worker as unknown as { consume(...args: unknown[]): Promise<void> }
    ).consume(
      { room: {} },
      "voice_session_dictation_timeout",
      {},
      input,
      { attributes: {} },
      controller.signal,
      { input, controller, track: {}, commits: [] },
    );
    return { promise, observations };
  };

  it("propagates an explicit asrFlushTimeoutMs to DictationASRStream", async () => {
    const startedAt = Date.now();
    const { promise } = runDictationConsume({ asrFlushTimeoutMs: 60 });
    await expect(promise).rejects.toMatchObject({
      code: "dictation_unconfirmed",
    });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("keeps the 12s dictation flush timeout for Cloud jobs when asrFlushTimeoutMs is unset", async () => {
    vi.useFakeTimers();
    try {
      // A 6s Soniox dictation flush must not fail at the 5s non-dictation default.
      const succeeding = runDictationConsume({ finishDelayMs: 6_000 });
      await vi.advanceTimersByTimeAsync(6_000);
      await expect(succeeding.promise).resolves.toBeUndefined();

      // A stalled cloud flush stays pending past 11.5s and fails at 12s.
      const stalled = runDictationConsume({});
      let settled = false;
      stalled.promise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      const expectation = expect(stalled.promise).rejects.toMatchObject({
        code: "dictation_unconfirmed",
      });
      await vi.advanceTimersByTimeAsync(11_500);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(600);
      await expectation;
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives waitForASRFlush headroom above localAsrFlushTimeoutMs for local dictation", async () => {
    vi.useFakeTimers();
    try {
      // A 19.5s local drain plus 600ms close exceeds 20s total wall time and
      // must finish cleanly instead of hitting asr_finish_timeout at 20s.
      const slowLocal = runDictationConsume({
        asrFlushTimeoutMs: localAsrFlushTimeoutMs,
        finishDelayMs: 19_500,
        closeDelayMs: 600,
      });
      await vi.advanceTimersByTimeAsync(20_200);
      await expect(slowLocal.promise).resolves.toBeUndefined();

      // A stalled local flush fails with dictation_unconfirmed at 20s rather
      // than racing into asr_finish_timeout.
      const stalledLocal = runDictationConsume({
        asrFlushTimeoutMs: localAsrFlushTimeoutMs,
      });
      const expectation = expect(stalledLocal.promise).rejects.toMatchObject({
        code: "dictation_unconfirmed",
      });
      await vi.advanceTimersByTimeAsync(20_100);
      await expectation;
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears linger.voice_asr_loading in releaseConsumer when local ASR warm-up fails", async () => {
    const attributeHistory: Array<Record<string, string>> = [];
    const currentAttributes: Record<string, string> = {};
    const setAttributes = vi.fn(async (patch: Record<string, string>) => {
      attributeHistory.push(patch);
      Object.assign(currentAttributes, patch);
    });
    const client = {
      claimMediaEpoch: claimEpochs(),
      reportObservation: vi.fn(async () => ({
        status: "accepted",
      })),
    };
    let loading = true;
    let settleEngine!: () => void;
    const engineSettledPromise = new Promise<void>((resolve) => {
      settleEngine = resolve;
    });
    const warmupFailure = new VoiceFailure(
      "local_asr_model_sidecar_http_500",
      "local speech sidecar warm-up failed",
    );
    const provider = {
      engineLoading: () => loading,
      engineSettled: () => engineSettledPromise,
      open: async () => ({
        sendPCM: async () => undefined,
        finish: async () => undefined,
        close: async () => undefined,
        async *events(): AsyncIterable<ASREvent> {
          // Simulate LocalASRStream.failWith rejecting eventTask before
          // engineSettled().then(refreshReadiness) can run.
          await Promise.resolve();
          loading = false;
          settleEngine();
          throw warmupFailure;
          yield* [];
        },
      }),
    };
    const worker = new VoiceTrackWorker(client as never, provider);
    const input = {
      waitForFirstFrame: async () => undefined,
      oldestRetainedAtMs: () => 1_000,
      firstFrameAtMs: () => 1_000,
      takeDroppedSamples: () => 0,
      next: async () =>
        new Promise<undefined>((resolve) => {
          setTimeout(() => resolve(undefined), 500);
        }),
      stop: () => undefined,
    };
    const controller = new AbortController();
    await expect(
      (
        worker as unknown as { consume(...args: unknown[]): Promise<void> }
      ).consume(
        { room: { localParticipant: { setAttributes } } },
        "voice_session_local_warmup_fail",
        { sid: "mic-track" },
        input,
        { attributes: { "linger.voice_generation": "3" } },
        controller.signal,
        { input, controller, track: { sid: "mic-track" }, commits: [] },
      ),
    ).rejects.toBe(warmupFailure);

    expect(attributeHistory[0]).toMatchObject({
      "linger.voice_ready_generation": "3",
      "linger.voice_asr_loading": "1",
    });
    expect(attributeHistory.at(-1)).toEqual({
      "linger.voice_ready_generation": "0",
      "linger.voice_ready_track": "",
      "linger.voice_ready_at": "0",
      "linger.voice_asr_loading": "",
    });
    expect(currentAttributes["linger.voice_asr_loading"]).toBe("");
  });
});
