import { createHash } from "node:crypto";

import type { JobContext } from "@livekit/agents";
import { AutoSubscribe, log } from "@livekit/agents";
import {
  AudioStream,
  type AudioFrame,
  RemoteAudioTrack,
  RoomEvent,
  TrackSource,
  type RemoteParticipant,
} from "@livekit/rtc-node";
import {
  TeamHubVoiceRuntimeClient,
  TeamHubVoiceRuntimeError,
  type VoiceObservation,
} from "@linger/wire-contracts/teamhub-internal/client";
import type { components as PublicComponents } from "@linger/wire-contracts/teamhub-public/types";

import type { ASRProvider, ASRStream } from "./asr.js";
import {
  defaultDictationFlushTimeoutMs,
  DictationASRStream,
} from "./dictation-asr.js";
import { asError } from "@linger/service-kit";
import { VoiceFailure } from "./voice-failure.js";
import { isLocalModelFailure } from "./local-asr.js";
import {
  DictationBargeInGate,
  parseClientDictationTtsPacket,
  type DictationTtsController,
} from "./dictation-tts.js";
import {
  SileroSpeechActivityDetector,
  type SpeechActivityDetector,
} from "./voice-activity.js";

const defaultAsrFlushTimeoutMs = 5_000;
export const localAsrFlushTimeoutMs = 20_000;
/**
 * Local speech decodes queued segments serially on the owner's machine.
 * Give recording stop up to 45 s to drain backlog; during shutdown the
 * absolute 65 s deadline bounds finish + event drain while reserving budget
 * for the final track_ended callback. Dictation keeps localAsrFlushTimeoutMs.
 */
export const localRecordingAsrFlushTimeoutMs = 45_000;
const dictationOuterFlushFloorMs = 20_000;
const dictationOuterFlushHeadroomMs = 2_000;
const teamHubCallbackBudgetMs = 8_000;
/**
 * Reserves budget at the end of shutdown for reportTrackEnded (8 s), an
 * in-flight readinessUpdate (up to 1 s), and releaseConsumer cleanup.
 */
export const shutdownTailReserveMs = teamHubCallbackBudgetMs + 2_000;
export const shutdownFlushTimeoutMs = 65_000;
const asrDrainTimeoutMs = 30_000;
const minimumAsrDrainReserveMs = teamHubCallbackBudgetMs;
export const teamHubCallbackRetryDelaysMs = [
  100, 250, 500, 1_000, 2_000, 4_000,
] as const;
const maximumLocalAsrFailures = 3;
const trackConsumerRetryDelaysMs = [
  250, 500, 1_000, 2_000, 4_000, 8_000,
] as const;
// Frames wait here while an ASR connection is (re)built; the Capture recorder
// keeps archiving meanwhile, so dropping them would open an input hole in the
// live transcript.
const maximumBufferedInputSeconds = 20;
const publisherAbsenceToleranceMs = 250;
const firstFrameWaitMs = 500;
export const dictationCommitTopic = "linger.voice.dictation.commit";
const maximumDictationCommitRequests = 1_024;

interface CurrentVoiceTrack {
  track: RemoteAudioTrack;
  controller: AbortController;
  input: TrackAudioInput;
  dictation?: DictationASRStream;
  commits: Array<{ requestId: string; throughSample: number }>;
  failure?: Error;
  started?: boolean;
  confirmedThroughMs?: number;
  retryFromMs?: number;
}

export class VoiceTrackWorker {
  private readonly active = new Set<Promise<void>>();
  private readonly shutdownController = new AbortController();
  private shutdownDeadlineMs?: number;
  private sessionCreatedAtMs = 0;
  private currentTrack?: CurrentVoiceTrack;
  private trackTail: Promise<void> = Promise.resolve();
  private shutdownFailed = false;
  private lastPublisher?: { generation: number; inputEndedMs?: number };
  private dictation = false;
  private poisonedGeneration = -1;
  private readonly dictationCommitIds = new Set<string>();

  private readonly asrFlushTimeoutMs: number;
  private readonly dictationFlushTimeoutMs?: number;
  private readonly dictationTts?: DictationTtsController;
  private readonly createBargeInVad: () => Promise<
    SpeechActivityDetector | undefined
  >;

  constructor(
    private readonly client: TeamHubVoiceRuntimeClient,
    private readonly asr: ASRProvider,
    private readonly onUnconfirmedShutdown: () => never = () => {
      throw new Error("Voice Runtime shutdown has unconfirmed transcript");
    },
    options?: {
      readonly asrFlushTimeoutMs?: number;
      readonly dictationTts?: DictationTtsController;
      readonly createBargeInVad?: () => Promise<
        SpeechActivityDetector | undefined
      >;
    },
  ) {
    this.asrFlushTimeoutMs =
      options?.asrFlushTimeoutMs ?? defaultAsrFlushTimeoutMs;
    this.dictationFlushTimeoutMs = options?.asrFlushTimeoutMs;
    this.dictationTts = options?.dictationTts;
    this.createBargeInVad =
      options?.createBargeInVad ??
      (() =>
        SileroSpeechActivityDetector.openPrewarmed().catch(() => undefined));
  }

  async run(ctx: JobContext): Promise<void> {
    const roomName = ctx.job.room?.name;
    if (!roomName) throw new Error("Voice Runtime job is missing a Room name");
    const voiceSessionId = voiceSessionFromRoom(roomName);
    this.sessionCreatedAtMs = voiceSessionCreatedAtFromMetadata(
      ctx.job.metadata,
    );
    const purpose = voicePurposeFromMetadata(ctx.job.metadata);
    this.dictation = purpose === "chat_dictation";
    if (this.dictation)
      ctx.room.on(
        RoomEvent.DataReceived,
        (payload, participant, _kind, topic) => {
          if (this.dictationTts && !this.shutdownController.signal.aborted) {
            const ttsPacket = parseClientDictationTtsPacket(
              payload,
              participant?.identity,
              `publisher-${voiceSessionId}`,
              topic,
            );
            if (ttsPacket) {
              if (ttsPacket.type === "tts_speak") {
                void this.dictationTts.speak(ttsPacket);
              } else {
                this.dictationTts.cancel(ttsPacket.reason);
                // A sent user turn means a reply follows within seconds; reload
                // an evicted model now instead of after the reply arrives.
                if (ttsPacket.reason === "user_turn") this.dictationTts.warm();
              }
              return;
            }
          }
          const requestId = serverDictationCommitRequest(
            payload,
            participant,
            topic,
          );
          const current = this.currentTrack;
          if (
            !requestId ||
            !current ||
            current.controller.signal.aborted ||
            this.shutdownController.signal.aborted ||
            this.dictationCommitIds.has(requestId)
          )
            return;
          if (this.dictationCommitIds.size >= maximumDictationCommitRequests) {
            current.failure = new VoiceFailure(
              "dictation_commit_limit",
              "Dictation commit request limit exceeded",
            );
            current.controller.abort();
            return;
          }
          this.dictationCommitIds.add(requestId);
          // Include audio already received, even when it is waiting behind the
          // previous turn's ASR flush. A retry of this request never cuts later audio.
          current.commits.push({
            requestId,
            throughSample: current.input.receivedSamples,
          });
          void this.drainDictationCommits(current).catch(() =>
            current.controller.abort(),
          );
        },
      );
    ctx.room.on(
      RoomEvent.TrackSubscribed,
      (track, publication, participant) => {
        if (
          !(track instanceof RemoteAudioTrack) ||
          participant.identity !== `publisher-${voiceSessionId}` ||
          publication.source !== TrackSource.SOURCE_MICROPHONE ||
          this.shutdownController.signal.aborted ||
          this.currentTrack?.track === track
        )
          return;
        const generation = Number(
          participant.attributes?.["linger.voice_generation"] ?? 0,
        );
        if (this.dictation && generation <= this.poisonedGeneration) return;
        this.currentTrack?.controller.abort();
        const controller = new AbortController();
        // Subscribe to audio immediately. The consumer may still be waiting for
        // the previous track to drain or for its ASR connection; those frames
        // are retained here instead of being lost before the stream exists.
        const input = new TrackAudioInput(track);
        const current: CurrentVoiceTrack = {
          track,
          controller,
          input,
          commits: [],
        };
        this.currentTrack = current;
        const consume = () =>
          this.consume(
            ctx,
            voiceSessionId,
            track,
            input,
            participant,
            controller.signal,
            current,
          );
        const task = this.trackTail
          .then(() =>
            this.dictation
              ? consume()
              : retryVoiceTrackConsumer({
                  consume,
                  isStopped: () => controller.signal.aborted,
                  onFailure: async (error, retryInMs) => {
                    const failureCode = voiceTrackFailureCode(error);
                    log().warn(
                      {
                        errorClass:
                          error instanceof Error ? error.name : "Error",
                        failureCode,
                        retryInMs,
                        voiceSessionId,
                      },
                      retryInMs === 0
                        ? "Voice Runtime track flush failed"
                        : "Voice Runtime track consumer failed; retrying",
                    );
                    if (
                      retryInMs > 0 &&
                      !controller.signal.aborted &&
                      !this.shutdownController.signal.aborted
                    ) {
                      await this.publishAsrFailure(
                        ctx,
                        generation,
                        failureCode,
                        false,
                      );
                    }
                  },
                  retryDelaysMs: trackConsumerRetryDelaysMs,
                  giveUp: giveUpOnVoiceAsrFailure,
                  wait: (delayMs) =>
                    waitForAbortableDelay(delayMs, controller.signal),
                }),
          )
          .catch(async (error: unknown) => {
            this.shutdownFailed = true;
            const failureCode = voiceTrackFailureCode(error);
            if (this.dictation) {
              this.poisonedGeneration = Math.max(
                this.poisonedGeneration,
                generation,
              );
              controller.abort();
              await this.publishAsrFailure(ctx, generation, failureCode, true);
            } else if (
              !this.shutdownController.signal.aborted &&
              !controller.signal.aborted
            ) {
              controller.abort();
              await this.publishAsrFailure(ctx, generation, failureCode, true);
            }
            log().error(
              {
                errorClass: error instanceof Error ? error.name : "Error",
                failureCode,
                voiceSessionId,
              },
              "Voice Runtime track consumer failed",
            );
          })
          .finally(async () => {
            this.active.delete(task);
            await input.release();
          });
        this.active.add(task);
        this.trackTail = task;
      },
    );
    ctx.room.on(RoomEvent.TrackUnsubscribed, (track) => {
      if (this.currentTrack?.track === track) {
        this.currentTrack.controller.abort();
        this.currentTrack = undefined;
      }
    });
    // Recording Rooms grant only microphone publishing. Subscribe on join
    // so the SDK does not negotiate the microphone after connecting.
    await ctx.connect(
      undefined,
      purpose === "hardware_control"
        ? AutoSubscribe.SUBSCRIBE_ALL
        : AutoSubscribe.AUDIO_ONLY,
    );
    if (this.dictation && this.dictationTts) {
      // Pre-publish the reply track on room join so the first reply plays
      // without waiting for track negotiation.
      void this.dictationTts.prepublish().catch(() => undefined);
    }
    let lastPublisherAt = Date.now();
    const idleTimer = setInterval(() => {
      if (
        [...ctx.room.remoteParticipants.values()].some(
          (participant) =>
            participant.identity === `publisher-${voiceSessionId}`,
        )
      ) {
        lastPublisherAt = Date.now();
      } else if (Date.now() - lastPublisherAt >= 60_000) {
        clearInterval(idleTimer);
        ctx.shutdown("voice publisher absent");
      }
    }, 1_000);
    ctx.addShutdownCallback(async () => {
      clearInterval(idleTimer);
      this.shutdownDeadlineMs = Date.now() + shutdownFlushTimeoutMs;
      this.shutdownController.abort();
      this.currentTrack?.controller.abort();
      await this.dictationTts?.close().catch(() => undefined);
      try {
        await withTimeout(
          Promise.all(this.active),
          shutdownFlushTimeoutMs,
          "Voice Runtime shutdown flush timed out",
        );
      } catch {
        this.shutdownFailed = true;
      }
      if (this.shutdownFailed) {
        log().error(
          { failureCode: "transcript_unconfirmed" },
          "Voice Runtime shutdown could not confirm transcript",
        );
        this.onUnconfirmedShutdown();
      }
    });
  }

  private async drainDictationCommits(current: CurrentVoiceTrack) {
    const stream = current.dictation;
    if (!stream) return;
    const pending: Promise<void>[] = [];
    while (
      current.commits[0] &&
      current.commits[0].throughSample <= stream.processedSamples
    ) {
      pending.push(stream.commit(current.commits.shift()!.requestId));
    }
    await Promise.all(pending);
  }

  private async consume(
    ctx: JobContext,
    voiceSessionId: string,
    track: RemoteAudioTrack,
    input: TrackAudioInput,
    participant: RemoteParticipant,
    inputSignal: AbortSignal,
    current: CurrentVoiceTrack,
  ) {
    const controller = new AbortController();
    let asr: ASRStream | undefined;
    let bargeInGate: DictationBargeInGate | undefined;
    let audioTask: Promise<number> | undefined;
    let eventTask: Promise<void> | undefined;
    let readinessTimer: ReturnType<typeof setInterval> | undefined;
    let readinessUpdate: Promise<void> | undefined;
    const publisherGeneration = Number(
      participant.attributes?.["linger.voice_generation"] ?? 0,
    );
    if (!Number.isSafeInteger(publisherGeneration) || publisherGeneration < 0)
      throw new Error("Voice publisher generation is invalid");
    // Every attempt opens its own coverage stream. TeamHub hands out the
    // number so a job restarted mid-session never reuses an earlier job's.
    const epoch = await claimVoiceMediaEpochWithRetry(
      this.client,
      voiceSessionId,
    );
    const epochStartMs = await this.startEpoch(
      voiceSessionId,
      epoch,
      input,
      inputSignal,
      current,
      publisherGeneration,
    );
    try {
      const opened = await withTimeout<ASRStream>(
        this.dictation
          ? DictationASRStream.open(
              this.asr,
              controller.signal,
              this.dictationFlushTimeoutMs,
            )
          : this.asr.open(controller.signal),
        5_000,
        "ASR connection timed out",
        "asr_connect_timeout",
      );
      asr = opened;
      if (asr instanceof DictationASRStream) current.dictation = asr;
      if (publisherGeneration > 0) {
        const renewReadiness = this.readinessRenewal(
          ctx,
          track,
          publisherGeneration,
        );
        await withTimeout(
          renewReadiness(true),
          5_000,
          "Voice input readiness timed out",
        );
        const refreshReadiness = () => {
          if (controller.signal.aborted || readinessUpdate) return;
          readinessUpdate = withTimeout(
            renewReadiness(),
            1_000,
            "Voice input readiness refresh timed out",
          )
            .catch(() => {
              log().warn(
                { voiceSessionId, failureCode: "readiness_refresh_failed" },
                "Voice Runtime readiness refresh failed",
              );
            })
            .finally(() => {
              readinessUpdate = undefined;
            });
        };
        readinessTimer = setInterval(refreshReadiness, 2_000);
        // Say at once that a loading speech model became ready, instead of at
        // the next renewal.
        if (this.asr.engineLoading?.())
          void this.asr.engineSettled?.().then(async () => {
            await readinessUpdate;
            refreshReadiness();
          });
      }
      if (this.dictation && this.dictationTts) {
        const tts = this.dictationTts;
        // Load the reply voice once the speech model has settled: both loads
        // compete for the same CPU, and the first words are needed before the
        // first reply.
        void (this.asr.engineSettled?.() ?? Promise.resolve()).then(() =>
          tts.warm(),
        );
        const detector = await this.createBargeInVad();
        bargeInGate = new DictationBargeInGate({
          detector,
          isPlaybackActive: () => tts.isAudioActive,
          onPause: () => tts.pause(),
          onResume: () => tts.resume(),
          onBargeIn: () => tts.cancel("barge_in"),
        });
      }
      eventTask = this.forwardEvents(
        voiceSessionId,
        epoch,
        epochStartMs,
        opened,
        controller.signal,
        current,
      );
      audioTask = forwardAudioFrames(
        input,
        opened,
        inputSignal,
        controller.signal,
        this.dictation ? () => this.drainDictationCommits(current) : undefined,
        bargeInGate,
      );
      const offsetMs = await waitForAudioCompletionOrEventFailure(
        audioTask,
        eventTask,
      );
      if (current.failure) throw current.failure;
      await waitForASRFlush(
        opened,
        eventTask,
        this.dictation
          ? Math.max(
              dictationOuterFlushFloorMs,
              (this.dictationFlushTimeoutMs ?? defaultDictationFlushTimeoutMs) +
                dictationOuterFlushHeadroomMs,
            )
          : this.asrFlushTimeoutMs,
        asrDrainTimeoutMs,
        () =>
          this.shutdownDeadlineMs === undefined
            ? undefined
            : this.shutdownDeadlineMs - shutdownTailReserveMs,
      );
      await this.reportTrackEnded(
        voiceSessionId,
        epoch,
        epochStartMs,
        offsetMs,
        publisherGeneration,
      );
    } catch (error) {
      // The outer retry cannot replay this attempt's unconfirmed PCM. Keep
      // that exact uncertainty separate from the physical track lifecycle.
      current.retryFromMs = current.confirmedThroughMs ?? epochStartMs;
      throw error;
    } finally {
      current.dictation = undefined;
      controller.abort();
      clearInterval(readinessTimer);
      await readinessUpdate;
      await this.releaseConsumer(
        ctx,
        publisherGeneration,
        asr,
        audioTask,
        eventTask,
      );
      bargeInGate?.close();
    }
  }

  /**
   * Anchors this consumer's media epoch on the retained audio and reports
   * the track start, a publisher absence, and an input gap it follows.
   * Returns the epoch start as a session offset.
   */
  private async startEpoch(
    voiceSessionId: string,
    epoch: number,
    input: TrackAudioInput,
    inputSignal: AbortSignal,
    current: CurrentVoiceTrack,
    publisherGeneration: number,
  ): Promise<number> {
    // A subscription usually precedes its first RTP frame by a few hundred
    // milliseconds. Wait briefly so the clocks below anchor on real audio.
    await input.waitForFirstFrame(firstFrameWaitMs, inputSignal);
    // The epoch clock starts when the oldest retained frame arrived, so audio
    // buffered while a previous consumer drained or this ASR connection opened
    // keeps its wall-clock position instead of shifting later. Drops before
    // this instant are already behind the clock; any later drop must fail the
    // consumer, so the counter is taken in the same synchronous tick.
    const now = Date.now();
    const sessionOffset = (at: number) =>
      Math.max(0, Math.round(at - this.sessionCreatedAtMs));
    const droppedSamples = input.takeDroppedSamples();
    if (droppedSamples > 0 && this.dictation)
      throw new VoiceFailure(
        "dictation_audio_backlog",
        "Dictation audio backlog exceeded",
      );
    // An overflowed window is still full: every frame arriving while this
    // consumer opens its ASR connection would push out one it has not sent,
    // so starting from the oldest frame fails every retry. Start from live
    // input instead; the skipped audio becomes part of the input gap below.
    if (droppedSamples > 0) input.discardRetained();
    const epochStartMs = sessionOffset(input.oldestRetainedAtMs() ?? now);
    // Absence ends when the publisher's first frame reached this runtime,
    // even if the bounded queue has since dropped it. Dropped audio is an
    // input hole for integrity recovery, never a publisher_absent gap.
    const absence =
      !current.started &&
      publisherAbsence(
        this.lastPublisher,
        publisherGeneration,
        sessionOffset(input.firstFrameAtMs() ?? now),
      );
    if (absence) {
      // A new browser publisher generation after a cleanly ended input proves
      // that no microphone was publishing in between. the recorder kept archiving
      // silence there, so TeamHub must record the interval as a capture gap.
      await this.report({
        eventId: eventId(
          voiceSessionId,
          epoch,
          "publisher_absent",
          absence.startOffsetMs,
          absence.endOffsetMs,
        ),
        voiceSessionId,
        mediaEpoch: epoch,
        lane: "live",
        kind: "publisher_absent",
        ...absence,
      });
    }
    if (!current.started)
      await this.report({
        eventId: eventId(
          voiceSessionId,
          epoch,
          "track_started",
          epochStartMs,
          epochStartMs,
        ),
        voiceSessionId,
        mediaEpoch: epoch,
        lane: "live",
        kind: "track_started",
        startOffsetMs: epochStartMs,
        endOffsetMs: epochStartMs,
      });
    current.started = true;
    this.lastPublisher = { generation: publisherGeneration };
    const uncertainFrom =
      current.retryFromMs ??
      (droppedSamples > 0
        ? sessionOffset(input.firstFrameAtMs() ?? now)
        : epochStartMs);
    if (!this.dictation && uncertainFrom < epochStartMs) {
      await this.report({
        eventId: eventId(
          voiceSessionId,
          epoch,
          "input_gap",
          uncertainFrom,
          epochStartMs,
        ),
        voiceSessionId,
        mediaEpoch: epoch,
        lane: "live",
        kind: "input_gap",
        startOffsetMs: uncertainFrom,
        endOffsetMs: epochStartMs,
      });
    }
    current.retryFromMs = undefined;
    current.confirmedThroughMs = epochStartMs;
    return epochStartMs;
  }

  /** Publishes an ASR failure attribute snapshot scoped to the publisher generation. */
  private async publishAsrFailure(
    ctx: JobContext,
    generation: number,
    failureCode: string,
    terminal: boolean,
  ) {
    await withTimeout(
      ctx.room.localParticipant?.setAttributes({
        "linger.voice_asr_loading": "",
        "linger.voice_asr_failure_code": failureCode,
        "linger.voice_asr_failure_terminal": terminal ? "true" : "false",
        "linger.voice_asr_failure_generation": String(generation),
        ...(this.dictation && terminal
          ? {
              // Clients that predate the code read only this flag.
              "linger.voice_dictation_failure": "transcript_unconfirmed",
              "linger.voice_dictation_failure_code": failureCode,
              "linger.voice_dictation_failure_generation": String(generation),
            }
          : {}),
      }) ?? Promise.resolve(),
      1_000,
      "Voice ASR failure report timed out",
    ).catch(() => undefined);
  }

  /** Publishes that this runtime is ready for the publisher's generation. */
  private readinessRenewal(
    ctx: JobContext,
    track: RemoteAudioTrack,
    publisherGeneration: number,
  ): (resetFailure?: boolean) => Promise<void> {
    const local = ctx.room.localParticipant;
    if (!local) throw new Error("Voice Runtime participant is unavailable");
    if (!track.sid) throw new Error("Voice publisher track is unavailable");
    const trackSid = track.sid;
    return (resetFailure = false) =>
      local.setAttributes({
        "linger.voice_ready_generation": String(publisherGeneration),
        "linger.voice_ready_track": trackSid,
        "linger.voice_ready_at": String(Date.now()),
        "linger.voice_purpose": this.dictation
          ? "chat_dictation"
          : "hardware_control",
        // "1" while a speech engine that loads after open (local speech) is
        // still loading its model, so the client can say so instead of
        // Listening.
        ...(this.asr.engineLoading
          ? {
              "linger.voice_asr_loading": this.asr.engineLoading() ? "1" : "",
            }
          : {}),
        ...(resetFailure
          ? {
              "linger.voice_asr_failure_code": "",
              "linger.voice_asr_failure_terminal": "",
              "linger.voice_asr_failure_generation": "",
              ...(this.dictation
                ? {
                    "linger.voice_dictation_failure": "",
                    "linger.voice_dictation_failure_code": "",
                    "linger.voice_dictation_failure_generation": "",
                  }
                : {}),
            }
          : {}),
      });
  }

  private async reportTrackEnded(
    voiceSessionId: string,
    epoch: number,
    epochStartMs: number,
    offsetMs: number,
    publisherGeneration: number,
  ) {
    await this.report({
      eventId: eventId(
        voiceSessionId,
        epoch,
        "track_ended",
        epochStartMs + offsetMs,
        epochStartMs + offsetMs,
      ),
      voiceSessionId,
      mediaEpoch: epoch,
      lane: "live",
      kind: "track_ended",
      startOffsetMs: epochStartMs,
      endOffsetMs: epochStartMs + offsetMs,
    });
    this.lastPublisher = {
      generation: publisherGeneration,
      inputEndedMs: epochStartMs + offsetMs,
    };
  }

  /** Withdraws readiness, closes the ASR stream and briefly drains its tasks. */
  private async releaseConsumer(
    ctx: JobContext,
    publisherGeneration: number,
    asr: ASRStream | undefined,
    audioTask: Promise<number> | undefined,
    eventTask: Promise<void> | undefined,
  ) {
    if (publisherGeneration > 0 && ctx.room.localParticipant) {
      await withTimeout(
        ctx.room.localParticipant.setAttributes({
          "linger.voice_ready_generation": "0",
          "linger.voice_ready_track": "",
          "linger.voice_ready_at": "0",
          "linger.voice_asr_loading": "",
        }),
        1_000,
        "Voice input readiness reset timed out",
      ).catch(() => undefined);
    }
    await asr?.close().catch(() => undefined);
    await Promise.race([
      audioTask?.catch(() => undefined) ?? Promise.resolve(),
      new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
    ]);
    await Promise.race([
      eventTask?.catch(() => undefined) ?? Promise.resolve(),
      new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
    ]);
  }

  private async forwardEvents(
    voiceSessionId: string,
    epoch: number,
    epochStartMs: number,
    stream: ASRStream,
    signal: AbortSignal,
    current?: CurrentVoiceTrack,
  ) {
    let reportedThroughMs = -500;
    for await (const event of stream.events()) {
      if (signal.aborted) return;
      if (event.kind === "utterance_end" || event.kind === "finalization_ack")
        throw new Error("ASR utterance endpoint escaped dictation boundary");
      if (event.kind === "progress" && event.committedThroughMs === undefined) {
        continue;
      }
      if (
        event.kind === "progress" &&
        event.committedThroughMs !== undefined &&
        event.committedThroughMs - reportedThroughMs < 500
      ) {
        continue;
      }
      if (event.kind === "progress" && event.committedThroughMs !== undefined) {
        reportedThroughMs = event.committedThroughMs;
      }
      // Provider rotations stay within this media epoch. Coverage has one
      // fixed origin per epoch; only transcript windows move with rotations.
      const startOffsetMs =
        event.kind === "progress"
          ? epochStartMs
          : epochStartMs + event.startOffsetMs;
      await this.report({
        eventId: eventId(
          voiceSessionId,
          epoch,
          event.kind,
          startOffsetMs,
          epochStartMs + event.endOffsetMs,
          event.text,
          event.committedThroughMs,
        ),
        voiceSessionId,
        mediaEpoch: epoch,
        lane: "live",
        kind: event.kind,
        startOffsetMs,
        endOffsetMs: epochStartMs + event.endOffsetMs,
        committedThroughMs:
          event.committedThroughMs === undefined
            ? undefined
            : epochStartMs + event.committedThroughMs,
        text: event.text,
        speakerId: event.speakerId,
      });
      if (current && event.committedThroughMs !== undefined)
        current.confirmedThroughMs = epochStartMs + event.committedThroughMs;
    }
  }

  private async report(input: {
    eventId: string;
    voiceSessionId: string;
    mediaEpoch: number;
    lane: "live" | "recovery";
    kind: VoiceObservation["kind"];
    startOffsetMs: number;
    endOffsetMs: number;
    committedThroughMs?: number;
    text?: string;
    speakerId?: string;
  }) {
    const observation: VoiceObservation = {
      event_id: input.eventId,
      voice_session_id: input.voiceSessionId,
      media_epoch: input.mediaEpoch,
      lane: input.lane,
      kind: input.kind,
      start_offset_ms: input.startOffsetMs,
      end_offset_ms: input.endOffsetMs,
    };
    if (input.committedThroughMs !== undefined) {
      observation.committed_through_ms = input.committedThroughMs;
    }
    if (input.text !== undefined) observation.text = input.text;
    if (input.speakerId) observation.speaker_id = input.speakerId;
    await reportVoiceObservationWithRetry(this.client, observation);
  }
}

// One subscribed track owns one input for its whole lifetime. Consumers attach
// and detach across ASR rebuilds; frames that no consumer has sent yet stay
// queued so a rebuild resumes from the exact sample where the last one stopped.
export class TrackAudioInput {
  private readonly reader: ReadableStreamDefaultReader<AudioFrame>;
  private readonly reading: Promise<void>;
  private frames: Array<{ frame: AudioFrame; arrivedAtMs: number }> = [];
  private queuedSamples = 0;
  private droppedSamples = 0;
  private receivedSampleCount = 0;
  private firstArrivalMs?: number;
  private ended = false;
  private error?: unknown;
  private waiters: Array<() => void> = [];
  private readonly maximumBufferedSamples: number;

  constructor(
    private readonly track: RemoteAudioTrack,
    sampleRate = 16_000,
  ) {
    this.maximumBufferedSamples = sampleRate * maximumBufferedInputSeconds;
    this.reader = new AudioStream(track, {
      sampleRate,
      numChannels: 1,
      frameSizeMs: 20,
    }).getReader();
    this.reading = this.read();
  }

  private async read() {
    try {
      for (;;) {
        const result = await this.reader.read();
        if (result.done) break;
        const arrivedAtMs = Date.now();
        this.firstArrivalMs ??= arrivedAtMs;
        this.frames.push({ frame: result.value, arrivedAtMs });
        this.receivedSampleCount += result.value.data.length;
        this.queuedSamples += result.value.data.length;
        // Keep only the newest bounded window; the consumer reports the loss.
        while (this.queuedSamples > this.maximumBufferedSamples) {
          const oldest = this.frames.shift()!;
          this.queuedSamples -= oldest.frame.data.length;
          this.droppedSamples += oldest.frame.data.length;
        }
        this.wake();
      }
    } catch (error) {
      this.error ??= error;
    } finally {
      this.ended = true;
      this.wake();
    }
  }

  private wake() {
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  get receivedSamples() {
    return this.receivedSampleCount;
  }

  // Wall-clock arrival of the first frame ever received on this track.
  firstFrameAtMs() {
    return this.firstArrivalMs;
  }

  // Wall-clock arrival of the oldest frame still waiting for a consumer.
  oldestRetainedAtMs() {
    return this.frames[0]?.arrivedAtMs;
  }

  // Resolves once any frame has arrived, the source ended, the signal aborted,
  // or the bounded wait elapsed. A silent or slow track never blocks a consumer.
  async waitForFirstFrame(timeoutMs: number, signal: AbortSignal) {
    if (this.firstArrivalMs !== undefined || this.ended || signal.aborted)
      return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.push(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  // Resolves with the next frame, or undefined once the source closed and
  // every retained frame was taken. Rejects with the source failure.
  async next(signal: AbortSignal): Promise<AudioFrame | undefined> {
    for (;;) {
      if (this.error) throw asError(this.error);
      // An aborted consumer must not take a frame it will never send.
      if (signal.aborted) return undefined;
      const queued = this.frames.shift();
      if (queued) {
        this.queuedSamples -= queued.frame.data.length;
        return queued.frame;
      }
      if (this.ended) return undefined;
      await new Promise<void>((resolve) => {
        const done = () => {
          signal.removeEventListener("abort", done);
          resolve();
        };
        this.waiters.push(done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  takeDroppedSamples() {
    const dropped = this.droppedSamples;
    this.droppedSamples = 0;
    return dropped;
  }

  // Forgets every retained frame without counting it as dropped: the caller
  // already accounts for the skipped interval.
  discardRetained() {
    this.frames.length = 0;
    this.queuedSamples = 0;
  }

  // Closing the SDK source retains its queued frames; reader.cancel() discards them.
  stop() {
    this.track.closeAudioStreams();
  }

  async release() {
    await this.reader.cancel().catch(() => undefined);
    await this.reading;
    this.frames.length = 0;
    this.queuedSamples = 0;
  }
}

// A new publisher generation after a cleanly ended input proves that no
// microphone was publishing in between; a reconnect of the same generation or
// a hole inside the tolerance is not evidence of absence.
export function publisherAbsence(
  previous: { generation: number; inputEndedMs?: number } | undefined,
  generation: number,
  inputResumedMs: number,
): { startOffsetMs: number; endOffsetMs: number } | undefined {
  if (
    previous?.inputEndedMs === undefined ||
    generation <= previous.generation ||
    inputResumedMs - previous.inputEndedMs <= publisherAbsenceToleranceMs
  )
    return undefined;
  return { startOffsetMs: previous.inputEndedMs, endOffsetMs: inputResumedMs };
}

async function forwardAudioFrames(
  input: TrackAudioInput,
  asr: ASRStream,
  stopSignal: AbortSignal,
  cancelSignal: AbortSignal,
  afterFrame?: () => Promise<void>,
  bargeInGate?: DictationBargeInGate,
) {
  let processedMs = 0;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const drain = new AbortController();
  const stop = () => {
    input.stop();
    drainTimer = setTimeout(() => drain.abort(), 20_000);
  };
  if (stopSignal.aborted) stop();
  else stopSignal.addEventListener("abort", stop, { once: true });
  const wake = AbortSignal.any([cancelSignal, drain.signal]);
  try {
    while (!cancelSignal.aborted) {
      const frame = await input.next(wake);
      if (drain.signal.aborted)
        throw new VoiceFailure(
          "asr_input_drain_timeout",
          "ASR buffered audio drain timed out",
        );
      if (!frame) break;
      if (input.takeDroppedSamples() > 0)
        throw new VoiceFailure(
          "asr_audio_backlog",
          "ASR audio backlog exceeded",
        );
      const outboundFrames = bargeInGate
        ? await bargeInGate.processFrame(frame.data)
        : [frame.data];
      for (const pcm of outboundFrames) {
        if (cancelSignal.aborted) break;
        await withTimeout(
          asr.sendPCM(pcm),
          20_000,
          "ASR audio consumer stalled",
          "asr_send_timeout",
        );
      }
      processedMs += Math.round(
        (frame.samplesPerChannel / frame.sampleRate) * 1_000,
      );
      // Newer audio replaced frames this consumer never sent. The retained
      // window continues in the next epoch; the hole becomes integrity evidence.
      if (input.takeDroppedSamples() > 0)
        throw new VoiceFailure(
          "asr_audio_backlog",
          "ASR audio backlog exceeded",
        );
      await afterFrame?.();
    }
    if (!cancelSignal.aborted && bargeInGate) {
      for (const pcm of bargeInGate.drainTrailing()) {
        if (cancelSignal.aborted) break;
        await withTimeout(
          asr.sendPCM(pcm),
          20_000,
          "ASR audio consumer stalled",
          "asr_send_timeout",
        );
      }
      await afterFrame?.();
    }
    cancelSignal.throwIfAborted();
    return processedMs;
  } finally {
    clearTimeout(drainTimer);
    stopSignal.removeEventListener("abort", stop);
  }
}

export async function waitForAudioCompletionOrEventFailure(
  audioTask: Promise<number>,
  eventTask: Promise<void>,
) {
  const outcome = await Promise.race([
    audioTask.then(
      (processedMs) => ({ kind: "audio_complete" as const, processedMs }),
      (error: unknown) => ({ error, kind: "audio_failed" as const }),
    ),
    eventTask.then(
      () => ({ kind: "events_ended" as const }),
      (error: unknown) => ({ error, kind: "events_failed" as const }),
    ),
  ]);
  if (outcome.kind === "audio_complete") return outcome.processedMs;
  if (outcome.kind === "events_ended") {
    throw new VoiceFailure(
      "asr_events_ended",
      "ASR event stream ended before audio input",
      { recoverable: true },
    );
  }
  throw outcome.error;
}

const terminalCloudAsrFailureCodes = new Set([
  "asr_auth_rejected",
  "asr_balance_exhausted",
  "asr_permission_denied",
]);

/**
 * Whether a failure comes from a cloud ASR account or credential refusal that
 * cannot succeed on retry until the user fixes their account or key.
 */
export function isTerminalCloudAsrFailure(
  error: unknown,
): error is VoiceFailure {
  return (
    error instanceof VoiceFailure &&
    !error.recoverable &&
    terminalCloudAsrFailureCodes.has(error.code)
  );
}

/**
 * Stops retrying ASR failures that cannot succeed on their own: cloud account
 * or credential refusals (`asr_balance_exhausted`, `asr_auth_rejected`,
 * `asr_permission_denied`), a local speech model that failed to load, and any
 * other local model or engine failure after three attempts in a row. Transient
 * network failures, offline Computers, and timeouts keep backing off so brief
 * outages recover cleanly.
 */
export function giveUpOnVoiceAsrFailure(error: unknown, failures: number) {
  if (isTerminalCloudAsrFailure(error)) return true;
  return (
    isLocalModelFailure(error) &&
    (!error.recoverable || failures >= maximumLocalAsrFailures)
  );
}

export async function retryVoiceTrackConsumer({
  consume,
  giveUp,
  isStopped,
  onFailure,
  retryDelaysMs,
  wait,
}: {
  consume: () => Promise<void>;
  /** Ends the retries with this failure, given how many happened in a row. */
  giveUp?: (error: unknown, failures: number) => boolean;
  isStopped: () => boolean;
  onFailure: (error: unknown, retryInMs: number) => void | Promise<void>;
  retryDelaysMs: readonly number[];
  wait: (delayMs: number) => Promise<void>;
}) {
  let attempt = 0;
  while (!isStopped()) {
    const startedAt = Date.now();
    try {
      await consume();
      return;
    } catch (error) {
      if (isStopped()) {
        await onFailure(error, 0);
        throw error;
      }
      if (Date.now() - startedAt >= 60_000) attempt = 0;
      if (giveUp?.(error, attempt + 1)) throw error;
      const retryInMs =
        retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? 0;
      await onFailure(error, retryInMs);
      if (isStopped()) return;
      await wait(retryInMs);
      attempt += 1;
    }
  }
}

function waitForAbortableDelay(delayMs: number, signal: AbortSignal) {
  if (signal.aborted || delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, delayMs);
    signal.addEventListener("abort", done, { once: true });
  });
}

export function voiceTrackFailureCode(error: unknown, depth = 0): string {
  if (depth > 4) return "unknown";
  if (error instanceof TeamHubVoiceRuntimeError)
    return `teamhub_http_${error.status}`;
  if (!(error instanceof Error)) return "unknown";
  if (error instanceof VoiceFailure) return error.code;
  if (error instanceof AggregateError) {
    for (const nested of error.errors) {
      const nestedCode = voiceTrackFailureCode(nested, depth + 1);
      if (nestedCode !== "unknown") return nestedCode;
    }
  }
  const code = "code" in error ? error.code : undefined;
  if (typeof code === "string") {
    return (
      networkFailureCodes[code] ??
      (tlsErrorCode.test(code) ? "network_tls" : "unknown")
    );
  }
  if ("cause" in error && error.cause !== undefined) {
    return voiceTrackFailureCode(error.cause, depth + 1);
  }
  return "unknown";
}

// Node's system error codes for a connection that never reached the provider.
const networkFailureCodes: Partial<Record<string, string>> = {
  ECONNRESET: "network_reset",
  ETIMEDOUT: "network_timeout",
  EPIPE: "network_pipe",
  ENOTFOUND: "network_dns",
  EAI_AGAIN: "network_dns",
  ECONNREFUSED: "network_refused",
  EPROTO: "network_tls",
  // The proxy in HTTPS_PROXY refused the tunnel (407, 502, ...).
  ERR_PROXY_TUNNEL: "network_proxy",
};
// Node's TLS codes (ERR_TLS_*, ERR_SSL_*) and OpenSSL's certificate
// verification codes (CERT_HAS_EXPIRED, SELF_SIGNED_CERT_IN_CHAIN, ...).
const tlsErrorCode =
  /^ERR_(TLS|SSL)_|CERT|^UNABLE_TO_VERIFY_LEAF_SIGNATURE$|^HOSTNAME_MISMATCH$/;

export const reportVoiceObservationWithRetry = async (
  client: Pick<TeamHubVoiceRuntimeClient, "reportObservation">,
  observation: VoiceObservation,
  retryDelaysMs: readonly number[] = teamHubCallbackRetryDelaysMs,
) => {
  // A newer snapshot replaces a partial or progress, so those never wait out
  // a retry; finals retain their retry budget.
  const snapshot =
    observation.kind === "partial" || observation.kind === "progress";
  try {
    return await callTeamHubWithRetry(
      (signal) => client.reportObservation(observation, signal),
      snapshot ? [] : retryDelaysMs,
    );
  } catch (error) {
    if (snapshot && isTransientObservationError(error)) return;
    throw error;
  }
};

/** Claims a fresh transcript epoch; a lost response only skips a number. */
export const claimVoiceMediaEpochWithRetry = (
  client: Pick<TeamHubVoiceRuntimeClient, "claimMediaEpoch">,
  voiceSessionId: string,
  retryDelaysMs: readonly number[] = teamHubCallbackRetryDelaysMs,
) =>
  callTeamHubWithRetry(
    (signal) => client.claimMediaEpoch(voiceSessionId, signal),
    retryDelaysMs,
  );

async function callTeamHubWithRetry<T>(
  call: (signal: AbortSignal) => Promise<T>,
  retryDelaysMs: readonly number[],
): Promise<T> {
  const budget = AbortSignal.timeout(teamHubCallbackBudgetMs);
  for (let attempt = 0; ; attempt += 1) {
    try {
      budget.throwIfAborted();
      return await call(AbortSignal.any([budget, AbortSignal.timeout(2_000)]));
    } catch (error) {
      if (
        budget.aborted ||
        attempt >= retryDelaysMs.length ||
        !isTransientObservationError(error)
      ) {
        throw error;
      }
      await waitForAbortableDelay(retryDelaysMs[attempt] ?? 0, budget);
    }
  }
}

const isTransientObservationError = (error: unknown) =>
  error instanceof TypeError ||
  (error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")) ||
  (error instanceof TeamHubVoiceRuntimeError &&
    (error.status === 429 || error.status >= 500));

export const waitForASRFlush = async (
  stream: Pick<ASRStream, "finish">,
  eventTask: Promise<void>,
  timeoutMs: number,
  drainTimeoutMs = timeoutMs,
  getFlushDeadlineMs?: () => number | undefined,
) => {
  const initialDeadlineMs = getFlushDeadlineMs?.();
  const finishTimeoutMs =
    initialDeadlineMs === undefined
      ? timeoutMs
      : Math.max(
          1,
          Math.min(
            timeoutMs,
            initialDeadlineMs - Date.now() - minimumAsrDrainReserveMs,
          ),
        );
  await withTimeout(
    stream.finish(),
    finishTimeoutMs,
    "ASR finish timed out",
    "asr_finish_timeout",
  );
  const drainDeadlineMs = getFlushDeadlineMs?.();
  const effectiveDrainTimeoutMs =
    drainDeadlineMs === undefined
      ? drainTimeoutMs
      : Math.max(1, Math.min(drainTimeoutMs, drainDeadlineMs - Date.now()));
  await withTimeout(
    eventTask,
    effectiveDrainTimeoutMs,
    "ASR final drain timed out",
    "asr_drain_timeout",
  );
};

export const withTimeout = async <T>(
  task: Promise<T>,
  timeoutMs: number,
  message: string,
  code?: string,
): Promise<T> => {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(code ? new VoiceFailure(code, message) : new Error(message)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
};

export const voiceSessionFromRoom = (roomName: string) => {
  if (!roomName.startsWith("voice-voice_session_")) {
    throw new Error("Voice Runtime received a non-VoiceSession Room");
  }
  return roomName.slice("voice-".length);
};

export const voiceSessionCreatedAtFromMetadata = (metadata: string) => {
  let createdAt: unknown;
  try {
    createdAt = (JSON.parse(metadata) as { voice_session_created_at?: unknown })
      .voice_session_created_at;
  } catch {
    throw new Error("Voice Runtime dispatch metadata is invalid");
  }
  const value = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Voice Runtime dispatch metadata is invalid");
  }
  return value;
};

export function voicePurposeFromMetadata(
  metadata: string,
): PublicComponents["schemas"]["VoiceSessionPurpose"] {
  let purpose: unknown;
  try {
    purpose = (JSON.parse(metadata) as { voice_purpose?: unknown })
      .voice_purpose;
  } catch {
    throw new Error("Voice Runtime dispatch metadata is invalid");
  }
  if (purpose === undefined || purpose === "hardware_control")
    return "hardware_control";
  if (purpose === "chat_dictation" || purpose === "chat_live") return purpose;
  throw new Error("Voice Runtime dispatch purpose is invalid");
}

export interface VoiceTtsDispatchMetadata {
  readonly engine: "local" | "system" | "cloud";
  readonly computerId?: string;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly tenantId?: string;
  readonly ownerActorId?: string;
}

export interface VoiceSpeechDispatchMetadata {
  readonly provider: "local" | "cloud";
  readonly liveEngine?: "xai" | "openai" | "cascaded";
  readonly computerId?: string;
  readonly modelId?: string;
  readonly language?: string;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly tenantId?: string;
  readonly ownerActorId?: string;
  readonly tts?: VoiceTtsDispatchMetadata;
}

export function voiceSpeechFromMetadata(
  metadata: string,
): VoiceSpeechDispatchMetadata | undefined {
  let speech: unknown;
  try {
    speech = (JSON.parse(metadata) as { speech?: unknown }).speech;
  } catch {
    throw new Error("Voice Runtime dispatch metadata is invalid");
  }
  if (speech === undefined || speech === null) return undefined;
  if (typeof speech !== "object" || Array.isArray(speech)) {
    throw new Error("Voice Runtime dispatch speech metadata is invalid");
  }
  const record = speech as Record<string, unknown>;
  if (record.provider !== "local" && record.provider !== "cloud") {
    throw new Error("Voice Runtime dispatch speech provider is invalid");
  }
  const optionalString = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim().length > 0
      ? value.trim()
      : undefined;
  const keepLoadedSeconds =
    typeof record.keep_loaded_seconds === "number" &&
    Number.isSafeInteger(record.keep_loaded_seconds)
      ? record.keep_loaded_seconds
      : undefined;
  let tts: VoiceTtsDispatchMetadata | undefined;
  if (
    record.tts !== undefined &&
    record.tts !== null &&
    typeof record.tts === "object" &&
    !Array.isArray(record.tts)
  ) {
    const ttsRecord = record.tts as Record<string, unknown>;
    if (
      ttsRecord.engine === "local" ||
      ttsRecord.engine === "system" ||
      ttsRecord.engine === "cloud"
    ) {
      const ttsSpeed =
        typeof ttsRecord.speed === "number" &&
        Number.isFinite(ttsRecord.speed) &&
        ttsRecord.speed >= 0.5 &&
        ttsRecord.speed <= 2.0
          ? ttsRecord.speed
          : undefined;
      const ttsKeepLoaded =
        typeof ttsRecord.keep_loaded_seconds === "number" &&
        Number.isSafeInteger(ttsRecord.keep_loaded_seconds)
          ? ttsRecord.keep_loaded_seconds
          : undefined;
      tts = {
        engine: ttsRecord.engine,
        computerId: optionalString(ttsRecord.computer_id),
        modelId: optionalString(ttsRecord.model_id),
        voice: optionalString(ttsRecord.voice),
        speed: ttsSpeed,
        useGpu:
          typeof ttsRecord.use_gpu === "boolean"
            ? ttsRecord.use_gpu
            : undefined,
        keepLoadedSeconds: ttsKeepLoaded,
        tenantId: optionalString(ttsRecord.tenant_id),
        ownerActorId: optionalString(ttsRecord.owner_actor_id),
      };
    }
  }
  const liveEngine = record.live_engine;
  if (
    liveEngine !== undefined &&
    liveEngine !== "xai" &&
    liveEngine !== "openai" &&
    liveEngine !== "cascaded"
  )
    throw new Error("Voice Runtime dispatch Live engine is invalid");
  return {
    provider: record.provider,
    ...(liveEngine ? { liveEngine } : {}),
    computerId: optionalString(record.computer_id),
    modelId: optionalString(record.model_id),
    language: optionalString(record.language),
    useGpu: typeof record.use_gpu === "boolean" ? record.use_gpu : undefined,
    keepLoadedSeconds,
    tenantId: optionalString(record.tenant_id),
    ownerActorId: optionalString(record.owner_actor_id),
    ...(tts ? { tts } : {}),
  };
}

export function serverDictationCommitRequest(
  payload: Uint8Array,
  participant: unknown,
  topic?: string,
): string | undefined {
  if (
    participant !== undefined ||
    topic !== dictationCommitTopic ||
    payload.byteLength > 512
  )
    return;
  try {
    const request: unknown = JSON.parse(new TextDecoder().decode(payload));
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).length !== 1
    )
      return;
    const requestId = (request as { request_id?: unknown }).request_id;
    if (
      typeof requestId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/.test(requestId)
    )
      return requestId;
  } catch {
    /* Malformed data packets are not control authority. */
  }
}

export const eventId = (
  voiceSessionId: string,
  epoch: number,
  kind: string,
  startMs: number,
  endMs: number,
  text = "",
  committedThroughMs?: number,
) =>
  `voice_event_${createHash("sha256")
    .update(
      [
        voiceSessionId,
        String(epoch),
        kind,
        String(startMs),
        String(endMs),
        text,
        // Progress over the same words can commit further; each is its own event.
        ...(committedThroughMs === undefined
          ? []
          : [String(committedThroughMs)]),
      ].join("\0"),
    )
    .digest("hex")
    .slice(0, 32)}`;
