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
  TeamHubUpdateVoiceSettingsRequest,
  TeamHubVoiceSettings,
  TeamHubVoiceTtsCoexistPolicy,
  TeamHubVoiceTtsEngine,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  DEFAULT_VOICE_SETTINGS,
  localTtsQueryKey,
} from "./voice-settings-queries";
import {
  actOnLocalComputerTts,
  isValidLocalTtsVoiceId,
  localTtsActionMutationKey,
  localTtsQueryOptions,
  refreshLocalComputerTts,
} from "./voice-tts-queries";
import {
  formatSpeedBadge,
  formatTtsCoexistHint,
  formatTtsVoiceLabel,
  formatVolumeBadge,
  isCloningVoice,
  requiresTtsLicenseDisclosure,
  resolveSelectedTtsModel,
  ttsActionErrorCopy,
} from "./voice-tts-copy";
import { TtsModelDialogs, VoiceTtsModelRow } from "./voice-tts-model-row";
import {
  createVoiceTtsPlayer,
  type TtsPlaybackState,
  type VoiceTtsPlayer,
} from "./voice-tts-player";

const ACTIVE_DOWNLOAD_POLL_MS = 1_500;
const SLIDER_DEBOUNCE_MS = 150;
const MODEL_DEFAULT_VOICE = "__model_default__";
const SYSTEM_DEFAULT_VOICE = "__system_default__";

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
  settings: TeamHubVoiceSettings;
  tenantId: string;
}

interface SystemVoiceOption {
  readonly label: string;
  readonly value: string;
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
      value: id,
    });
  }
  return options;
}

/**
 * Bottom "Read aloud" section inside Settings → Voice (approved Variant A:
 * single-page unified flow with inline model download/remove, VRAM coexistence
 * policy, voice selector, speed/volume sliders, and live preview).
 */
export function VoiceTtsSection({
  computerId,
  computerName,
  computerOffline,
  localSpeech,
  onUpdateSettings,
  savingSettings,
  settings,
  tenantId,
}: VoiceTtsSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const engine: TeamHubVoiceTtsEngine =
    settings.tts_engine ?? DEFAULT_VOICE_SETTINGS.tts_engine ?? "local";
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

  const [actionError, setActionError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TeamHubLocalTtsModel | null>(
    null,
  );
  const [licenseTarget, setLicenseTarget] =
    useState<TeamHubLocalTtsModel | null>(null);
  const [pendingAction, setPendingAction] = useState<{
    action: string;
    modelId: string;
  } | null>(null);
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
    refetchInterval: (query) => {
      const models = query.state.data?.models;
      if (
        models?.some(
          (model) => model.state === "downloading" || model.state === "loading",
        )
      ) {
        return ACTIVE_DOWNLOAD_POLL_MS;
      }
      return false;
    },
  });

  const view = ttsQuery.data;
  const models = useMemo(() => view?.models ?? [], [view?.models]);
  const selectedModel = useMemo(
    () => resolveSelectedTtsModel(models, settings.tts_model_id),
    [models, settings.tts_model_id],
  );

  const canRefresh = Boolean(
    localSpeech && computerId && !computerOffline && view?.viewer_is_owner,
  );
  const canAct = Boolean(canRefresh && view?.available);

  const refreshMutation = useMutation({
    mutationFn: async () => {
      if (!computerId) throw new Error("No computer selected");
      return refreshLocalComputerTts(client, tenantId, computerId);
    },
    onError: (error) => {
      const code = error instanceof TeamHubError ? error.code : undefined;
      setActionError(ttsActionErrorCopy(code, t));
    },
    onMutate: () => setActionError(null),
    onSettled: () => {
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, computerId),
        });
      }
    },
  });

  const actionMutation = useMutation({
    mutationFn: async (body: TeamHubLocalTtsActionRequest) => {
      if (!computerId) throw new Error("No computer selected");
      return actOnLocalComputerTts(client, tenantId, computerId, body);
    },
    mutationKey: localTtsActionMutationKey(tenantId, computerId ?? ""),
    onError: (error) => {
      const code = error instanceof TeamHubError ? error.code : undefined;
      setActionError(ttsActionErrorCopy(code, t));
    },
    onMutate: (body) => {
      setActionError(null);
      if (body.model_id) {
        setPendingAction({ action: body.action, modelId: body.model_id });
      }
    },
    onSettled: () => {
      setPendingAction(null);
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, computerId),
        });
      }
    },
  });

  function startDownload(model: TeamHubLocalTtsModel) {
    actionMutation.mutate({
      action: "download",
      include_gpu_engine: model.gpu_supported && settings.use_gpu,
      model_id: model.id,
    });
  }

  function handleDownload(model: TeamHubLocalTtsModel) {
    if (requiresTtsLicenseDisclosure(model)) {
      setLicenseTarget(model);
      return;
    }
    startDownload(model);
  }

  function handleCancel(model: TeamHubLocalTtsModel) {
    actionMutation.mutate({
      action: "cancel",
      model_id: model.id,
    });
  }

  function handleConfirmDelete() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    actionMutation.mutate({
      action: "remove",
      model_id: target.id,
    });
  }

  function handleSelectModel(nextModelId: string) {
    const model = models.find((item) => item.id === nextModelId);
    const nextVoice = model?.default_voice ?? model?.voices?.[0]?.id ?? null;
    onUpdateSettings(
      {
        tts_model_id: nextModelId,
        tts_voice: nextVoice,
      },
      { forwardTtsConfigure: true },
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

  const showCloneReminder =
    engine === "local" && isCloningVoice(activeLocalVoice);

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
    engine === "cloud"
      ? t(m.ttsEngineCloudUnavailable)
      : engine === "local" && !localModelReady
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
        text: t(m.ttsPreviewSample),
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

  return (
    <section
      aria-labelledby="voice-read-aloud-heading"
      className="space-y-3"
      data-voice-tts-section
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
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
        {canRefresh ? (
          <Button
            aria-label={t(m.ttsRefreshAction)}
            loading={refreshMutation.isPending}
            onClick={() => refreshMutation.mutate()}
            size="compact"
            title={t(m.ttsRefreshAction)}
            tone="ghost"
          >
            {refreshMutation.isPending ? null : (
              <Icon icon={RefreshIcon} size={14} />
            )}
          </Button>
        ) : null}
      </div>

      {actionError ? (
        <FormFeedback tone="danger">{actionError}</FormFeedback>
      ) : null}

      <div className="divide-y divide-border/50 rounded-2xl bg-card shadow-sm">
        {/* Row 1: Read-aloud button toggle */}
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

        {/* Row 2: Auto-read replies toggle */}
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

        {/* Row 3: TTS engine selector */}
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
                  const typedEngine = nextEngine as TeamHubVoiceTtsEngine;
                  playerRef.current?.stop();
                  setPlayback({ status: "idle" });
                  setPreviewError(null);
                  const nextVoice =
                    typedEngine === "local"
                      ? (selectedModel?.default_voice ??
                        selectedModel?.voices?.[0]?.id ??
                        null)
                      : null;
                  onUpdateSettings(
                    {
                      tts_engine: typedEngine,
                      tts_voice: nextVoice,
                    },
                    { forwardTtsConfigure: typedEngine === "local" },
                  );
                }}
                value={engine}
              >
                <SelectItem value="local">{t(m.ttsEngineLocal)}</SelectItem>
                <SelectItem value="system">{t(m.ttsEngineSystem)}</SelectItem>
                <SelectItem value="cloud">{t(m.ttsEngineCloud)}</SelectItem>
              </Select>
            </div>
          </div>
          {engine === "system" ? (
            <p className="text-xs text-muted-foreground">
              {t(m.ttsEngineSystemHint)}
            </p>
          ) : engine === "cloud" ? (
            <div className="rounded-xl border border-border/50 bg-muted/25 px-3.5 py-2.5 text-xs text-muted-foreground">
              {t(m.ttsEngineCloudUnavailable)}
            </div>
          ) : null}
        </div>

        {/* Row 4: Inline TTS model selector + inline download/remove subrow */}
        {engine === "local" ? (
          <VoiceTtsModelRow
            canAct={canAct}
            canRefresh={canRefresh}
            computerId={computerId}
            computerName={computerName}
            computerOffline={computerOffline}
            isError={ttsQuery.isError}
            isLoading={ttsQuery.isLoading}
            localSpeech={localSpeech}
            models={models}
            onCancel={handleCancel}
            onDownload={handleDownload}
            onRefresh={() => refreshMutation.mutate()}
            onRemoveRequest={setDeleteTarget}
            onRetryQuery={() => void ttsQuery.refetch()}
            onSelectModel={handleSelectModel}
            onSwitchToSystem={() =>
              onUpdateSettings({ tts_engine: "system", tts_voice: null })
            }
            pendingAction={pendingAction}
            refreshing={refreshMutation.isPending}
            selectedModel={selectedModel}
            tenantId={tenantId}
            view={view}
          />
        ) : null}

        {/* Row 5: Keep chat model loaded coexistence policy */}
        {engine === "local" ? (
          <div className="space-y-2 px-4 py-3.5">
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

        {/* Row 6: Voice selector + GB 45438-2025 cloning compliance reminder */}
        {engine !== "cloud" ? (
          <div className="space-y-3 px-4 py-3.5">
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
              <div className="shrink-0 sm:w-72">
                {engine === "local" ? (
                  <Select
                    aria-label={t(m.ttsVoiceLabel)}
                    className="w-full"
                    disabled={savingSettings || localVoices.length === 0}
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
                    placeholder={t(m.ttsVoiceUnavailable)}
                    value={activeLocalVoiceId}
                  >
                    {localVoices.length === 0 ? (
                      <SelectItem value={MODEL_DEFAULT_VOICE}>
                        {t(m.ttsVoiceModelDefault)}
                      </SelectItem>
                    ) : (
                      localVoices.map((voice) => (
                        <SelectItem key={voice.id} value={voice.id}>
                          {formatTtsVoiceLabel(voice)}
                        </SelectItem>
                      ))
                    )}
                  </Select>
                ) : (
                  <Select
                    aria-label={t(m.ttsVoiceLabel)}
                    className="w-full"
                    disabled={savingSettings}
                    onValueChange={(nextVoice) =>
                      onUpdateSettings({
                        tts_voice:
                          nextVoice === SYSTEM_DEFAULT_VOICE ? null : nextVoice,
                      })
                    }
                    value={activeSystemVoiceId}
                  >
                    <SelectItem value={SYSTEM_DEFAULT_VOICE}>
                      {t(m.ttsVoiceSystemDefault)}
                    </SelectItem>
                    {systemVoices.map((voice) => (
                      <SelectItem key={voice.value} value={voice.value}>
                        {voice.label}
                      </SelectItem>
                    ))}
                  </Select>
                )}
              </div>
            </div>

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
        ) : null}

        {/* Row 7: Speed slider */}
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

        {/* Row 8: Volume slider */}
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

        {/* Row 9: Preview voice */}
        <div className="space-y-2.5 px-4 py-3.5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.ttsPreviewLabel)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {playback.status === "synthesizing"
                  ? t(m.ttsPreviewLoading)
                  : playback.status === "playing"
                    ? playback.device
                      ? t(m.ttsPreviewPlayingDevice, {
                          device: playback.device.toUpperCase(),
                        })
                      : t(m.ttsPreviewPlaying)
                    : (previewDisabledHint ?? t(m.ttsPreviewDescription))}
              </p>
            </div>
            <div className="shrink-0">
              <Button
                disabled={!canPreview && playback.status === "idle"}
                onClick={() => void handleTogglePreview()}
                size="compact"
                tone={playback.status === "idle" ? "secondary" : "primary"}
              >
                <Icon
                  icon={playback.status === "idle" ? PlayIcon : StopIcon}
                  size={13}
                />
                <span>
                  {playback.status === "idle"
                    ? t(m.ttsPreviewAction)
                    : t(m.ttsPreviewStop)}
                </span>
              </Button>
            </div>
          </div>

          {previewError ? (
            <FormFeedback tone="danger">{previewError}</FormFeedback>
          ) : null}
        </div>
      </div>

      <TtsModelDialogs
        deleteTarget={deleteTarget}
        licenseTarget={licenseTarget}
        onCloseDelete={() => setDeleteTarget(null)}
        onCloseLicense={() => setLicenseTarget(null)}
        onConfirmDelete={handleConfirmDelete}
        onConfirmLicense={() => {
          if (!licenseTarget) return;
          const target = licenseTarget;
          setLicenseTarget(null);
          startDownload(target);
        }}
      />
    </section>
  );
}
