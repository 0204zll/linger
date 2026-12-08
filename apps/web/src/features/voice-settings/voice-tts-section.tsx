import {
  PlayIcon,
  RefreshIcon,
  Shield01Icon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import {
  readTtsEnabled,
  subscribeTtsEnabled,
  writeTtsEnabled,
} from "@/features/rooms/voice-control/voice-control-storage";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalTtsActionRequest,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
  TeamHubUpdateVoiceSettingsRequest,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  requestedVoiceModelSnapshot,
  useVoiceModelActionState,
  type RequestedVoiceModelSnapshot,
} from "./use-voice-model-action-state";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  DEFAULT_VOICE_SETTINGS,
  localTtsQueryKey,
  refreshVoiceMediaPolicy,
  updateVoiceSettings,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "./voice-settings-queries";
import { speechModelDisplayName } from "./voice-speech-copy";
import {
  VoiceModelOption,
  voiceModelPopupClassName,
  voiceModelSelectClassName,
} from "./voice-model-option";
import {
  formatSpeedBadge,
  formatTtsVoiceLabel,
  groupSystemVoices,
  isCloningVoice,
  preferredSystemVoiceLanguages,
  requiresTtsLicenseDisclosure,
  resolveSelectedTtsModel,
  ttsActionErrorCopy,
  ttsFallbackReasonCopy,
  type SystemVoiceDescriptor,
} from "./voice-tts-copy";
import { TtsModelDialogs, VoiceTtsModelRow } from "./voice-tts-model-row";
import {
  createVoiceTtsPlayer,
  type TtsPlaybackState,
  type VoiceTtsPlayer,
} from "./voice-tts-player";
import {
  actOnLocalComputerTts,
  configureLocalComputerTts,
  isValidLocalTtsVoiceId,
  localTtsActionMutationKey,
  localTtsQueryOptions,
  refreshLocalComputerTts,
} from "./voice-tts-queries";

const SLIDER_DEBOUNCE_MS = 150;
const MODEL_DEFAULT_VOICE = "__model_default__";
const SYSTEM_TTS_ENGINE_VALUE = "__system__";
const SYSTEM_DEFAULT_VOICE = "__system_default__";
const SYSTEM_OTHER_DIVIDER = "__system_other_divider__";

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
  /** Render as a subheading block inside the unified Models section. */
  embedded?: boolean;
  /** Whether Live voice currently handles Voice Mode (updates the scope pill). */
  liveActive?: boolean;
  localSpeech: boolean;
  onUpdateSettings: (
    patch: TeamHubUpdateVoiceSettingsRequest,
    options?: { forwardTtsConfigure?: boolean },
  ) => void;
  savingSettings: boolean;
  settings: TeamHubVoiceSettings;
  tenantId: string;
}

export interface VoiceLocalTtsModelsSectionProps {
  computerId?: string;
  computerName?: string;
  computerOffline?: boolean;
  /** Optional custom heading label; defaults to Text-to-speech. */
  heading?: string;
  /** Heading element level; defaults to h2. */
  headingLevel?: "h2" | "h3";
  tenantId: string;
}

function readRawSystemVoices(): SystemVoiceDescriptor[] {
  if (
    typeof window === "undefined" ||
    !("speechSynthesis" in window) ||
    typeof window.speechSynthesis?.getVoices !== "function"
  ) {
    return [];
  }
  return window.speechSynthesis.getVoices().map((voice) => ({
    default: voice.default,
    lang: voice.lang,
    localService: voice.localService,
    name: voice.name,
    voiceURI: voice.voiceURI,
  }));
}

function useLocalTtsLibrary({
  computerId,
  computerOffline,
  localSpeech,
  onBeforeSelect,
  onUpdateSettings,
  settings,
  tenantId,
}: {
  computerId?: string;
  computerOffline: boolean;
  localSpeech: boolean;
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
  const [licenseTarget, setLicenseTarget] =
    useState<TeamHubLocalTtsModel | null>(null);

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
    enabled: localSpeech && Boolean(computerId),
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

  function startDownload(model: TeamHubLocalTtsModel) {
    actionMutation.mutate({
      computerId,
      request: {
        action: "download",
        include_gpu_engine: model.gpu_supported && settings.use_gpu,
        model_id: model.id,
      },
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
    licenseTarget,
    models,
    refreshMutation,
    selectedModel,
    setDeleteTarget,
    setLicenseTarget,
    startDownload,
    ttsQuery,
    view,
  };
}

/**
 * Shared local TTS model list mounted in Settings → Models (both under the
 * Voice tab and under Local model → Available). Reads and mutates the same
 * TanStack Query cache as Settings → Voice so download progress and active
 * model selection stay synced across pages.
 */
export function VoiceLocalTtsModelsSection({
  computerId,
  computerName,
  computerOffline = false,
  heading,
  headingLevel = "h2",
  tenantId,
}: VoiceLocalTtsModelsSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const settingsQuery = useQuery(voiceSettingsQueryOptions(client, tenantId));
  const settings: TeamHubVoiceSettings =
    settingsQuery.data ?? DEFAULT_VOICE_SETTINGS;
  const engine: "local" | "system" =
    settings.tts_engine === "system" ? "system" : "local";

  const [saveError, setSaveError] = useState<string | null>(null);

  const settingsMutation = useMutation({
    mutationFn: async ({
      forwardTtsConfigure,
      patch,
    }: {
      forwardTtsConfigure?: boolean;
      patch: TeamHubUpdateVoiceSettingsRequest;
    }) => {
      const nextPatch: TeamHubUpdateVoiceSettingsRequest =
        computerId && patch.tts_engine === "local"
          ? { ...patch, local_computer_id: computerId }
          : patch;
      const updated = await updateVoiceSettings(client, tenantId, nextPatch);
      if (forwardTtsConfigure && computerId && !computerOffline) {
        await configureLocalComputerTts(client, tenantId, computerId, updated);
      }
      return updated;
    },
    onError: () => setSaveError(t(m.errorSettingsSave)),
    onMutate: () => setSaveError(null),
    onSuccess: (updated) => {
      queryClient.setQueryData(voiceSettingsQueryKey(tenantId), updated);
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, computerId),
        });
      }
      void refreshVoiceMediaPolicy(client, tenantId);
    },
  });

  const library = useLocalTtsLibrary({
    computerId,
    computerOffline,
    localSpeech: true,
    onUpdateSettings: (patch, options) =>
      settingsMutation.mutate({
        forwardTtsConfigure: options?.forwardTtsConfigure,
        patch,
      }),
    settings,
    tenantId,
  });

  const headingText = heading ?? t(m.ttsSectionHeading);
  const combinedError = library.actionError ?? saveError;

  return (
    <div className="space-y-3" data-voice-local-tts-section>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {headingLevel === "h3" ? (
          <h3 className="px-1 text-xs font-medium text-muted-foreground">
            {headingText}
          </h3>
        ) : (
          <h2 className="text-sm font-medium text-foreground">{headingText}</h2>
        )}
        {library.canRefresh ? (
          <Button
            aria-label={t(m.ttsRefreshAction)}
            loading={library.refreshMutation.isPending}
            onClick={() => library.refreshMutation.mutate()}
            size="compact"
            title={t(m.ttsRefreshAction)}
            tone="ghost"
          >
            {library.refreshMutation.isPending ? null : (
              <Icon icon={RefreshIcon} size={14} />
            )}
          </Button>
        ) : null}
      </div>

      {combinedError ? (
        <FormFeedback tone="danger">{combinedError}</FormFeedback>
      ) : null}

      <VoiceTtsModelRow
        canAct={library.canAct}
        canRefresh={library.canRefresh}
        computerId={computerId}
        computerName={computerName}
        computerOffline={computerOffline}
        engine={engine}
        getPendingAction={library.getPendingAction}
        isError={library.ttsQuery.isError}
        isLoading={library.ttsQuery.isLoading}
        localSpeech
        models={library.models}
        onCancel={library.handleCancel}
        onDownload={library.handleDownload}
        onRefresh={() => library.refreshMutation.mutate()}
        onRemoveRequest={library.setDeleteTarget}
        onRetryQuery={() => void library.ttsQuery.refetch()}
        onSelectModel={library.handleSelectModel}
        onSwitchToSystem={() =>
          settingsMutation.mutate({
            patch: { tts_engine: "system", tts_voice: null },
          })
        }
        refreshing={library.refreshMutation.isPending}
        savingSettings={settingsMutation.isPending}
        selectedModel={library.selectedModel}
        showSystemSpeech={false}
        tenantId={tenantId}
        view={library.view}
      />

      <TtsModelDialogs
        deleteTarget={library.deleteTarget}
        licenseTarget={library.licenseTarget}
        onCloseDelete={() => library.setDeleteTarget(null)}
        onCloseLicense={() => library.setLicenseTarget(null)}
        onConfirmDelete={library.handleConfirmDelete}
        onConfirmLicense={() => {
          if (!library.licenseTarget) return;
          const target = library.licenseTarget;
          library.setLicenseTarget(null);
          library.startDownload(target);
        }}
      />
    </div>
  );
}

/**
 * Streamlined Text-to-speech subsection inside Settings → Voice:
 * Card 1 lists local TTS models + System speech (mirroring Speech-to-text),
 * and Card 2 holds Voice (with inline Preview) and Speed.
 */
export function VoiceTtsSection({
  computerId,
  computerName,
  computerOffline,
  embedded = false,
  liveActive = false,
  localSpeech,
  onUpdateSettings,
  savingSettings,
  settings,
  tenantId,
}: VoiceTtsSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const ttsPreference = useSyncExternalStore(
    subscribeTtsEnabled,
    () => readTtsEnabled(tenantId),
    () => true,
  );

  const engine: "local" | "system" =
    settings.tts_engine === "system" ? "system" : "local";
  const savedSpeed =
    settings.tts_speed ?? DEFAULT_VOICE_SETTINGS.tts_speed ?? 1;
  const savedVolume =
    settings.tts_volume ?? DEFAULT_VOICE_SETTINGS.tts_volume ?? 100;

  const [rawSystemVoices, setRawSystemVoices] = useState<
    SystemVoiceDescriptor[]
  >(() => readRawSystemVoices());
  const [draftSpeed, setDraftSpeed] = useState<{
    base: number;
    value: number;
  } | null>(null);
  const [playback, setPlayback] = useState<TtsPlaybackState>({
    status: "idle",
  });
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [manageOpen, setManageOpen] = useState(false);

  const playerRef = useRef<VoiceTtsPlayer | null>(null);
  const speedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const player = createVoiceTtsPlayer();
    playerRef.current = player;
    return () => {
      player.stop();
      if (speedTimerRef.current !== null) {
        window.clearTimeout(speedTimerRef.current);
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
    const handleVoicesChanged = () => setRawSystemVoices(readRawSystemVoices());
    synth.addEventListener?.("voiceschanged", handleVoicesChanged);
    return () => {
      synth.removeEventListener?.("voiceschanged", handleVoicesChanged);
    };
  }, []);

  function stopPreview() {
    playerRef.current?.stop();
    setPlayback({ status: "idle" });
    setPreviewError(null);
  }

  const library = useLocalTtsLibrary({
    computerId,
    computerOffline,
    localSpeech,
    onBeforeSelect: stopPreview,
    onUpdateSettings,
    settings,
    tenantId,
  });

  function handleSwitchToSystem() {
    stopPreview();
    onUpdateSettings({ tts_engine: "system", tts_voice: null });
  }

  const displayedSpeed =
    draftSpeed && draftSpeed.base === savedSpeed
      ? draftSpeed.value
      : savedSpeed;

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

  const groupedSystemVoices = useMemo(
    () =>
      groupSystemVoices(rawSystemVoices, {
        preferredLanguages: preferredSystemVoiceLanguages(),
        selectedVoiceId: settings.tts_voice,
      }),
    [rawSystemVoices, settings.tts_voice],
  );
  const allSystemVoices = useMemo(
    () => [...groupedSystemVoices.preferred, ...groupedSystemVoices.other],
    [groupedSystemVoices],
  );

  const activeSystemVoiceId = useMemo(() => {
    if (
      settings.tts_voice &&
      allSystemVoices.some((voice) => voice.value === settings.tts_voice)
    ) {
      return settings.tts_voice;
    }
    return SYSTEM_DEFAULT_VOICE;
  }, [allSystemVoices, settings.tts_voice]);

  const showCloneReminder =
    engine === "local" && isCloningVoice(activeLocalVoice);

  const localModelReady = Boolean(
    localSpeech &&
    computerId &&
    !computerOffline &&
    library.view?.available &&
    library.selectedModel &&
    (library.selectedModel.state === "idle" ||
      library.selectedModel.state === "loaded"),
  );

  const canPreview =
    engine === "system" || (engine === "local" && localModelReady);

  const previewDisabledTitle =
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

    try {
      await player.play({
        client,
        computerId,
        engine,
        modelId: library.selectedModel?.id,
        onProgress: setPlayback,
        sampleRate: library.selectedModel?.sample_rate,
        speed: displayedSpeed,
        tenantId,
        text: t(m.ttsPreviewSample),
        voice: voiceParam,
        volume: savedVolume,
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

  const installedTtsModels = useMemo(
    () =>
      library.view?.available
        ? library.models.filter(
            (model) => model.state === "idle" || model.state === "loaded",
          )
        : [],
    [library.models, library.view?.available],
  );
  const hasLocalTtsDownloaded = installedTtsModels.length > 0;
  const hasTtsReady = engine === "system" || hasLocalTtsDownloaded;
  const ttsActive = hasTtsReady && ttsPreference;
  const ttsScopeActive = ttsActive && !liveActive;
  const ttsScopeLabel = !ttsActive
    ? t(m.scopeOff)
    : liveActive
      ? t(m.scopeStandardOnly)
      : t(m.scopeVoiceModeActive);

  const activeTtsSelectValue =
    engine === "system"
      ? SYSTEM_TTS_ENGINE_VALUE
      : library.selectedModel &&
          (library.selectedModel.state === "idle" ||
            library.selectedModel.state === "loaded")
        ? library.selectedModel.id
        : "";

  const ttsRuntime = library.view?.runtime;
  const ttsRuntimeFailed = Boolean(
    localSpeech &&
    engine === "local" &&
    library.view?.available &&
    ttsRuntime?.state === "error" &&
    (!ttsRuntime.active_model ||
      ttsRuntime.active_model === library.selectedModel?.id),
  );
  const ttsFallbackNotice =
    localSpeech &&
    engine === "local" &&
    ttsRuntime?.fallback_reason &&
    library.selectedModel &&
    library.selectedModel.id === ttsRuntime.active_model
      ? ttsFallbackReasonCopy(ttsRuntime.fallback_reason, t)
      : undefined;

  function handleSelectTtsOption(nextValue: string) {
    if (nextValue === SYSTEM_TTS_ENGINE_VALUE) {
      handleSwitchToSystem();
      return;
    }
    library.handleSelectModel(nextValue);
  }

  return (
    <section
      aria-labelledby="voice-read-aloud-heading"
      className="space-y-2.5"
      data-voice-tts-section
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {embedded ? (
          <h2
            className="text-xs font-semibold uppercase tracking-wide text-muted-foreground"
            id="voice-read-aloud-heading"
          >
            {t(m.ttsSectionHeading)}
          </h2>
        ) : (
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
        )}
        <div className="flex items-center gap-2.5">
          {embedded ? (
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium",
                ttsScopeActive
                  ? "border-border/70 bg-card text-app-success"
                  : "border-border/60 text-muted-foreground",
              )}
            >
              {ttsScopeActive ? (
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full bg-app-success"
                />
              ) : null}
              <span>{ttsScopeLabel}</span>
            </span>
          ) : null}
          <input
            aria-label={t(m.ttsSectionHeading)}
            checked={ttsActive}
            className="agent-connector-switch shrink-0"
            disabled={!hasTtsReady}
            onChange={(event) => {
              const next = event.target.checked;
              if (!next) stopPreview();
              writeTtsEnabled(tenantId, next);
            }}
            role="switch"
            type="checkbox"
          />
        </div>
      </div>

      {library.actionError && !manageOpen ? (
        <FormFeedback tone="danger">{library.actionError}</FormFeedback>
      ) : null}

      <div
        className={cn(
          "divide-y divide-border/50 rounded-2xl bg-card shadow-sm transition-opacity",
          !ttsActive && "opacity-55",
        )}
      >
        {/* Row 1: Model selector + Manage… modal trigger */}
        <div className="space-y-2.5 px-4 py-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="min-w-0 flex-1 text-sm font-medium text-foreground">
              {t(m.modelRowLabel)}
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <div className="w-36 max-w-full flex-none">
                <Select
                  aria-label={t(m.modelRowLabel)}
                  className={voiceModelSelectClassName}
                  disabled={savingSettings}
                  onValueChange={handleSelectTtsOption}
                  placeholder={t(m.modelNotConfigured)}
                  popupClassName={voiceModelPopupClassName}
                  value={activeTtsSelectValue}
                >
                  {localSpeech
                    ? installedTtsModels.map((model) => (
                        <SelectItem
                          key={model.id}
                          triggerLabel={speechModelDisplayName(
                            model.name,
                            model.id,
                          )}
                          value={model.id}
                        >
                          <VoiceModelOption
                            modelId={model.id}
                            name={speechModelDisplayName(model.name, model.id)}
                            selected={model.id === activeTtsSelectValue}
                          />
                        </SelectItem>
                      ))
                    : null}
                  <SelectItem
                    separated={localSpeech && installedTtsModels.length > 0}
                    triggerLabel={t(m.ttsEngineSystem)}
                    value={SYSTEM_TTS_ENGINE_VALUE}
                  >
                    <VoiceModelOption
                      name={t(m.ttsEngineSystem)}
                      selected={
                        activeTtsSelectValue === SYSTEM_TTS_ENGINE_VALUE
                      }
                    />
                  </SelectItem>
                </Select>
              </div>
              {localSpeech ? (
                <Button
                  onClick={() => setManageOpen(true)}
                  size="compact"
                  tone={!hasTtsReady ? "primary" : "secondary"}
                >
                  {t(m.actionManageModels)}
                </Button>
              ) : null}
            </div>
          </div>

          {ttsRuntimeFailed ? (
            <FormFeedback tone="danger">
              {library.selectedModel?.error?.message ||
                ttsRuntime?.fallback_detail ||
                t(m.statusLoadFailed)}
            </FormFeedback>
          ) : ttsFallbackNotice ? (
            <p className="text-xs text-muted-foreground" role="status">
              {ttsFallbackNotice}
            </p>
          ) : null}
        </div>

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
                    {groupedSystemVoices.preferred.map((voice) => (
                      <SelectItem key={voice.value} value={voice.value}>
                        {voice.label}
                      </SelectItem>
                    ))}
                    {groupedSystemVoices.other.length > 0 ? (
                      <SelectItem disabled value={SYSTEM_OTHER_DIVIDER}>
                        {`— ${t(m.ttsVoiceOtherLanguages)} —`}
                      </SelectItem>
                    ) : null}
                    {groupedSystemVoices.other.map((voice) => (
                      <SelectItem key={voice.value} value={voice.value}>
                        {voice.label}
                      </SelectItem>
                    ))}
                  </Select>
                )}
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

        {/* Row 3: Speed slider */}
        <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="min-w-0 flex-1 text-sm font-medium text-foreground">
            {t(m.ttsSpeedLabel)}
          </p>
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
      </div>

      {manageOpen ? (
        <ModalDialog
          closeOnBackdrop
          description={t(m.manageModelsDescription)}
          footer={
            <div className="flex w-full items-center justify-between gap-3">
              <Link
                className="text-xs font-medium text-app-link underline-offset-2 hover:underline"
                onClick={() => setManageOpen(false)}
                to={`/t/${tenantId}/settings/models`}
              >
                {t(m.openModelsSettings)}
              </Link>
              <Button
                onClick={() => setManageOpen(false)}
                size="compact"
                tone="primary"
              >
                {t(commonMessages.done)}
              </Button>
            </div>
          }
          headerActions={
            library.canRefresh ? (
              <Button
                aria-label={t(m.ttsRefreshAction)}
                loading={library.refreshMutation.isPending}
                onClick={() => library.refreshMutation.mutate()}
                size="compact"
                title={t(m.ttsRefreshAction)}
                tone="ghost"
              >
                {library.refreshMutation.isPending ? null : (
                  <Icon icon={RefreshIcon} size={14} />
                )}
              </Button>
            ) : undefined
          }
          onClose={() => setManageOpen(false)}
          size="lg"
          title={t(m.manageTtsTitle)}
        >
          <div className="space-y-3 px-5 py-4">
            {library.actionError ? (
              <FormFeedback tone="danger">{library.actionError}</FormFeedback>
            ) : null}
            <VoiceTtsModelRow
              canAct={library.canAct}
              canRefresh={library.canRefresh}
              computerId={computerId}
              computerName={computerName}
              computerOffline={computerOffline}
              engine={engine}
              getPendingAction={library.getPendingAction}
              isError={library.ttsQuery.isError}
              isLoading={library.ttsQuery.isLoading}
              localSpeech={localSpeech}
              models={library.models}
              onCancel={library.handleCancel}
              onDownload={library.handleDownload}
              onRefresh={() => library.refreshMutation.mutate()}
              onRemoveRequest={library.setDeleteTarget}
              onRetryQuery={() => void library.ttsQuery.refetch()}
              onSelectModel={library.handleSelectModel}
              onSwitchToSystem={handleSwitchToSystem}
              refreshing={library.refreshMutation.isPending}
              savingSettings={savingSettings}
              selectedModel={library.selectedModel}
              tenantId={tenantId}
              view={library.view}
            />
          </div>
        </ModalDialog>
      ) : null}

      <TtsModelDialogs
        deleteTarget={library.deleteTarget}
        licenseTarget={library.licenseTarget}
        onCloseDelete={() => library.setDeleteTarget(null)}
        onCloseLicense={() => library.setLicenseTarget(null)}
        onConfirmDelete={library.handleConfirmDelete}
        onConfirmLicense={() => {
          if (!library.licenseTarget) return;
          const target = library.licenseTarget;
          library.setLicenseTarget(null);
          library.startDownload(target);
        }}
      />
    </section>
  );
}
