import {
  AudioWave01Icon,
  Cancel01Icon,
  Loading03Icon,
  Mic01Icon,
  MicOff01Icon,
  RotateLeft01Icon,
  VolumeHighIcon,
  VolumeOffIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Icon } from "@/components/ui/icon";
import { Button } from "@/components/ui/button";
import type {
  TeamHubActorRef,
  TeamHubVoiceMediaPolicy,
  TeamHubVoiceSpeechProvider,
} from "@/features/teamhub/teamhub-types";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { subscribeSpeechConfigChanged } from "@/features/rooms/voice-control/use-voice-media-policy";
import type { VoiceTurnPrefix } from "./voice-mode-room-sender";
import {
  useOptionalVoiceModeSession,
  type VoiceModeModes,
  useVoiceModeLevel,
} from "./voice-mode-session";
import styles from "./voice-mode.module.css";
import { voiceModeStatusLabel } from "./voice-mode-presentation";
import { openVoicePip } from "./voice-pip";
import { LazyVoiceKeyDialog } from "@/features/rooms/voice-control/lazy-voice-key-dialog";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { resolveLocalSpeechPolicy } from "@/features/rooms/voice-control/local-speech-policy-wait";
import { voiceModeAvailable, voiceModes } from "./voice-mode-modes";
import { readCloudLiveProvider } from "@/features/rooms/voice-control/voice-control-storage";
import { useT } from "@/i18n/use-translation";
import { voiceModeMessages } from "./voice-mode.messages";

export type { VoiceModePresentation } from "./voice-mode-presentation";

export interface VoiceModeTarget {
  roomId: string;
  tenantId: string;
  recipient?: TeamHubActorRef;
  /** Draft scope owner, so unsent words return to this Room's draft. */
  accountId?: string;
  /** Shown on the floating voice window while the Human is elsewhere. */
  roomName?: string;
}

const waveformDotCount = 160;

/**
 * The Room composer's view of the app-level Voice Mode session: it starts the
 * session for this Room and shows its live controls, but the session itself
 * outlives the composer when the Human navigates to another Room.
 */
export function VoiceModeControls(props: {
  target: VoiceModeTarget;
  disabled: boolean;
  empty: boolean;
  prefix: VoiceTurnPrefix;
  /** The deployment's voice support, read once by the composer. */
  policy: TeamHubVoiceMediaPolicy | undefined;
}) {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const voice = useOptionalVoiceModeSession();
  const { roomId, tenantId } = props.target;
  // TeamHub decides whether the current source permits cloud Live.
  // Against older TeamHub releases that omit policy.speech_provider while advertising xAI Live,
  // read voice-settings before launching xAI so an explicit Local choice never streams to Cloud.
  const policy = props.policy;
  const [fallbackSpeechProvider, setFallbackSpeechProvider] = useState<{
    provider: TeamHubVoiceSpeechProvider;
    tenantId: string;
  }>();
  const savedSpeechProvider =
    policy?.speech_provider ??
    (fallbackSpeechProvider?.tenantId === tenantId
      ? fallbackSpeechProvider.provider
      : undefined);
  const needsFallbackSpeechProvider = Boolean(
    runtime &&
    policy &&
    policy.speech_provider === undefined &&
    policy.live_supported === true &&
    policy.active_speech_provider !== "local",
  );
  useEffect(() => {
    if (!runtime || !needsFallbackSpeechProvider) return;
    const abort = new AbortController();
    const read = () =>
      void teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/voice-settings", {
          params: { path: { tenantId } },
          signal: abort.signal,
        }),
      ).then(
        (settings) => {
          if (!abort.signal.aborted) {
            setFallbackSpeechProvider({
              provider: settings.speech_provider,
              tenantId,
            });
          }
        },
        () => undefined,
      );
    read();
    const unsubscribe = subscribeSpeechConfigChanged((changedTenantId) => {
      if (changedTenantId === tenantId) read();
    });
    return () => {
      abort.abort();
      unsubscribe();
    };
  }, [needsFallbackSpeechProvider, runtime, tenantId]);
  const preferred = readCloudLiveProvider(tenantId);
  const modes: VoiceModeModes = voiceModes(
    policy,
    savedSpeechProvider,
    preferred,
  );
  const supported = modes.dictation || modes.live;
  // A deployment that runs voice offers Voice Mode before any key exists;
  // the click then offers the supported providers.
  const offered = supported || policy?.voice_available === true;
  const [keyDialogOpen, setKeyDialogOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [waitingForLocal, setWaitingForLocal] = useState(false);
  // A click waiting for local speech belongs to this Room's empty composer:
  // leaving the Room, typing, or disabling the composer abandons it, so a late
  // answer never opens the microphone where the Human no longer is.
  const waiting = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => waiting.current?.abort(), [roomId]);
  useEffect(() => {
    if (!props.empty || props.disabled) waiting.current?.abort();
  }, [props.empty, props.disabled]);
  const [startError, setStartError] = useState<string>();
  // Once Voice Mode is offered, its code loads in the background.
  const prepare = voice?.prepare;
  useEffect(() => {
    if (supported) prepare?.();
  }, [prepare, supported]);

  const session = voice?.session;
  const here = session?.target.roomId === roomId ? session : undefined;
  const elsewhere = session && !here ? session : undefined;
  const entered = Boolean(here?.entered);
  const closing = Boolean(here?.closing);
  const readFallbackSpeechProvider = async (
    candidate: TeamHubVoiceMediaPolicy | undefined,
    known: TeamHubVoiceSpeechProvider | undefined,
    signal?: AbortSignal,
  ): Promise<TeamHubVoiceSpeechProvider | undefined> => {
    if (!candidate) return known;
    if (candidate.speech_provider !== undefined) {
      return candidate.speech_provider;
    }
    if (
      known !== undefined ||
      !runtime ||
      candidate.live_supported !== true ||
      candidate.active_speech_provider === "local"
    ) {
      return known;
    }
    const settings = await teamHubData(
      runtime.client.api.GET("/v0/tenants/{tenantId}/voice-settings", {
        params: { path: { tenantId } },
        signal,
      }),
    ).catch(() => undefined);
    if (!settings || signal?.aborted) return undefined;
    setFallbackSpeechProvider({
      provider: settings.speech_provider,
      tenantId,
    });
    return settings.speech_provider;
  };
  // The policy this composer read may predate the Computer reporting local
  // speech (right after Linger starts), so a click without a mode reads it
  // again, and waits for a saved local choice, before asking for a key.
  const resolve = (knownSpeechProvider = savedSpeechProvider) => {
    if (!runtime) {
      setKeyDialogOpen(true);
      return;
    }
    waiting.current?.abort();
    const wait = new AbortController();
    waiting.current = wait;
    setStarting(true);
    setStartError(undefined);
    const answer = resolveLocalSpeechPolicy({
      client: runtime.client,
      tenantId,
      ready: (fresh) => voiceModeAvailable(fresh, knownSpeechProvider),
      signal: wait.signal,
      onWaitingForLocalSpeech: () => setWaitingForLocal(true),
    });
    void answer
      .then(async (fresh) => {
        if (wait.signal.aborted) return;
        const provider = await readFallbackSpeechProvider(
          fresh,
          knownSpeechProvider,
          wait.signal,
        );
        if (wait.signal.aborted) return;
        const next = voiceModes(fresh, provider, preferred);
        setStarting(false);
        if (next.dictation || next.live) begin(next);
        else setKeyDialogOpen(true);
      })
      .catch(() => {
        if (wait.signal.aborted) return;
        setStarting(false);
        setKeyDialogOpen(true);
      })
      .finally(() => {
        if (waiting.current !== wait) return;
        waiting.current = undefined;
        setStarting(false);
        setWaitingForLocal(false);
      });
  };
  const enter = (next = modes, resolvedPolicy = policy) => {
    if (!voice || props.disabled || session || starting) return;
    if (
      runtime &&
      resolvedPolicy?.speech_provider === undefined &&
      savedSpeechProvider === undefined &&
      next.live &&
      next.liveEngine !== "cascaded"
    ) {
      waiting.current?.abort();
      const wait = new AbortController();
      waiting.current = wait;
      setStarting(true);
      setStartError(undefined);
      void readFallbackSpeechProvider(resolvedPolicy, undefined, wait.signal)
        .then((provider) => {
          if (wait.signal.aborted) return;
          if (waiting.current === wait) waiting.current = undefined;
          setStarting(false);
          const checked = voiceModes(resolvedPolicy, provider, preferred);
          if (checked.dictation || checked.live) begin(checked);
          else if (offered) resolve(provider);
        })
        .finally(() => {
          if (waiting.current !== wait) return;
          waiting.current = undefined;
          setStarting(false);
        });
      return;
    }
    if (!next.dictation && !next.live) {
      if (offered) resolve(savedSpeechProvider);
      return;
    }
    begin(next);
  };
  const begin = (next: VoiceModeModes) => {
    if (!voice) return;
    setStarting(true);
    setStartError(undefined);
    void voice
      .start(
        {
          accountId: props.target.accountId ?? "",
          recipient: props.target.recipient,
          roomId,
          roomName: props.target.roomName ?? "",
          tenantId,
        },
        props.prefix,
        next,
        () => openVoicePip("voice-mode"),
      )
      .catch((cause: unknown) => {
        setStartError(
          cause instanceof Error
            ? cause.message
            : t(voiceModeMessages.unableToStart),
        );
      })
      .finally(() => setStarting(false));
  };
  if (!entered && !closing && (!props.empty || !offered)) return null;
  if (!entered)
    return (
      <>
        {waitingForLocal ? (
          // The button stays disabled for up to 15 s while the Computer
          // reconnects; say so beside it, not only in its hover hint. The
          // toolbar side does not shrink, so the status caps its own width.
          <span
            className="mr-2 inline-flex min-w-0 max-w-56 items-center gap-1.5 text-xs text-app-muted"
            role="status"
          >
            <Icon
              className="shrink-0 animate-spin motion-reduce:animate-none"
              icon={Loading03Icon}
              size={14}
            />
            <span className="truncate">
              {t(voiceModeMessages.waitingForLocalSpeech)}
            </span>
          </span>
        ) : null}
        <Button
          aria-label={t(
            closing ? voiceModeMessages.finishing : voiceModeMessages.start,
          )}
          title={
            startError ??
            (waitingForLocal
              ? t(voiceModeMessages.waitingForLocalSpeech)
              : undefined) ??
            (closing
              ? t(voiceModeMessages.finishingHint)
              : elsewhere
                ? elsewhere.target.roomName
                  ? t(voiceModeMessages.onInRoom, {
                      room: elsewhere.target.roomName,
                    })
                  : t(voiceModeMessages.onInAnotherRoom)
                : t(
                    modes.liveEngine === "openai"
                      ? voiceModeMessages.gptLiveHint
                      : modes.liveEngine === "cascaded"
                        ? voiceModeMessages.cascadedLiveHint
                        : modes.live
                          ? voiceModeMessages.liveHint
                          : modes.dictation
                            ? voiceModeMessages.dictationHint
                            : policy?.openai_key
                              ? voiceModeMessages.cloudKeyHint
                              : voiceModeMessages.keyHint,
                  ))
          }
          className="message-composer-send"
          disabled={starting || closing || props.disabled || Boolean(elsewhere)}
          onClick={() => enter()}
          size="compactIcon"
          tone="primary"
        >
          <Icon icon={AudioWave01Icon} size={16} />
        </Button>
        {startError ? (
          <span className="sr-only" role="alert">
            {startError}
          </span>
        ) : null}
        {keyDialogOpen ? (
          <LazyVoiceKeyDialog
            onClose={() => setKeyDialogOpen(false)}
            onReady={(_provider, next) => {
              const nextSpeechProvider =
                next.speech_provider ??
                (next.active_speech_provider === "cloud"
                  ? "cloud"
                  : next.active_speech_provider === "local"
                    ? "local"
                    : undefined);
              if (nextSpeechProvider !== undefined) {
                setFallbackSpeechProvider({
                  provider: nextSpeechProvider,
                  tenantId,
                });
              }
              setKeyDialogOpen(false);
              enter(voiceModes(next, nextSpeechProvider, preferred), next);
            }}
            policy={policy}
            providers={
              policy?.openai_key
                ? ["xai", "openai", "soniox"]
                : ["xai", "soniox"]
            }
            tenantId={tenantId}
          />
        ) : null}
      </>
    );
  const state = here!.state;
  const muted = here!.muted;
  const soundOff = here!.live?.soundOff ?? here!.replySoundOff;
  const active = Boolean(state.microphoneActive) && !muted;
  // A finished turn is still settling into a message: the bar dims and
  // three dots wait beside it, while the microphone keeps listening.
  const settling = state.sending || state.flushing;
  return (
    <div
      className={styles.panel}
      aria-label={t(voiceModeMessages.controls)}
      data-settling={settling || undefined}
      role="group"
    >
      <span className={styles.lead}>
        <Icon icon={AudioWave01Icon} size={14} />
        <span className={styles.label}>{t(voiceModeMessages.voiceInput)}</span>
      </span>
      <LiveVoiceWaveform active={active} />
      {settling ? (
        <span aria-hidden="true" className={styles.settlingDots}>
          <i />
          <i />
          <i />
        </span>
      ) : null}
      <span className="sr-only" role="status">
        {voiceModeStatusLabel(
          {
            ...state,
            entered,
            microphoneSilent: active && Boolean(here!.microphoneSilent),
          },
          t,
        )}
      </span>
      {state.canRetry ? (
        <Button
          aria-label={t(voiceModeMessages.retry)}
          title={t(voiceModeMessages.retryHint)}
          size="compactIcon"
          tone="ghost"
          disabled={state.sending}
          onClick={() => voice?.retry()}
        >
          <Icon icon={RotateLeft01Icon} size={16} />
        </Button>
      ) : null}
      <Button
        aria-label={t(
          muted ? voiceModeMessages.unmute : voiceModeMessages.mute,
        )}
        aria-pressed={muted}
        className={styles.mute}
        disabled={!state.microphoneActive || state.status === "closing"}
        onClick={() => void voice?.setMuted(!muted)}
        size="compactIcon"
        tone="ghost"
      >
        {muted ? (
          <Icon icon={MicOff01Icon} size={16} />
        ) : (
          <Icon icon={Mic01Icon} size={16} />
        )}
      </Button>
      {soundOff === undefined ? null : (
        <Button
          aria-label={t(
            soundOff
              ? voiceModeMessages.replySoundOn
              : voiceModeMessages.replySoundOff,
          )}
          aria-pressed={soundOff}
          className={styles.sound}
          onClick={() => voice?.setSoundOff(!soundOff)}
          size="compactIcon"
          tone="ghost"
        >
          {soundOff ? (
            <Icon icon={VolumeOffIcon} size={16} />
          ) : (
            <Icon icon={VolumeHighIcon} size={16} />
          )}
        </Button>
      )}
      <Button
        aria-label={t(voiceModeMessages.exit)}
        className={styles.exit}
        disabled={state.status === "closing"}
        onClick={() => voice?.exit()}
        size="compactIcon"
        tone="ghost"
      >
        <Icon icon={Cancel01Icon} size={16} />
      </Button>
    </div>
  );
}

/**
 * A fine waveform across the whole bar. The voice level lifts all of it at
 * once (square-rooted so quiet speech still shows), each line is a little
 * taller toward the centre, and a staggered CSS ripple keeps it flowing.
 */
function LiveVoiceWaveform({ active }: { active: boolean }) {
  return <VoiceWaveform active={active} level={useVoiceModeLevel()} />;
}

export function VoiceWaveform({
  active,
  level,
}: {
  active: boolean;
  level: number;
}) {
  const amplitude = active ? Math.sqrt(Math.min(1, Math.max(0, level))) : 0;
  return (
    <span
      className={styles.wave}
      aria-hidden="true"
      style={{ "--voice-level": amplitude } as CSSProperties}
    >
      {Array.from({ length: waveformDotCount }, (_, bar) => {
        const center = (waveformDotCount - 1) / 2;
        const distance = Math.abs(bar - center) / center;
        const envelope = 0.45 + 0.55 * (1 - distance * distance);
        return (
          <i
            key={bar}
            style={
              {
                "--voice-weight": envelope,
                "--voice-delay": `${-(bar % 32) * 0.035}s`,
              } as CSSProperties
            }
          />
        );
      })}
    </span>
  );
}
