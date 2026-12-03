import {
  PlayIcon,
  RefreshIcon,
  Shield01Icon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalTtsActionRequest,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
  TeamHubUpdateVoiceSettingsRequest,
  TeamHubVoiceSettings,
  TeamHubVoiceTtsCoexistPolicy,
  TeamHubVoiceTtsEngine,
} from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";

import {
  requestedVoiceModelSnapshot,
  type RequestedVoiceModelSnapshot,
  useVoiceModelActionState,
} from "./use-voice-model-action-state";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  DEFAULT_VOICE_SETTINGS,
  localTtsQueryKey,
  voiceSettingsQueryKey,
} from "./voice-settings-queries";
import {
  formatSpeedBadge,
  formatTtsCoexistHint,
  formatTtsVoiceLabel,
  formatVolumeBadge,
  isCloningVoice,
  normalizeVoiceLanguageKey,
  requiresTtsLicenseDisclosure,
  resolveSelectedTtsModel,
  resolveTtsPreviewSample,
  ttsActionErrorCopy,
  ttsModelRequiresGpuVram,
} from "./voice-tts-copy";
import { TtsModelDialogs, VoiceTtsModelRow } from "./voice-tts-model-row";
import {
  createVoiceTtsPlayer,
  type TtsPlaybackState,
  type VoiceTtsPlayer,
} from "./voice-tts-player";
import {
  actOnLocalComputerTts,
  isValidLocalTtsVoiceId,
  localTtsActionMutationKey,
  localTtsQueryOptions,
  refreshLocalComputerTts,
} from "./voice-tts-queries";
import { VoicePicker, type VoicePickerOption } from "./voice-tts-voice-picker";

const SLIDER_DEBOUNCE_MS = 150;
const MODEL_DEFAULT_VOICE = "__model_default__";
const SYSTEM_DEFAULT_VOICE = "__system_default__";

interface LocalTtsActionVariables {
  clearSelectedModelOnSuccess?: boolean;
  computerId: string;
  request: TeamHubLocalTtsActionRequest;
}

interface LocalTtsActionContext {
  requestedFrom: RequestedVoiceModelSnapshot;
  seq?: number;
}

interface ScopedTtsModelTarget {
  computerId: string;
  model: TeamHubLocalTtsModel;
}

export interface VoiceTtsSectionProps {
  computerId?: string;
  computerName?: string;
  computerOffline: boolean;
  localSpeech: boolean;
  onUpdateSettings: (
    patch: TeamHubUpdateVoiceSettingsRequest,
    options?: { forwardTtsConfigure?: boolean },
  ) => void;
  savingSettings: boolean;
  sectionRef?: React.Ref<HTMLElement>;
  settings: TeamHubVoiceSettings;
  tenantId: string;
}

interface SystemVoiceOption extends VoicePickerOption {
  readonly lang: string;
}

function readSystemVoices(): SystemVoiceOption[] {
  if (
    typeof window === "undefined" ||
    !("speechSynthesis" in window) ||
    typeof window.speechSynthesis?.getVoices !== "function"
  ) {
    return [];
  }
  const seen = new Set<string>();
  const options: SystemVoiceOption[] = [];
  for (const voice of window.speechSynthesis.getVoices()) {
    const id = voice.voiceURI || voice.name;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    options.push({
      label: voice.lang ? `${voice.name} (${voice.lang})` : voice.name,
      lang: voice.lang || "",
      value: id,
    });
  }
  return options;
}

/**
 * Bottom "Read aloud" section inside Settings › Voice (`#read-aloud`):
 * toggles, engine selection, scannable local read-aloud model cards with
 * non-mutating inspection, conditional GPU sharing control, grouped voice
 * selector with inline audition, and speed/volume sliders.
 */
export function VoiceTtsSection({
  computerId,
  computerName,
  computerOffline,
  localSpeech,
  onUpdateSettings,
  savingSettings,
  sectionRef,
  settings,
  tenantId,
}: VoiceTtsSectionProps) {
  const { language: uiLocale, t } = useTranslation();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const engine: TeamHubVoiceTtsEngine =
    settings.tts_engine ?? DEFAULT_VOICE_SETTINGS.tts_engine ?? "local";
  const isLegacyCloud = engine === "cloud";
  const coexistPolicy: TeamHubVoiceTtsCoexistPolicy =
    settings.tts_coexist_policy === "keep_both" ? "keep_both" : "yield_to_llm";
  const showReadButton =
    settings.tts_show_read_button ??
    DEFAULT_VOICE_SETTINGS.tts_show_read_button ??
    true;
  const autoReadReply =
    settings.tts_auto_read_reply ??
    DEFAULT_VOICE_SETTINGS.tts_auto_read_reply ??
    false;
  const savedSpeed =
    settings.tts_speed ?? DEFAULT_VOICE_SETTINGS.tts_speed ?? 1;
  const savedVolume =
    settings.tts_volume ?? DEFAULT_VOICE_SETTINGS.tts_volume ?? 100;

  const [actionErrorByComputer, setActionErrorByComputer] = useState<
    Record<string, string>
  >({});
  const [deleteTarget, setDeleteTarget] = useState<ScopedTtsModelTarget | null>(
    null,
  );
  const [licenseTarget, setLicenseTarget] =
    useState<ScopedTtsModelTarget | null>(null);
  const [dialogComputerId, setDialogComputerId] = useState(computerId);
  if (dialogComputerId !== computerId) {
    setDialogComputerId(computerId);
    if (deleteTarget !== null) setDeleteTarget(null);
    if (licenseTarget !== null) setLicenseTarget(null);
  }
  const [refreshingByComputer, setRefreshingByComputer] = useState<
    Record<string, number>
  >({});
  const [systemVoices, setSystemVoices] = useState<SystemVoiceOption[]>(() =>
    readSystemVoices(),
  );
  const [draftSpeed, setDraftSpeed] = useState<{
    base: number;
    value: number;
  } | null>(null);
  const [draftVolume, setDraftVolume] = useState<{
    base: number;
    value: number;
  } | null>(null);
  const [playback, setPlayback] = useState<TtsPlaybackState>({
    status: "idle",
  });
  const [previewError, setPreviewError] = useState<string | null>(null);

  const playerRef = useRef<VoiceTtsPlayer | null>(null);
  const speedTimerRef = useRef<number | null>(null);
  const volumeTimerRef = useRef<number | null>(null);

  const actionError = computerId
    ? (actionErrorByComputer[computerId] ?? null)
    : null;
  const activeDeleteTarget =
    deleteTarget && deleteTarget.computerId === computerId
      ? deleteTarget
      : null;
  const activeLicenseTarget =
    licenseTarget && licenseTarget.computerId === computerId
      ? licenseTarget
      : null;
  const isRefreshing = Boolean(
    computerId && (refreshingByComputer[computerId] ?? 0) > 0,
  );

  function setComputerActionError(targetComputerId: string, message: string) {
    if (!targetComputerId) return;
    setActionErrorByComputer((current) =>
      current[targetComputerId] === message
        ? current
        : { ...current, [targetComputerId]: message },
    );
  }

  function clearComputerActionError(targetComputerId: string) {
    if (!targetComputerId) return;
    setActionErrorByComputer((current) => {
      if (!(targetComputerId in current)) return current;
      const { [targetComputerId]: _cleared, ...rest } = current;
      return rest;
    });
  }

  const actionState = useVoiceModelActionState<
    TeamHubLocalTtsActionRequest["action"]
  >({
    computerId,
    getLatestView: (targetComputerId) =>
      queryClient.getQueryData<TeamHubLocalTtsView>(
        localTtsQueryKey(tenantId, targetComputerId),
      ),
    onUnconfirmedTimeout: (targetComputerId) => {
      setComputerActionError(
        targetComputerId,
        ttsActionErrorCopy("LOCAL_TTS_ACTION_UNCONFIRMED", t),
      );
    },
  });

  useEffect(() => {
    const player = createVoiceTtsPlayer();
    playerRef.current = player;
    return () => {
      player.stop();
      if (speedTimerRef.current !== null) {
        window.clearTimeout(speedTimerRef.current);
      }
      if (volumeTimerRef.current !== null) {
        window.clearTimeout(volumeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      !("speechSynthesis" in window) ||
      !window.speechSynthesis
    ) {
      return;
    }
    const synth = window.speechSynthesis;
    const handleVoicesChanged = () => setSystemVoices(readSystemVoices());
    synth.addEventListener?.("voiceschanged", handleVoicesChanged);
    return () => {
      synth.removeEventListener?.("voiceschanged", handleVoicesChanged);
    };
  }, []);

  const ttsQuery = useQuery({
    ...localTtsQueryOptions(client, tenantId, computerId ?? ""),
    enabled: localSpeech && Boolean(computerId),
    refetchInterval: (query) => actionState.pollInterval(query.state.data),
  });

  const view = ttsQuery.data;
  const models = useMemo(() => view?.models ?? [], [view?.models]);
  const selectedModel = useMemo(
    () =>
      resolveSelectedTtsModel(
        models,
        settings.tts_model_id,
        view?.config?.model_id,
      ),
    [models, settings.tts_model_id, view?.config?.model_id],
  );

  const canRefresh = Boolean(
    localSpeech && computerId && !computerOffline && view?.viewer_is_owner,
  );
  const canAct = Boolean(canRefresh && view?.available);

  const refreshMutation = useMutation<unknown, Error, string>({
    mutationFn: async (targetComputerId) => {
      if (!targetComputerId) throw new Error("No computer selected");
      return refreshLocalComputerTts(client, tenantId, targetComputerId);
    },
    onError: (error, targetComputerId) => {
      const code = error instanceof TeamHubError ? error.code : undefined;
      setComputerActionError(targetComputerId, ttsActionErrorCopy(code, t));
    },
    onMutate: (targetComputerId) => {
      clearComputerActionError(targetComputerId);
      if (targetComputerId) {
        setRefreshingByComputer((current) => ({
          ...current,
          [targetComputerId]: (current[targetComputerId] ?? 0) + 1,
        }));
      }
    },
    onSettled: (_data, _error, targetComputerId) => {
      if (targetComputerId) {
        setRefreshingByComputer((current) => {
          const remaining = (current[targetComputerId] ?? 1) - 1;
          if (remaining > 0)
            return { ...current, [targetComputerId]: remaining };
          const { [targetComputerId]: _done, ...rest } = current;
          return rest;
        });
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, targetComputerId),
        });
      }
    },
  });

  const actionMutation = useMutation<
    unknown,
    Error,
    LocalTtsActionVariables,
    LocalTtsActionContext
  >({
    mutationFn: async ({ computerId: targetComputerId, request }) => {
      if (!targetComputerId) throw new Error("No computer selected");
      return actOnLocalComputerTts(client, tenantId, targetComputerId, request);
    },
    mutationKey: localTtsActionMutationKey(tenantId, computerId ?? ""),
    onError: (error, { computerId: targetComputerId, request }, context) => {
      if (
        request.model_id &&
        !actionState.isLatestSeq(
          targetComputerId,
          request.model_id,
          context?.seq,
        )
      ) {
        return;
      }
      const code = error instanceof TeamHubError ? error.code : undefined;
      if (
        code === "LOCAL_TTS_ACTION_UNCONFIRMED" &&
        request.model_id &&
        context &&
        request.action === "download"
      ) {
        // A slow kit start misses the answer deadline but keeps running, so
        // the row waits for the Computer's snapshot like an accepted action.
        actionState.recordAccepted({
          action: request.action,
          computerId: targetComputerId,
          modelId: request.model_id,
          requestedFrom: context.requestedFrom,
          seq: context.seq,
          unconfirmed: true,
        });
        return;
      }
      setComputerActionError(targetComputerId, ttsActionErrorCopy(code, t));
    },
    onMutate: ({ computerId: targetComputerId, request }) => {
      clearComputerActionError(targetComputerId);
      const seq = request.model_id
        ? actionState.beginAction(
            targetComputerId,
            request.model_id,
            request.action,
          )
        : undefined;
      const targetView = queryClient.getQueryData<TeamHubLocalTtsView>(
        localTtsQueryKey(tenantId, targetComputerId),
      );
      return {
        requestedFrom: requestedVoiceModelSnapshot(
          targetView ?? (targetComputerId === computerId ? view : undefined),
          request.model_id,
        ),
        seq,
      };
    },
    onSuccess: (
      _accepted,
      { clearSelectedModelOnSuccess, computerId: targetComputerId, request },
      context,
    ) => {
      if (request.model_id) {
        actionState.recordAccepted({
          action: request.action,
          computerId: targetComputerId,
          modelId: request.model_id,
          requestedFrom: context.requestedFrom,
          seq: context.seq,
        });
      }
      if (clearSelectedModelOnSuccess) {
        const latestSettings =
          queryClient.getQueryData<TeamHubVoiceSettings>(
            voiceSettingsQueryKey(tenantId),
          ) ?? settings;
        const matchesConfiguredComputer =
          !latestSettings.local_computer_id ||
          latestSettings.local_computer_id === targetComputerId;
        const stillTargetsRemovedModel =
          matchesConfiguredComputer &&
          (!latestSettings.tts_model_id ||
            latestSettings.tts_model_id === request.model_id);
        if (stillTargetsRemovedModel) {
          onUpdateSettings({ tts_model_id: "", tts_voice: null });
        }
      }
    },
    onSettled: (
      _data,
      _error,
      { computerId: targetComputerId, request },
      context,
    ) => {
      if (request.model_id) {
        actionState.clearPending(
          targetComputerId,
          request.model_id,
          context?.seq,
        );
      }
      if (targetComputerId) {
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, targetComputerId),
        });
      }
    },
  });

  function startDownload(
    model: TeamHubLocalTtsModel,
    targetComputerId = computerId,
  ) {
    if (!targetComputerId) return;
    actionMutation.mutate({
      computerId: targetComputerId,
      request: {
        action: "download",
        include_gpu_engine: model.gpu_supported && settings.use_gpu,
        model_id: model.id,
      },
    });
  }

  function handleDownload(model: TeamHubLocalTtsModel) {
    if (!computerId) return;
    if (requiresTtsLicenseDisclosure(model)) {
      setLicenseTarget({ computerId, model });
      return;
    }
    startDownload(model, computerId);
  }

  function handleCancel(model: TeamHubLocalTtsModel) {
    if (!computerId) return;
    actionMutation.mutate({
      computerId,
      request: {
        action: "cancel",
        model_id: model.id,
      },
    });
  }

  function handleConfirmDelete() {
    if (!activeDeleteTarget) return;
    const { computerId: targetComputerId, model } = activeDeleteTarget;
    const isRemovingSelectedModel =
      model.id === selectedModel?.id || model.id === settings.tts_model_id;
    setDeleteTarget(null);
    actionMutation.mutate({
      clearSelectedModelOnSuccess: isRemovingSelectedModel,
      computerId: targetComputerId,
      request: {
        action: "remove",
        model_id: model.id,
      },
    });
  }

  // Only explicit "Use" on a downloaded model persists tts_model_id so
  // inspecting or downloading another model never disrupts active playback.
  function handleUseModel(model: TeamHubLocalTtsModel) {
    const nextVoice = model.default_voice ?? model.voices?.[0]?.id ?? null;
    playerRef.current?.stop();
    setPlayback({ status: "idle" });
    setPreviewError(null);
    onUpdateSettings(
      {
        tts_model_id: model.id,
        tts_voice: nextVoice,
      },
      { forwardTtsConfigure: true },
    );
  }

  function handleChangeEngine(nextEngine: "local" | "system") {
    playerRef.current?.stop();
    setPlayback({ status: "idle" });
    setPreviewError(null);
    const nextVoice =
      nextEngine === "local"
        ? (selectedModel?.default_voice ??
          selectedModel?.voices?.[0]?.id ??
          null)
        : null;
    onUpdateSettings(
      {
        tts_engine: nextEngine,
        tts_voice: nextVoice,
      },
      { forwardTtsConfigure: nextEngine === "local" },
    );
  }

  const displayedSpeed =
    draftSpeed && draftSpeed.base === savedSpeed
      ? draftSpeed.value
      : savedSpeed;
  const displayedVolume =
    draftVolume && draftVolume.base === savedVolume
      ? draftVolume.value
      : savedVolume;

  function commitSpeed(next: number) {
    if (speedTimerRef.current !== null) {
      window.clearTimeout(speedTimerRef.current);
      speedTimerRef.current = null;
    }
    onUpdateSettings({ tts_speed: next }, { forwardTtsConfigure: true });
  }

  function handleSpeedChange(next: number) {
    const rounded = Math.round(next * 100) / 100;
    setDraftSpeed({ base: savedSpeed, value: rounded });
    if (speedTimerRef.current !== null) {
      window.clearTimeout(speedTimerRef.current);
    }
    speedTimerRef.current = window.setTimeout(() => {
      speedTimerRef.current = null;
      onUpdateSettings({ tts_speed: rounded }, { forwardTtsConfigure: true });
    }, SLIDER_DEBOUNCE_MS);
  }

  function commitVolume(next: number) {
    if (volumeTimerRef.current !== null) {
      window.clearTimeout(volumeTimerRef.current);
      volumeTimerRef.current = null;
    }
    onUpdateSettings({ tts_volume: next });
  }

  function handleVolumeChange(next: number) {
    const rounded = Math.round(next);
    setDraftVolume({ base: savedVolume, value: rounded });
    playerRef.current?.setVolume(rounded);
    if (volumeTimerRef.current !== null) {
      window.clearTimeout(volumeTimerRef.current);
    }
    volumeTimerRef.current = window.setTimeout(() => {
      volumeTimerRef.current = null;
      onUpdateSettings({ tts_volume: rounded });
    }, SLIDER_DEBOUNCE_MS);
  }

  const localVoices = useMemo(
    () => selectedModel?.voices ?? [],
    [selectedModel?.voices],
  );
  const localVoiceOptions = useMemo<VoicePickerOption[]>(
    () =>
      localVoices.map((voice) => ({
        label: formatTtsVoiceLabel(voice, t, uiLocale),
        lang: voice.language,
        value: voice.id,
      })),
    [localVoices, t, uiLocale],
  );
  const localVoiceHasMultipleLanguages = useMemo(() => {
    const langs = new Set<string>();
    for (const voice of localVoices) {
      const primary = normalizeVoiceLanguageKey(voice.language);
      if (primary) langs.add(primary);
    }
    return langs.size > 1;
  }, [localVoices]);

  const modelDefaultVoiceOption = useMemo<VoicePickerOption | undefined>(
    () =>
      localVoices.length === 0
        ? {
            label: t(m.ttsVoiceModelDefault),
            value: MODEL_DEFAULT_VOICE,
          }
        : undefined,
    [localVoices.length, t],
  );

  const systemDefaultVoiceOption = useMemo<VoicePickerOption>(
    () => ({
      label: t(m.ttsVoiceSystemDefault),
      value: SYSTEM_DEFAULT_VOICE,
    }),
    [t],
  );

  const activeLocalVoiceId = useMemo(() => {
    if (
      settings.tts_voice &&
      localVoices.some((voice) => voice.id === settings.tts_voice)
    ) {
      return settings.tts_voice;
    }
    return (
      selectedModel?.default_voice ?? localVoices[0]?.id ?? MODEL_DEFAULT_VOICE
    );
  }, [localVoices, selectedModel?.default_voice, settings.tts_voice]);

  const activeLocalVoice = useMemo(
    () => localVoices.find((voice) => voice.id === activeLocalVoiceId),
    [activeLocalVoiceId, localVoices],
  );

  const activeSystemVoiceId = useMemo(() => {
    if (
      settings.tts_voice &&
      systemVoices.some((voice) => voice.value === settings.tts_voice)
    ) {
      return settings.tts_voice;
    }
    return SYSTEM_DEFAULT_VOICE;
  }, [settings.tts_voice, systemVoices]);

  const activeSystemVoice = useMemo(
    () => systemVoices.find((voice) => voice.value === activeSystemVoiceId),
    [activeSystemVoiceId, systemVoices],
  );

  const showCloneReminder =
    engine === "local" && isCloningVoice(activeLocalVoice);

  // Only show GPU coexistence when GPU acceleration is on AND the active local
  // model actually uses GPU VRAM (hide for CPU-only models such as Kokoro).
  const showGpuCoexistControl = Boolean(
    engine === "local" &&
    settings.use_gpu &&
    ttsModelRequiresGpuVram(selectedModel),
  );

  const localModelReady = Boolean(
    localSpeech &&
    computerId &&
    !computerOffline &&
    view?.available &&
    selectedModel &&
    (selectedModel.state === "idle" || selectedModel.state === "loaded"),
  );

  const canPreview =
    engine === "system" || (engine === "local" && localModelReady);

  const previewDisabledHint =
    engine === "local" && !localModelReady
      ? computerOffline || !computerId || !localSpeech
        ? t(m.ttsPreviewNeedsOnlineComputer)
        : t(m.ttsPreviewNeedsDownload)
      : undefined;

  async function handleTogglePreview() {
    const player = playerRef.current;
    if (!player) return;
    if (playback.status !== "idle") {
      player.stop();
      setPlayback({ status: "idle" });
      return;
    }
    setPreviewError(null);
    const voiceParam =
      engine === "local"
        ? activeLocalVoiceId !== MODEL_DEFAULT_VOICE &&
          isValidLocalTtsVoiceId(activeLocalVoiceId)
          ? activeLocalVoiceId
          : undefined
        : activeSystemVoiceId === SYSTEM_DEFAULT_VOICE
          ? undefined
          : activeSystemVoiceId;

    const voiceLanguage =
      engine === "local" ? activeLocalVoice?.language : activeSystemVoice?.lang;
    const sampleText = resolveTtsPreviewSample(
      voiceLanguage,
      t(m.ttsPreviewSample),
    );

    try {
      await player.play({
        client,
        computerId,
        engine,
        modelId: selectedModel?.id,
        onProgress: setPlayback,
        sampleRate: selectedModel?.sample_rate,
        speed: displayedSpeed,
        tenantId,
        text: sampleText,
        useGpu: settings.use_gpu,
        voice: voiceParam,
        volume: displayedVolume,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      if (
        error instanceof Error &&
        error.message === "SYSTEM_SPEECH_UNSUPPORTED"
      ) {
        setPreviewError(t(m.ttsPreviewSystemUnsupported));
        return;
      }
      if (error instanceof TeamHubError) {
        setPreviewError(ttsActionErrorCopy(error.code, t));
        return;
      }
      setPreviewError(t(m.ttsPreviewFailed));
    }
  }

  const previewStatusText =
    playback.status === "synthesizing"
      ? t(m.ttsPreviewLoading)
      : playback.status === "playing"
        ? playback.device
          ? t(m.ttsPreviewPlayingDevice, {
              device: playback.device.toUpperCase(),
            })
          : t(m.ttsPreviewPlaying)
        : previewDisabledHint;

  return (
    <section
      aria-labelledby="voice-read-aloud-heading"
      className="scroll-mt-4 space-y-3 focus:outline-none"
      data-voice-tts-section
      id="read-aloud"
      ref={sectionRef}
      tabIndex={-1}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2
            className="text-base font-medium text-foreground"
            id="voice-read-aloud-heading"
          >
            {t(m.ttsSectionHeading)}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.ttsSectionDescription)}
          </p>
        </div>
        {canRefresh && computerId ? (
          <Button
            aria-label={t(m.ttsRefreshAction)}
            loading={isRefreshing}
            onClick={() => refreshMutation.mutate(computerId)}
            size="compact"
            title={t(m.ttsRefreshAction)}
            tone="ghost"
          >
            {isRefreshing ? null : <Icon icon={RefreshIcon} size={14} />}
          </Button>
        ) : null}
      </div>

      {actionError ? (
        <FormFeedback tone="danger">{actionError}</FormFeedback>
      ) : null}

      {/* Card 1: Read-aloud toggles and engine */}
      <div className="divide-y divide-border/50 rounded-2xl border border-border/60 bg-card shadow-xs">
        <div className="px-4 py-3.5">
          <label className="flex cursor-pointer items-center justify-between gap-4">
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-foreground">
                {t(m.ttsShowReadButtonLabel)}
              </span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {t(m.ttsShowReadButtonDescription)}
              </span>
            </span>
            <input
              aria-label={t(m.ttsShowReadButtonLabel)}
              checked={showReadButton}
              className="agent-connector-switch shrink-0"
              disabled={savingSettings}
              onChange={(event) =>
                onUpdateSettings({
                  tts_show_read_button: event.target.checked,
                })
              }
              role="switch"
              type="checkbox"
            />
          </label>
        </div>

        <div className="px-4 py-3.5">
          <label className="flex cursor-pointer items-center justify-between gap-4">
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-foreground">
                {t(m.ttsAutoReadLabel)}
              </span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {t(m.ttsAutoReadDescription)}
              </span>
            </span>
            <input
              aria-label={t(m.ttsAutoReadLabel)}
              checked={autoReadReply}
              className="agent-connector-switch shrink-0"
              disabled={savingSettings}
              onChange={(event) =>
                onUpdateSettings({
                  tts_auto_read_reply: event.target.checked,
                })
              }
              role="switch"
              type="checkbox"
            />
          </label>
        </div>

        <div className="space-y-2.5 px-4 py-3.5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.ttsEngineLabel)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.ttsEngineDescription)}
              </p>
            </div>
            <div className="shrink-0 sm:w-56">
              <Select
                aria-label={t(m.ttsEngineLabel)}
                className="w-full"
                disabled={savingSettings}
                onValueChange={(nextEngine) => {
                  if (nextEngine === "local" || nextEngine === "system") {
                    handleChangeEngine(nextEngine);
                  }
                }}
                placeholder={t(m.ttsEngineCloudMigrationPlaceholder)}
                value={isLegacyCloud ? "" : engine}
              >
                <SelectItem value="local">{t(m.ttsEngineLocal)}</SelectItem>
                <SelectItem value="system">{t(m.ttsEngineSystem)}</SelectItem>
              </Select>
            </div>
          </div>

          {engine === "system" ? (
            <p className="text-xs text-muted-foreground">
              {t(m.ttsEngineSystemHint)}
            </p>
          ) : isLegacyCloud ? (
            <div
              className="flex flex-col gap-3 rounded-xl border border-app-warning/40 bg-app-warning/10 px-3.5 py-3 text-xs text-foreground sm:flex-row sm:items-center sm:justify-between"
              data-tts-cloud-migration=""
              role="status"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium">
                  {t(m.ttsEngineCloudMigrationTitle)}
                </p>
                <p className="leading-relaxed text-muted-foreground">
                  {t(m.ttsEngineCloudMigrationBody)}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {localSpeech ? (
                  <Button
                    disabled={savingSettings}
                    onClick={() => handleChangeEngine("local")}
                    size="compact"
                    tone="primary"
                  >
                    {t(m.ttsSwitchToLocalAction)}
                  </Button>
                ) : null}
                <Button
                  disabled={savingSettings}
                  onClick={() => handleChangeEngine("system")}
                  size="compact"
                  tone={localSpeech ? "secondary" : "primary"}
                >
                  {t(m.ttsSwitchToSystemAction)}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Card 2: Scannable local read-aloud model cards */}
      {engine === "local" ? (
        <VoiceTtsModelRow
          activeModelId={selectedModel?.id}
          canAct={canAct}
          canRefresh={canRefresh}
          computerId={computerId}
          computerName={computerName}
          computerOffline={computerOffline}
          getRowPendingAction={(modelId) =>
            actionState.getRowPendingAction(modelId, view)
          }
          isError={ttsQuery.isError}
          isLoading={ttsQuery.isLoading}
          localSpeech={localSpeech}
          models={models}
          onCancel={handleCancel}
          onDownload={handleDownload}
          onRefresh={() => {
            if (computerId) refreshMutation.mutate(computerId);
          }}
          onRemoveRequest={(model) => {
            if (computerId) setDeleteTarget({ computerId, model });
          }}
          onRetryQuery={() => void ttsQuery.refetch()}
          onSwitchToSystem={() => handleChangeEngine("system")}
          onUseModel={handleUseModel}
          refreshing={isRefreshing}
          savingSettings={savingSettings}
          tenantId={tenantId}
          view={view}
        />
      ) : null}

      {/* Card 3: Voice + inline audition, speed, volume, and conditional GPU sharing */}
      {!isLegacyCloud ? (
        <div className="divide-y divide-border/50 rounded-2xl border border-border/60 bg-card shadow-xs">
          {/* Voice selector + inline Preview button on the SAME row */}
          <div className="space-y-2.5 px-4 py-3.5" data-tts-voice-row="">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">
                  {t(m.ttsVoiceLabel)}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {engine === "local"
                    ? t(m.ttsVoiceDescriptionLocal)
                    : t(m.ttsVoiceDescriptionSystem)}
                </p>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
                <div className="min-w-0 flex-1 sm:w-64 sm:flex-none">
                  {engine === "local" ? (
                    <VoicePicker
                      aria-label={t(m.ttsVoiceLabel)}
                      className="w-full"
                      defaultOption={modelDefaultVoiceOption}
                      disabled={savingSettings || localVoices.length === 0}
                      groupByLanguage={localVoiceHasMultipleLanguages}
                      onValueChange={(nextVoice) =>
                        onUpdateSettings(
                          {
                            tts_voice:
                              nextVoice === MODEL_DEFAULT_VOICE
                                ? null
                                : nextVoice,
                          },
                          { forwardTtsConfigure: true },
                        )
                      }
                      options={localVoiceOptions}
                      placeholder={t(m.ttsVoiceUnavailable)}
                      uiLocale={uiLocale}
                      value={activeLocalVoiceId}
                    />
                  ) : (
                    <VoicePicker
                      aria-label={t(m.ttsVoiceLabel)}
                      className="w-full"
                      defaultOption={systemDefaultVoiceOption}
                      disabled={savingSettings}
                      groupByLanguage
                      onValueChange={(nextVoice) =>
                        onUpdateSettings({
                          tts_voice:
                            nextVoice === SYSTEM_DEFAULT_VOICE
                              ? null
                              : nextVoice,
                        })
                      }
                      options={systemVoices}
                      uiLocale={uiLocale}
                      value={activeSystemVoiceId}
                    />
                  )}
                </div>

                <Button
                  className="shrink-0"
                  disabled={!canPreview && playback.status === "idle"}
                  onClick={() => void handleTogglePreview()}
                  size="compact"
                  tone={playback.status === "idle" ? "secondary" : "primary"}
                >
                  {playback.status === "playing" ? (
                    <PreviewWave />
                  ) : (
                    <Icon
                      icon={playback.status === "idle" ? PlayIcon : StopIcon}
                      size={13}
                    />
                  )}
                  <span>
                    {playback.status === "idle"
                      ? t(m.ttsPreviewAction)
                      : t(m.ttsPreviewStop)}
                  </span>
                </Button>
              </div>
            </div>

            {previewStatusText ? (
              <p
                aria-live="polite"
                className="text-xs text-muted-foreground"
                role="status"
              >
                {previewStatusText}
              </p>
            ) : null}

            {previewError ? (
              <FormFeedback tone="danger">{previewError}</FormFeedback>
            ) : null}

            {showCloneReminder ? (
              <div
                className="flex items-start gap-2.5 rounded-xl border border-app-warning/40 bg-app-warning/10 px-3.5 py-2.5 text-xs text-foreground"
                role="note"
              >
                <Icon
                  className="mt-0.5 shrink-0 text-app-warning"
                  icon={Shield01Icon}
                  size={15}
                />
                <div className="min-w-0 space-y-0.5">
                  <p className="font-medium">{t(m.ttsCloneComplianceTitle)}</p>
                  <p className="leading-relaxed text-muted-foreground">
                    {t(m.ttsCloneComplianceBody)}
                  </p>
                </div>
              </div>
            ) : null}
          </div>

          {/* Speed slider */}
          <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.ttsSpeedLabel)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.ttsSpeedDescription)}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-3 sm:w-64">
              <input
                aria-label={t(m.ttsSpeedLabel)}
                aria-valuetext={formatSpeedBadge(displayedSpeed)}
                className="voice-range-slider flex-1"
                max={2}
                min={0.5}
                onBlur={() => {
                  if (draftSpeed && draftSpeed.base === savedSpeed) {
                    commitSpeed(draftSpeed.value);
                  }
                }}
                onChange={(event) =>
                  handleSpeedChange(Number(event.target.value))
                }
                onPointerUp={() => {
                  if (draftSpeed && draftSpeed.base === savedSpeed) {
                    commitSpeed(draftSpeed.value);
                  }
                }}
                step={0.05}
                type="range"
                value={displayedSpeed}
              />
              <span className="w-12 text-right font-mono text-xs font-medium tabular-nums text-foreground">
                {formatSpeedBadge(displayedSpeed)}
              </span>
            </div>
          </div>

          {/* Volume slider */}
          <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.ttsVolumeLabel)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.ttsVolumeDescription)}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-3 sm:w-64">
              <input
                aria-label={t(m.ttsVolumeLabel)}
                aria-valuetext={formatVolumeBadge(displayedVolume)}
                className="voice-range-slider flex-1"
                max={100}
                min={0}
                onBlur={() => {
                  if (draftVolume && draftVolume.base === savedVolume) {
                    commitVolume(draftVolume.value);
                  }
                }}
                onChange={(event) =>
                  handleVolumeChange(Number(event.target.value))
                }
                onPointerUp={() => {
                  if (draftVolume && draftVolume.base === savedVolume) {
                    commitVolume(draftVolume.value);
                  }
                }}
                step={5}
                type="range"
                value={displayedVolume}
              />
              <span className="w-12 text-right font-mono text-xs font-medium tabular-nums text-foreground">
                {formatVolumeBadge(displayedVolume)}
              </span>
            </div>
          </div>

          {/* GPU coexistence policy — shown only for GPU-VRAM models when Use GPU is on */}
          {showGpuCoexistControl ? (
            <div className="space-y-2 px-4 py-3.5" data-tts-gpu-coexist="">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">
                    {t(m.ttsCoexistLabel)}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t(m.ttsCoexistDescription)}
                  </p>
                </div>
                <div className="shrink-0 sm:w-80">
                  <Select
                    aria-label={t(m.ttsCoexistLabel)}
                    className="w-full"
                    disabled={savingSettings}
                    onValueChange={(nextPolicy) =>
                      onUpdateSettings(
                        {
                          tts_coexist_policy:
                            nextPolicy as TeamHubVoiceTtsCoexistPolicy,
                        },
                        { forwardTtsConfigure: true },
                      )
                    }
                    value={coexistPolicy}
                  >
                    <SelectItem value="yield_to_llm">
                      {t(m.ttsCoexistYieldToLlm)}
                    </SelectItem>
                    <SelectItem value="keep_both">
                      {t(m.ttsCoexistKeepBoth)}
                    </SelectItem>
                  </Select>
                </div>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {formatTtsCoexistHint(selectedModel, coexistPolicy, t)}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}

      <TtsModelDialogs
        deleteTarget={activeDeleteTarget?.model ?? null}
        licenseTarget={activeLicenseTarget?.model ?? null}
        onCloseDelete={() => setDeleteTarget(null)}
        onCloseLicense={() => setLicenseTarget(null)}
        onConfirmDelete={handleConfirmDelete}
        onConfirmLicense={() => {
          if (!activeLicenseTarget) return;
          const { computerId: targetComputerId, model } = activeLicenseTarget;
          setLicenseTarget(null);
          startDownload(model, targetComputerId);
        }}
      />
    </section>
  );
}

function PreviewWave() {
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-3 items-end gap-0.5"
      data-tts-preview-wave=""
    >
      <span className="h-2 w-0.5 animate-pulse rounded-full bg-current motion-reduce:animate-none" />
      <span className="h-3 w-0.5 animate-pulse rounded-full bg-current [animation-delay:120ms] motion-reduce:animate-none" />
      <span className="h-1.5 w-0.5 animate-pulse rounded-full bg-current [animation-delay:240ms] motion-reduce:animate-none" />
    </span>
  );
}
