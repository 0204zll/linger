import { PlayIcon, Shield01Icon, StopIcon } from "@hugeicons/core-free-icons";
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
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import {
  requestedVoiceModelSnapshot,
  useVoiceModelActionState,
  type RequestedVoiceModelSnapshot,
} from "./use-voice-model-action-state";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import { SettingsCard, SettingsSection } from "./voice-settings-layout";
import {
  DEFAULT_VOICE_SETTINGS,
  localTtsQueryKey,
} from "./voice-settings-queries";
import {
  formatTtsVoiceLabel,
  isCloningVoice,
  resolveSelectedTtsModel,
  ttsActionErrorCopy,
  ttsFallbackReasonCopy,
} from "./voice-tts-copy";
import { TtsModelDialogs, VoiceTtsModelRow } from "./voice-tts-model-row";
import {
  createVoiceTtsPlayer,
  type TtsPlaybackState,
  type VoiceTtsPlayer,
} from "./voice-tts-player";
import { staticTtsPreviewUrl } from "./voice-tts-preview-samples";
import {
  actOnLocalComputerTts,
  isValidLocalTtsVoiceId,
  localTtsActionMutationKey,
  localTtsQueryOptions,
  refreshLocalComputerTts,
} from "./voice-tts-queries";

const MODEL_DEFAULT_VOICE = "__model_default__";

interface LocalTtsActionVariables {
  readonly computerId: string | undefined;
  readonly request: TeamHubLocalTtsActionRequest;
}

interface LocalTtsActionContext {
  readonly requestedFrom: RequestedVoiceModelSnapshot;
  readonly seq: number | undefined;
}

export interface VoiceTtsSectionProps {
  computerId?: string;
  computerName?: string;
  computerOffline: boolean;
  localSpeech?: boolean;
  onUpdateSettings: (
    patch: TeamHubUpdateVoiceSettingsRequest,
    options?: { forwardTtsConfigure?: boolean },
  ) => void;
  savingSettings: boolean;
  settings: TeamHubVoiceSettings;
  tenantId: string;
}

function useLocalTtsLibrary({
  computerId,
  computerOffline,
  enabled,
  onBeforeSelect,
  onUpdateSettings,
  settings,
  tenantId,
}: {
  computerId?: string;
  computerOffline: boolean;
  enabled: boolean;
  onBeforeSelect?: () => void;
  onUpdateSettings: (
    patch: TeamHubUpdateVoiceSettingsRequest,
    options?: { forwardTtsConfigure?: boolean },
  ) => void;
  settings: TeamHubVoiceSettings;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const [actionErrorByComputer, setActionErrorByComputer] = useState<
    Record<string, string>
  >({});
  const [deleteTarget, setDeleteTarget] = useState<TeamHubLocalTtsModel | null>(
    null,
  );
  function setComputerActionError(
    targetComputerId: string | undefined,
    message: string,
  ) {
    if (!targetComputerId) return;
    setActionErrorByComputer((current) => ({
      ...current,
      [targetComputerId]: message,
    }));
  }

  function clearComputerActionError(targetComputerId: string | undefined) {
    if (!targetComputerId) return;
    setActionErrorByComputer((current) => {
      if (!(targetComputerId in current)) return current;
      const { [targetComputerId]: _cleared, ...rest } = current;
      return rest;
    });
  }

  const actionError = computerId
    ? (actionErrorByComputer[computerId] ?? null)
    : null;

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

  const ttsQuery = useQuery({
    ...localTtsQueryOptions(client, tenantId, computerId ?? ""),
    enabled: enabled && Boolean(computerId),
    refetchInterval: (query) => actionState.pollInterval(query.state.data),
  });

  const view = ttsQuery.data;

  const models = useMemo(
    () =>
      [...(view?.models ?? [])].sort(
        (left, right) =>
          Number(right.id === "moss-tts-nano-100m") -
          Number(left.id === "moss-tts-nano-100m"),
      ),
    [view?.models],
  );
  const selectedModel = useMemo(
    () => resolveSelectedTtsModel(view?.models ?? [], settings.tts_model_id),
    [view?.models, settings.tts_model_id],
  );

  const canRefresh = Boolean(
    computerId && !computerOffline && view?.viewer_is_owner,
  );
  const canAct = Boolean(canRefresh && view?.available);

  const refreshMutation = useMutation({
    mutationFn: async () => {
      if (!computerId) throw new Error("No computer selected");
      return refreshLocalComputerTts(client, tenantId, computerId);
    },
    onError: (error) => {
      const code = error instanceof TeamHubError ? error.code : undefined;
      setComputerActionError(computerId, ttsActionErrorCopy(code, t));
    },
    onMutate: () => clearComputerActionError(computerId),
    onSettled: () => {
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, computerId),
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
        targetComputerId &&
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
        targetComputerId &&
        request.model_id &&
        context &&
        (request.action === "download" || request.action === "load")
      ) {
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
      const seq =
        targetComputerId && request.model_id
          ? actionState.beginAction(
              targetComputerId,
              request.model_id,
              request.action,
            )
          : undefined;
      const targetView = targetComputerId
        ? queryClient.getQueryData<TeamHubLocalTtsView>(
            localTtsQueryKey(tenantId, targetComputerId),
          )
        : undefined;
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
      { computerId: targetComputerId, request },
      context,
    ) => {
      if (targetComputerId && request.model_id) {
        actionState.recordAccepted({
          action: request.action,
          computerId: targetComputerId,
          modelId: request.model_id,
          requestedFrom: context.requestedFrom,
          seq: context.seq,
        });
      }
    },
    onSettled: (
      _data,
      _error,
      { computerId: targetComputerId, request },
      context,
    ) => {
      if (targetComputerId && request.model_id) {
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

  function handleDownload(model: TeamHubLocalTtsModel) {
    actionMutation.mutate({
      computerId,
      request: {
        action: "download",
        include_gpu_engine: model.gpu_supported && settings.use_gpu,
        model_id: model.id,
      },
    });
  }

  function handleCancel(model: TeamHubLocalTtsModel) {
    actionMutation.mutate({
      computerId,
      request: {
        action: "cancel",
        model_id: model.id,
      },
    });
  }

  function handleConfirmDelete() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    actionMutation.mutate({
      computerId,
      request: {
        action: "remove",
        model_id: target.id,
      },
    });
  }

  function handleSelectModel(nextModelId: string) {
    onBeforeSelect?.();
    const model = models.find((item) => item.id === nextModelId);
    const nextVoice = model?.default_voice ?? model?.voices?.[0]?.id ?? null;
    onUpdateSettings(
      {
        tts_engine: "local",
        tts_model_id: nextModelId,
        tts_voice: nextVoice,
      },
      { forwardTtsConfigure: true },
    );
  }

  return {
    actionError,
    canAct,
    canRefresh,
    deleteTarget,
    getPendingAction: (modelId: string) =>
      actionState.getRowPendingAction(modelId, view),
    handleCancel,
    handleConfirmDelete,
    handleDownload,
    handleSelectModel,
    models,
    refreshMutation,
    selectedModel,
    setDeleteTarget,
    ttsQuery,
    view,
  };
}

/**
 * The Speaking block of Settings → Voice: local TTS models, followed by the
 * voice selector and inline preview.
 */
export function VoiceTtsSection({
  computerId,
  computerName,
  computerOffline,
  localSpeech = true,
  onUpdateSettings,
  savingSettings,
  settings,
  tenantId,
}: VoiceTtsSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();

  const localEngineActive = localSpeech && settings.tts_engine !== "system";
  const savedSpeed =
    settings.tts_speed ?? DEFAULT_VOICE_SETTINGS.tts_speed ?? 1;
  const savedVolume =
    settings.tts_volume ?? DEFAULT_VOICE_SETTINGS.tts_volume ?? 100;

  const [playback, setPlayback] = useState<TtsPlaybackState>({
    status: "idle",
  });
  const [previewError, setPreviewError] = useState<string | null>(null);

  const playerRef = useRef<VoiceTtsPlayer | null>(null);

  useEffect(() => {
    const player = createVoiceTtsPlayer();
    playerRef.current = player;
    return () => player.stop();
  }, []);

  function stopPreview() {
    playerRef.current?.stop();
    setPlayback({ status: "idle" });
    setPreviewError(null);
  }

  const library = useLocalTtsLibrary({
    computerId,
    computerOffline,
    enabled: localSpeech,
    onBeforeSelect: stopPreview,
    onUpdateSettings,
    settings,
    tenantId,
  });

  const localVoices = useMemo(
    () => library.selectedModel?.voices ?? [],
    [library.selectedModel?.voices],
  );
  const activeLocalVoiceId = useMemo(() => {
    if (
      settings.tts_voice &&
      localVoices.some((voice) => voice.id === settings.tts_voice)
    ) {
      return settings.tts_voice;
    }
    return (
      library.selectedModel?.default_voice ??
      localVoices[0]?.id ??
      MODEL_DEFAULT_VOICE
    );
  }, [localVoices, library.selectedModel?.default_voice, settings.tts_voice]);

  const activeLocalVoice = useMemo(
    () => localVoices.find((voice) => voice.id === activeLocalVoiceId),
    [activeLocalVoiceId, localVoices],
  );

  const showCloneReminder =
    localEngineActive && isCloningVoice(activeLocalVoice);

  const localModelReady = Boolean(
    computerId &&
    !computerOffline &&
    library.view?.available &&
    library.selectedModel &&
    (library.selectedModel.state === "idle" ||
      library.selectedModel.state === "loaded"),
  );

  // Silently pre-warm the active idle local TTS model while the user visits
  // Voice Settings or switches models so Voice Mode starts hot.
  const prewarmedModelRef = useRef<string | null>(null);
  const selectedModelId = library.selectedModel?.id;
  const selectedModelState = library.selectedModel?.state;
  const selectedModelHasError = Boolean(library.selectedModel?.error);
  useEffect(() => {
    if (
      !localEngineActive ||
      !library.canAct ||
      !computerId ||
      !selectedModelId ||
      selectedModelState !== "idle" ||
      selectedModelHasError
    ) {
      return;
    }
    const key = `${computerId}:${selectedModelId}`;
    if (prewarmedModelRef.current === key) return;
    prewarmedModelRef.current = key;
    const keepLoadedSeconds =
      settings.tts_coexist_policy === "keep_both" ? 900 : 600;
    void actOnLocalComputerTts(client, tenantId, computerId, {
      action: "load",
      keep_loaded_seconds: keepLoadedSeconds,
      model_id: selectedModelId,
      use_gpu: settings.use_gpu,
    }).catch(() => undefined);
  }, [
    client,
    computerId,
    library.canAct,
    localEngineActive,
    selectedModelHasError,
    selectedModelId,
    selectedModelState,
    settings.tts_coexist_policy,
    settings.use_gpu,
    tenantId,
  ]);

  const staticPreviewUrl = staticTtsPreviewUrl(
    library.selectedModel?.id,
    activeLocalVoiceId,
  );

  const canPreview = Boolean(staticPreviewUrl) || localModelReady;

  const previewDisabledTitle = !canPreview
    ? computerOffline || !computerId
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
      activeLocalVoiceId !== MODEL_DEFAULT_VOICE &&
      isValidLocalTtsVoiceId(activeLocalVoiceId)
        ? activeLocalVoiceId
        : undefined;

    try {
      await player.play({
        client,
        computerId,
        engine: "local",
        modelId: library.selectedModel?.id,
        onProgress: setPlayback,
        sampleRate: library.selectedModel?.sample_rate,
        speed: savedSpeed,
        ...(staticPreviewUrl ? { staticPreviewUrl } : {}),
        tenantId,
        text: t(m.ttsPreviewSample),
        voice: voiceParam,
        volume: savedVolume,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      if (error instanceof TeamHubError) {
        setPreviewError(ttsActionErrorCopy(error.code, t));
        return;
      }
      setPreviewError(t(m.ttsPreviewFailed));
    }
  }

  const ttsRuntime = library.view?.runtime;
  const ttsRuntimeFailed = Boolean(
    localEngineActive &&
    library.view?.available &&
    ttsRuntime?.state === "error" &&
    (!ttsRuntime.active_model ||
      ttsRuntime.active_model === library.selectedModel?.id),
  );
  const ttsFallbackNotice =
    localEngineActive &&
    ttsRuntime?.fallback_reason &&
    library.selectedModel &&
    library.selectedModel.id === ttsRuntime.active_model
      ? ttsFallbackReasonCopy(ttsRuntime.fallback_reason, t)
      : undefined;

  return (
    <SettingsSection title={t(m.speakingHeading)}>
      <div data-voice-tts-section>
        {localSpeech ? (
          <>
            {library.actionError ? (
              <div className="mb-2.5">
                <FormFeedback tone="danger">{library.actionError}</FormFeedback>
              </div>
            ) : ttsRuntimeFailed && !library.selectedModel?.error ? (
              // A model carrying its own error already shows it on its row.
              <div className="mb-2.5">
                <FormFeedback tone="danger">
                  {ttsRuntime?.fallback_detail || t(m.statusLoadFailed)}
                </FormFeedback>
              </div>
            ) : ttsFallbackNotice ? (
              <p
                className="mb-2.5 px-1 text-xs text-muted-foreground"
                role="status"
              >
                {ttsFallbackNotice}
              </p>
            ) : null}
            <VoiceTtsModelRow
              canAct={library.canAct}
              canRefresh={library.canRefresh}
              computerId={computerId}
              computerName={computerName}
              computerOffline={computerOffline}
              getPendingAction={library.getPendingAction}
              isError={library.ttsQuery.isError}
              isLoading={library.ttsQuery.isLoading}
              localEngineActive={localEngineActive}
              localSpeech={localSpeech}
              models={library.models}
              onCancel={library.handleCancel}
              onDownload={library.handleDownload}
              onRefresh={() => library.refreshMutation.mutate()}
              onRemoveRequest={library.setDeleteTarget}
              onRetryQuery={() => void library.ttsQuery.refetch()}
              onSelectModel={library.handleSelectModel}
              refreshing={library.refreshMutation.isPending}
              savingSettings={savingSettings}
              selectedModel={library.selectedModel}
              tenantId={tenantId}
              view={library.view}
            />
          </>
        ) : null}
      </div>

      <SettingsCard>
        {/* Row 2: Voice selector + inline Preview button */}
        <div className="space-y-3 px-4 py-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.ttsVoiceLabel)}
              </p>
              {playback.status !== "idle" ? (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {playback.status === "synthesizing"
                    ? t(m.ttsPreviewLoading)
                    : playback.device
                      ? t(m.ttsPreviewPlayingDevice, {
                          device: playback.device.toUpperCase(),
                        })
                      : t(m.ttsPreviewPlaying)}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <div className="min-w-0 flex-1 sm:w-52 sm:flex-none">
                <Select
                  aria-label={t(m.ttsVoiceLabel)}
                  className="w-full"
                  disabled={savingSettings || localVoices.length === 0}
                  onValueChange={(nextVoice) => {
                    stopPreview();
                    onUpdateSettings(
                      {
                        ...(!localEngineActive
                          ? {
                              tts_engine: "local",
                              ...(library.selectedModel
                                ? { tts_model_id: library.selectedModel.id }
                                : {}),
                            }
                          : {}),
                        tts_voice:
                          nextVoice === MODEL_DEFAULT_VOICE ? null : nextVoice,
                      },
                      { forwardTtsConfigure: true },
                    );
                  }}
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
              </div>
              <Button
                disabled={!canPreview && playback.status === "idle"}
                onClick={() => void handleTogglePreview()}
                size="compact"
                title={previewDisabledTitle}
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
      </SettingsCard>

      <TtsModelDialogs
        deleteTarget={library.deleteTarget}
        models={library.models}
        onCloseDelete={() => library.setDeleteTarget(null)}
        onConfirmDelete={library.handleConfirmDelete}
      />
    </SettingsSection>
  );
}
