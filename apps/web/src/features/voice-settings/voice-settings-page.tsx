import {
  ArrowDown01Icon,
  CloudIcon,
  InformationCircleIcon,
  LinkSquare02Icon,
  Mic01Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import {
  ProviderKeyLink,
  useProviderKeyForm,
} from "@/features/apps/provider-key-form";
import { Hint } from "@/features/local-computer/computer-hint";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import {
  ComputerPicker,
  type ComputerPickerOption,
} from "@/features/local-models/computer-picker";
import {
  MetaItem,
  SpecTile,
} from "@/features/local-models/local-model-details";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  describeVoiceMediaError,
  discoverVoiceMicrophones,
  listVoiceMicrophones,
  type VoiceMicrophoneDevice,
} from "@/features/rooms/voice-control/microphone-devices";
import { useVoiceMediaPolicy } from "@/features/rooms/voice-control/use-voice-media-policy";
import { useOptionalVoiceControl } from "@/features/rooms/voice-control/voice-control-context";
import {
  deviceStorageKey,
  readAsrEnabled,
  readDeviceBinding,
  readLiveModeEnabled,
  removeStorage,
  subscribeAsrEnabled,
  subscribeLiveModeEnabled,
  writeAsrEnabled,
  writeLiveModeEnabled,
  writeStorage,
} from "@/features/rooms/voice-control/voice-control-storage";
import { voiceKeyMessages } from "@/features/rooms/voice-control/voice-key.messages";
import { accountSettingsMessages } from "@/features/settings/account-settings.messages";
import { SettingsPageHeading } from "@/features/settings/settings-page-heading";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubUpdateVoiceSettingsRequest,
  TeamHubVoiceProviderKeyStatus,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useMicrophoneTest } from "./use-microphone-test";
import { VoiceLocalModelsSection } from "./voice-local-models-section";
import {
  VoiceModelOption,
  voiceModelPopupClassName,
  voiceModelSelectClassName,
} from "./voice-model-option";
import { VoiceTtsSection } from "./voice-tts-section";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  activateLocalSpeechModel,
  configureLocalComputerSpeech,
  DEFAULT_VOICE_SETTINGS,
  localSpeechQueryKey,
  localSpeechQueryOptions,
  localTtsQueryKey,
  refreshLocalComputerSpeech,
  refreshVoiceMediaPolicy,
  resolveSpeechComputer,
  updateVoiceSettings,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "./voice-settings-queries";
import { configureLocalComputerTts } from "./voice-tts-queries";
import {
  fallbackReasonCopy,
  resolveSelectedSpeechModel,
  speechActionErrorCopy,
  speechLanguageOptions,
  speechModelDisplayName,
} from "./voice-speech-copy";

const CLOUD_SPEECH_SELECT_VALUE = "__cloud__";
const SYSTEM_DEFAULT_DEVICE_VALUE = "__system_default__";
const SONIOX_CONSOLE_URL = "https://console.soniox.com/";
const XAI_CONSOLE_URL = "https://console.x.ai/";
const STORAGE_VARIABLE = "TEAMHUB_SECRET_ENCRYPTION_KEY";

function describeProviderSaveError(
  error: Error,
  provider: "Soniox" | "xAI",
  envVariable: "SONIOX_API_KEY" | "XAI_API_KEY",
  t: Translate,
): string {
  switch (error instanceof TeamHubError ? error.code : undefined) {
    case "INVALID_REQUEST":
      return t(voiceKeyMessages.invalidKey);
    case "VOICE_KEY_REJECTED":
      return t(voiceKeyMessages.keyRejected, { provider });
    case "VOICE_KEY_NO_BALANCE":
      return t(voiceKeyMessages.noBalance, { provider });
    case "VOICE_KEY_NO_REALTIME_PERMISSION":
      return t(voiceKeyMessages.noRealtimePermission, { provider });
    case "VOICE_KEY_FROM_ENVIRONMENT":
      return t(voiceKeyMessages.keyFromEnvironment, {
        provider,
        variable: envVariable,
      });
    case "VOICE_KEY_STORAGE_UNAVAILABLE":
      return t(voiceKeyMessages.storageUnavailable, {
        storageVariable: STORAGE_VARIABLE,
      });
    case "VOICE_PROVIDER_UNAVAILABLE":
      return t(voiceKeyMessages.providerUnreachable, { provider });
    case "VOICE_MEDIA_OFF":
      return t(voiceKeyMessages.voiceOff);
    default:
      return t(voiceKeyMessages.saveFailed);
  }
}

function describeSonioxSaveError(error: Error, t: Translate): string {
  return describeProviderSaveError(error, "Soniox", "SONIOX_API_KEY", t);
}

function describeXaiSaveError(error: Error, t: Translate): string {
  return describeProviderSaveError(error, "xAI", "XAI_API_KEY", t);
}

/**
 * Top-level Settings → Voice page (`/t/:tenantId/settings/voice`).
 * Combines local/cloud speech model management, GPU acceleration toggle,
 * and browser-local microphone selection with live level testing. Where the
 * deployment does not offer local speech (`local_speech_enabled`), only the
 * cloud parts show.
 */
export function VoiceSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams] = useSearchParams();
  const requestedCloud = searchParams.get("tab") === "cloud";
  // Switch to Local Speech Model links here with tab=local.
  const requestedLocal = searchParams.get("tab") === "local";
  const desktop = useDesktopComputer();

  const policy = useVoiceMediaPolicy(tenantId, true);
  const localSpeech = policy?.local_speech_enabled === true;
  const livePreference = useSyncExternalStore(
    subscribeLiveModeEnabled,
    () => readLiveModeEnabled(tenantId),
    () => true,
  );
  const asrPreference = useSyncExternalStore(
    subscribeAsrEnabled,
    () => readAsrEnabled(tenantId),
    () => true,
  );
  const hasLiveKey = Boolean(
    policy?.live_supported === true ||
    (policy?.xai_key && policy.xai_key.source !== "none"),
  );
  const liveActive = hasLiveKey && livePreference;
  const settingsQuery = useQuery(voiceSettingsQueryOptions(client, tenantId));
  const settings: TeamHubVoiceSettings =
    settingsQuery.data ?? DEFAULT_VOICE_SETTINGS;

  const computersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: localSpeech,
  });
  const computers = useMemo(
    () => computersQuery.data?.items ?? [],
    [computersQuery.data?.items],
  );

  const [selectedComputerOverride, setSelectedComputerOverride] = useState<
    string | null
  >(null);

  const resolvedComputer = useMemo(
    () =>
      resolveSpeechComputer({
        computers,
        configuredComputerId: settings.local_computer_id,
        desktopComputerId: desktop?.status?.computerId,
        selectedComputerId: selectedComputerOverride,
      }),
    [
      computers,
      desktop?.status?.computerId,
      selectedComputerOverride,
      settings.local_computer_id,
    ],
  );

  const computerId = resolvedComputer?.computer_id;
  const speechQuery = useQuery({
    ...localSpeechQueryOptions(client, tenantId, computerId ?? ""),
    enabled: localSpeech && Boolean(computerId),
  });

  const [saveError, setSaveError] = useState<string | null>(null);

  const settingsMutation = useMutation({
    mutationFn: async ({
      forwardConfigure,
      forwardTtsConfigure,
      patch,
    }: {
      forwardConfigure?: boolean;
      forwardTtsConfigure?: boolean;
      patch: TeamHubUpdateVoiceSettingsRequest;
    }) => {
      const updated = await updateVoiceSettings(client, tenantId, patch);
      const shouldForward = Boolean(
        forwardConfigure &&
        localSpeech &&
        computerId &&
        resolvedComputer?.status === "online" &&
        speechQuery.data?.available &&
        speechQuery.data.viewer_is_owner,
      );
      if (shouldForward && computerId) {
        await configureLocalComputerSpeech(
          client,
          tenantId,
          computerId,
          updated,
        );
      }
      const shouldForwardTts = Boolean(
        forwardTtsConfigure &&
        localSpeech &&
        computerId &&
        resolvedComputer?.status === "online",
      );
      if (shouldForwardTts && computerId) {
        await configureLocalComputerTts(client, tenantId, computerId, updated);
      }
      return {
        forwarded: shouldForward,
        forwardedTts: shouldForwardTts,
        updated,
      };
    },
    onError: () => setSaveError(t(m.errorSettingsSave)),
    onMutate: () => setSaveError(null),
    onSuccess: ({ forwarded, forwardedTts, updated }) => {
      queryClient.setQueryData(voiceSettingsQueryKey(tenantId), updated);
      if (forwarded && computerId) {
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, computerId),
        });
      }
      if (forwardedTts && computerId) {
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, computerId),
        });
      }
      void refreshVoiceMediaPolicy(client, tenantId);
    },
  });

  const refreshSpeechMutation = useMutation({
    mutationFn: async () => {
      if (!computerId) throw new Error("No computer selected");
      return refreshLocalComputerSpeech(client, tenantId, computerId);
    },
    onError: (error) => {
      const code = error instanceof TeamHubError ? error.code : undefined;
      setSaveError(speechActionErrorCopy(code, t));
    },
    onMutate: () => setSaveError(null),
    onSettled: () => {
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, computerId),
        });
      }
    },
  });

  function handleSelectComputer(nextComputerId: string) {
    setSelectedComputerOverride(nextComputerId);
    settingsMutation.mutate({
      patch: { local_computer_id: nextComputerId },
    });
  }

  const canRefreshLocalSpeech = Boolean(
    localSpeech &&
    computerId &&
    resolvedComputer?.status === "online" &&
    speechQuery.data?.available &&
    speechQuery.data.viewer_is_owner,
  );

  const computerPickerOptions: ComputerPickerOption[] = useMemo(
    () =>
      computers.map((item) => ({
        computerId: item.computer_id,
        displayName: item.display_name,
        online: item.status === "online",
      })),
    [computers],
  );

  const [manageSttOpen, setManageSttOpen] = useState(
    requestedCloud || requestedLocal,
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const activateSpeechMutation = useMutation({
    mutationFn: async (modelId: string) => {
      if (!computerId) throw new Error("No computer selected");
      return activateLocalSpeechModel(
        client,
        tenantId,
        computerId,
        modelId,
        queryClient,
      );
    },
    onError: (error) => {
      const code = error instanceof TeamHubError ? error.code : undefined;
      setSaveError(
        code ? speechActionErrorCopy(code, t) : t(m.errorSettingsSave),
      );
    },
    onMutate: () => setSaveError(null),
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: voiceSettingsQueryKey(tenantId),
      });
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, computerId),
        });
      }
    },
  });

  const sonioxConfigured = Boolean(
    policy?.soniox_key && policy.soniox_key.source !== "none",
  );
  const speechModels = useMemo(
    () => (speechQuery.data?.available ? speechQuery.data.models : []),
    [speechQuery.data],
  );
  const installedSpeechModels = useMemo(
    () =>
      speechModels.filter(
        (model) =>
          model.state === "idle" ||
          model.state === "loading" ||
          model.state === "loaded",
      ),
    [speechModels],
  );
  const hasLocalAsrDownloaded = installedSpeechModels.length > 0;
  const hasAsrReady = Boolean(
    sonioxConfigured ||
    hasLocalAsrDownloaded ||
    policy?.local_speech_ready === true ||
    policy?.voice_media_supported === true,
  );
  const asrActive = hasAsrReady && asrPreference;
  const cloudActive =
    sonioxConfigured &&
    (!localSpeech ||
      policy?.active_speech_provider === "cloud" ||
      settings.speech_provider === "cloud");

  const activeLocalSpeechModel = localSpeech
    ? resolveSelectedSpeechModel(
        installedSpeechModels,
        settings.local_model_id,
        speechQuery.data?.config?.model_id,
      )
    : undefined;

  const activeSttSelectValue = cloudActive
    ? CLOUD_SPEECH_SELECT_VALUE
    : activeLocalSpeechModel
      ? activeLocalSpeechModel.id
      : sonioxConfigured && settings.speech_provider !== "local"
        ? CLOUD_SPEECH_SELECT_VALUE
        : "";

  const sttReadyCount =
    (localSpeech ? installedSpeechModels.length : 0) +
    (sonioxConfigured ? 1 : 0);

  const sttRuntime = speechQuery.data?.available
    ? speechQuery.data.runtime
    : undefined;
  const sttRuntimeFailed = Boolean(
    localSpeech &&
    !cloudActive &&
    speechQuery.data?.available &&
    sttRuntime?.state === "error",
  );
  const sttFallbackNotice =
    localSpeech &&
    !cloudActive &&
    speechQuery.data?.available &&
    sttRuntime?.fallback_reason &&
    sttRuntime.fallback_reason !== "cpu_optimal_for_int8" &&
    (settings.use_gpu || sttRuntime.requested_device === "gpu")
      ? fallbackReasonCopy(sttRuntime.fallback_reason, t)
      : undefined;

  const languageList = useMemo(() => speechLanguageOptions(t), [t]);

  const noSupportedGpu =
    speechQuery.data?.runtime?.fallback_reason === "no_supported_gpu";

  const [cloudKeySaved, setCloudKeySaved] = useState(false);
  const [cloudExpandedOverride, setCloudExpandedOverride] = useState<
    boolean | undefined
  >(undefined);
  const cloudExpanded =
    cloudExpandedOverride ??
    (requestedCloud ||
      (policy !== undefined && !localSpeech && !sonioxConfigured));

  const cloudFirst = sonioxConfigured && !requestedLocal;
  const cloudRow = (
    <CloudSpeechRow
      cloudActive={cloudActive}
      expanded={cloudExpanded}
      onClearSavedNotice={() => setCloudKeySaved(false)}
      onExpandedChange={setCloudExpandedOverride}
      onKeySaved={() => {
        setCloudKeySaved(true);
        setCloudExpandedOverride(true);
      }}
      onUseCloud={() =>
        settingsMutation.mutate({ patch: { speech_provider: "cloud" } })
      }
      savedNotice={cloudKeySaved}
      savingProvider={settingsMutation.isPending}
      sonioxKey={policy?.soniox_key}
      tenantId={tenantId}
    />
  );

  function handleSelectSttOption(nextValue: string) {
    if (nextValue === CLOUD_SPEECH_SELECT_VALUE) {
      if (!sonioxConfigured) {
        setCloudExpandedOverride(true);
        setManageSttOpen(true);
        return;
      }
      settingsMutation.mutate({ patch: { speech_provider: "cloud" } });
      return;
    }
    activateSpeechMutation.mutate(nextValue);
  }

  const hardwareSummaryParts = [
    resolvedComputer?.display_name,
    settings.use_gpu && !noSupportedGpu ? t(m.badgeGpu) : t(m.badgeCpu),
  ].filter(Boolean);

  return (
    // Keeps its content's height so the Settings viewport scrolls it instead
    // of squeezing the cards inside.
    <main className="mx-auto flex w-full max-w-(--app-settings-width) shrink-0 flex-col gap-7 pb-8">
      <SettingsPageHeading title={t(m.title)} />

      {saveError ? (
        <FormFeedback tone="danger">{saveError}</FormFeedback>
      ) : null}

      {/* Section 1: Voice Mode engine (2-way selector: Live voice vs Standard) */}
      <VoiceModeSection
        hasLiveKey={hasLiveKey}
        liveActive={liveActive}
        onToggle={(next) => writeLiveModeEnabled(tenantId, next)}
        tenantId={tenantId}
        xaiKey={policy?.xai_key}
      />

      {/* Section 2: Speech-to-text (symmetric 3-row card: Model, Language, Input) */}
      <section
        aria-labelledby="voice-speech-model-heading"
        className="space-y-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2
            className="text-xs font-semibold uppercase tracking-wide text-muted-foreground"
            id="voice-speech-model-heading"
          >
            {t(m.speechModelHeading)}
          </h2>
          <div className="flex items-center gap-2.5">
            <ModelScopeBadge
              active={asrActive && !liveActive}
              label={
                !asrActive
                  ? t(m.scopeOff)
                  : liveActive
                    ? t(m.scopeMeetingsOnly)
                    : t(m.scopeVoiceModeActive)
              }
            />
            <input
              aria-label={t(m.speechModelHeading)}
              checked={asrActive}
              className="agent-connector-switch shrink-0"
              disabled={!hasAsrReady}
              onChange={(event) =>
                writeAsrEnabled(tenantId, event.target.checked)
              }
              role="switch"
              type="checkbox"
            />
          </div>
        </div>

        <div className="divide-y divide-border/50 rounded-2xl bg-card shadow-sm">
          <div
            className={cn(
              "divide-y divide-border/50 transition-opacity",
              !asrActive && "opacity-55",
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
                      disabled={
                        settingsMutation.isPending ||
                        activateSpeechMutation.isPending
                      }
                      onValueChange={handleSelectSttOption}
                      placeholder={t(m.modelNotConfigured)}
                      popupClassName={voiceModelPopupClassName}
                      value={activeSttSelectValue}
                    >
                      {localSpeech
                        ? installedSpeechModels.map((model) => (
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
                                name={speechModelDisplayName(
                                  model.name,
                                  model.id,
                                )}
                                selected={model.id === activeSttSelectValue}
                              />
                            </SelectItem>
                          ))
                        : null}
                      <SelectItem
                        separated={
                          localSpeech && installedSpeechModels.length > 0
                        }
                        triggerLabel="Soniox"
                        value={CLOUD_SPEECH_SELECT_VALUE}
                      >
                        <VoiceModelOption
                          detail={t(m.modelSourceCloud)}
                          name="Soniox"
                          selected={
                            activeSttSelectValue === CLOUD_SPEECH_SELECT_VALUE
                          }
                          setup={!sonioxConfigured}
                        />
                      </SelectItem>
                    </Select>
                  </div>
                  <Button
                    onClick={() => setManageSttOpen(true)}
                    size="compact"
                    tone={sttReadyCount === 0 ? "primary" : "secondary"}
                  >
                    {t(m.actionManageModels)}
                  </Button>
                </div>
              </div>

              {sttRuntimeFailed ? (
                <FormFeedback tone="danger">
                  {sttRuntime?.fallback_detail ||
                    t(m.runtimeFailedTitleUnnamed)}
                </FormFeedback>
              ) : sttFallbackNotice ? (
                <p className="text-xs text-muted-foreground" role="status">
                  {sttFallbackNotice}
                </p>
              ) : null}
            </div>

            {/* Row 2: Spoken language */}
            <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="min-w-0 flex-1 text-sm font-medium text-foreground">
                {t(m.languageLabel)}
              </p>
              <div className="shrink-0 sm:w-52">
                <Select
                  aria-label={t(m.languageLabel)}
                  className="w-full"
                  disabled={settingsMutation.isPending}
                  onValueChange={(nextLanguage) =>
                    settingsMutation.mutate({
                      forwardConfigure: true,
                      patch: { language: nextLanguage },
                    })
                  }
                  value={settings.language}
                >
                  {languageList.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </Select>
              </div>
            </div>
          </div>

          {/* Row 3: Browser microphone input (stays bright while Live voice is active) */}
          <div
            className={cn(
              "transition-opacity",
              !asrActive && !liveActive && "opacity-55",
            )}
          >
            <MicrophoneInputRow tenantId={tenantId} />
          </div>
        </div>
      </section>

      {/* Section 3: Text-to-speech (symmetric 3-row card: Model, Voice, Speed) */}
      <VoiceTtsSection
        computerId={computerId}
        computerName={resolvedComputer?.display_name}
        computerOffline={resolvedComputer?.status === "offline"}
        embedded
        liveActive={liveActive}
        localSpeech={localSpeech}
        onUpdateSettings={(patch, options) =>
          settingsMutation.mutate({
            forwardTtsConfigure: options?.forwardTtsConfigure,
            patch,
          })
        }
        savingSettings={settingsMutation.isPending}
        settings={settings}
        tenantId={tenantId}
      />

      {/* Section 4: Collapsible Advanced & hardware (local speech deployments only) */}
      {localSpeech ? (
        <section
          aria-label={t(m.advancedHardwareHeading)}
          className="shrink-0 overflow-hidden rounded-2xl bg-card shadow-sm"
        >
          <button
            aria-expanded={advancedOpen}
            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => setAdvancedOpen((current) => !current)}
            type="button"
          >
            <span className="flex min-w-0 flex-wrap items-center gap-2 text-xs font-medium text-muted-foreground">
              <span className="text-foreground">
                {t(m.advancedHardwareHeading)}
              </span>
              {hardwareSummaryParts.length > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{hardwareSummaryParts.join(" · ")}</span>
                </>
              ) : null}
            </span>
            <Icon
              className={cn(
                "shrink-0 text-muted-foreground transition-transform duration-150",
                advancedOpen ? "rotate-0" : "-rotate-90",
              )}
              icon={ArrowDown01Icon}
              size={14}
            />
          </button>

          <AutoHeight open={advancedOpen}>
            <div className="divide-y divide-border/50 border-t border-border/50">
              {computers.length > 0 && resolvedComputer ? (
                <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-foreground">
                      {t(m.computerLabel)}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {t(m.computerDescription)}
                    </p>
                  </div>
                  <div className="shrink-0">
                    {computers.length > 1 && computerId ? (
                      <ComputerPicker
                        onSelect={handleSelectComputer}
                        options={computerPickerOptions}
                        value={computerId}
                      />
                    ) : (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/30 px-2.5 py-1 text-xs font-medium text-foreground">
                        <span
                          aria-hidden="true"
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            resolvedComputer.status === "online"
                              ? "bg-app-success"
                              : "bg-muted-foreground/60",
                          )}
                        />
                        <span>{resolvedComputer.display_name}</span>
                        {resolvedComputer.status === "offline" ? (
                          <span className="text-muted-foreground">
                            · {t(m.computerOfflineBadge)}
                          </span>
                        ) : null}
                      </span>
                    )}
                  </div>
                </div>
              ) : null}

              <div className="px-4 py-3.5">
                <label className="flex cursor-pointer items-center justify-between gap-4">
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-foreground">
                      {t(m.useGpuLabel)}
                    </span>
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      {t(m.useGpuDescription)}
                    </span>
                  </span>
                  <input
                    aria-label={t(m.useGpuLabel)}
                    checked={settings.use_gpu}
                    className="agent-connector-switch shrink-0"
                    disabled={settingsMutation.isPending}
                    onChange={(event) =>
                      settingsMutation.mutate({
                        forwardConfigure: true,
                        forwardTtsConfigure: true,
                        patch: { use_gpu: event.target.checked },
                      })
                    }
                    role="switch"
                    type="checkbox"
                  />
                </label>
                {noSupportedGpu ? (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t(m.useGpuNoGpuCaption)}
                  </p>
                ) : null}
              </div>
            </div>
          </AutoHeight>
        </section>
      ) : null}

      {/* Manage Speech-to-text models modal */}
      {manageSttOpen ? (
        <ModalDialog
          closeOnBackdrop
          description={t(
            localSpeech
              ? m.manageModelsDescription
              : m.manageCloudOnlyDescription,
          )}
          footer={
            <div className="flex w-full items-center justify-between gap-3">
              {localSpeech ? (
                <Link
                  className="text-xs font-medium text-app-link underline-offset-2 hover:underline"
                  onClick={() => setManageSttOpen(false)}
                  to={`/t/${tenantId}/settings/models`}
                >
                  {t(m.openModelsSettings)}
                </Link>
              ) : (
                <span />
              )}
              <Button
                onClick={() => setManageSttOpen(false)}
                size="compact"
                tone="primary"
              >
                {t(commonMessages.done)}
              </Button>
            </div>
          }
          headerActions={
            canRefreshLocalSpeech ? (
              <Button
                aria-label={t(m.actionRefresh)}
                loading={refreshSpeechMutation.isPending}
                onClick={() => refreshSpeechMutation.mutate()}
                size="compact"
                title={t(m.actionRefresh)}
                tone="ghost"
              >
                {refreshSpeechMutation.isPending ? null : (
                  <Icon icon={RefreshIcon} size={14} />
                )}
              </Button>
            ) : undefined
          }
          onClose={() => setManageSttOpen(false)}
          size="lg"
          title={t(m.manageSttTitle)}
        >
          <div className="px-5 py-4">
            {localSpeech ? (
              <VoiceLocalModelsSection
                computerId={computerId}
                computerName={resolvedComputer?.display_name}
                computerOffline={resolvedComputer?.status === "offline"}
                hideRefreshButton
                leadingRow={cloudFirst ? cloudRow : undefined}
                tenantId={tenantId}
                trailingRow={cloudFirst ? undefined : cloudRow}
              />
            ) : (
              <div className="divide-y divide-border/50 overflow-hidden rounded-2xl bg-card shadow-sm">
                {cloudRow}
              </div>
            )}
          </div>
        </ModalDialog>
      ) : null}
    </main>
  );
}

function ModelScopeBadge({
  active,
  label,
}: {
  active: boolean;
  label: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium",
        active
          ? "border-border/70 bg-card text-app-success"
          : "border-border/60 text-muted-foreground",
      )}
    >
      {active ? (
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-app-success"
        />
      ) : null}
      <span>{label}</span>
    </span>
  );
}

function VoiceModeSection({
  hasLiveKey,
  liveActive,
  onToggle,
  tenantId,
  xaiKey,
}: {
  hasLiveKey: boolean;
  liveActive: boolean;
  onToggle: (next: boolean) => void;
  tenantId: string;
  xaiKey: TeamHubVoiceProviderKeyStatus | undefined;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [editingKey, setEditingKey] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const canEditKey =
    xaiKey?.source !== "environment" && xaiKey?.can_save !== false;

  const keyForm = useProviderKeyForm({
    describeError: (error) => describeXaiSaveError(error, t),
    helper: t(voiceKeyMessages.xaiPurpose),
    label: t(voiceKeyMessages.apiKey, { provider: "xAI" }),
    labelAction: <ProviderKeyLink href={XAI_CONSOLE_URL} />,
    onCancel: () => setEditingKey(false),
    pendingLabel: t(voiceKeyMessages.turningOn),
    save: async (apiKey) => {
      await teamHubData(
        client.api.PUT("/v0/voice-provider-keys/{provider}", {
          body: { api_key: apiKey },
          params: { path: { provider: "xai" } },
        }),
      );
      await refreshVoiceMediaPolicy(client, tenantId);
      writeLiveModeEnabled(tenantId, true);
      setEditingKey(false);
      setSavedNotice(true);
    },
  });

  return (
    <section
      aria-labelledby="voice-mode-heading"
      className="space-y-2.5"
      data-voice-live-card
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          className="text-xs font-semibold uppercase tracking-wide text-muted-foreground"
          id="voice-mode-heading"
        >
          {t(m.voiceModeHeading)}
        </h2>
        <div className="flex items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                hasLiveKey ? "bg-app-success" : "bg-muted-foreground/50",
              )}
            />
            <span>
              {t(hasLiveKey ? m.liveModeKeyReady : m.liveModeKeyMissing)}
            </span>
          </span>
          {canEditKey && !editingKey ? (
            <Button
              onClick={() => {
                setSavedNotice(false);
                setEditingKey(true);
              }}
              size="compact"
              tone={hasLiveKey ? "ghost" : "subtle"}
            >
              {t(hasLiveKey ? m.liveModeKeyReplace : m.liveModeKeyAdd)}
            </Button>
          ) : null}
        </div>
      </div>

      <div
        aria-labelledby="voice-mode-heading"
        className="grid gap-3 sm:grid-cols-2"
        role="radiogroup"
      >
        <button
          aria-checked={liveActive}
          className={cn(
            "flex flex-col rounded-2xl border px-4 py-3 text-left shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
            liveActive
              ? "border-primary/70 bg-primary/[0.04]"
              : "border-border/60 bg-card hover:bg-muted/30",
          )}
          disabled={!hasLiveKey}
          onClick={() => onToggle(true)}
          role="radio"
          type="button"
        >
          <span className="flex w-full items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">
              {t(m.voiceModeLiveTitle)}
            </span>
            <span
              aria-hidden="true"
              className={cn(
                "flex size-4 shrink-0 items-center justify-center rounded-full border-2",
                liveActive ? "border-primary" : "border-border",
              )}
            >
              {liveActive ? (
                <span className="size-2 rounded-full bg-primary" />
              ) : null}
            </span>
          </span>
          <span className="mt-1 text-xs text-muted-foreground">
            {t(m.voiceModeLiveDescription)}
          </span>
        </button>

        <button
          aria-checked={!liveActive}
          className={cn(
            "flex flex-col rounded-2xl border px-4 py-3 text-left shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            !liveActive
              ? "border-primary/70 bg-primary/[0.04]"
              : "border-border/60 bg-card hover:bg-muted/30",
          )}
          onClick={() => onToggle(false)}
          role="radio"
          type="button"
        >
          <span className="flex w-full items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">
              {t(m.voiceModeStandardTitle)}
            </span>
            <span
              aria-hidden="true"
              className={cn(
                "flex size-4 shrink-0 items-center justify-center rounded-full border-2",
                !liveActive ? "border-primary" : "border-border",
              )}
            >
              {!liveActive ? (
                <span className="size-2 rounded-full bg-primary" />
              ) : null}
            </span>
          </span>
          <span className="mt-1 text-xs text-muted-foreground">
            {t(m.voiceModeStandardDescription)}
          </span>
        </button>
      </div>

      {savedNotice && !editingKey ? (
        <p className="flex items-center gap-1.5 text-xs text-app-success">
          <Icon icon={Tick02Icon} size={13} />
          <span>{t(m.liveModeKeySaved)}</span>
        </p>
      ) : null}

      <AutoHeight open={editingKey}>
        <div className="space-y-3 rounded-2xl bg-card px-4 py-3.5 shadow-sm">
          {keyForm.fields}
          <div className="flex justify-end gap-2">{keyForm.actions}</div>
        </div>
      </AutoHeight>
    </section>
  );
}

function CloudSpeechRow({
  cloudActive,
  expanded,
  onClearSavedNotice,
  onExpandedChange,
  onKeySaved,
  onUseCloud,
  savedNotice,
  savingProvider,
  sonioxKey,
  tenantId,
}: {
  cloudActive: boolean;
  expanded: boolean;
  onClearSavedNotice: () => void;
  onExpandedChange: (next: boolean) => void;
  onKeySaved: () => void;
  onUseCloud: () => void;
  savedNotice: boolean;
  savingProvider: boolean;
  sonioxKey: TeamHubVoiceProviderKeyStatus | undefined;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const configured = Boolean(sonioxKey && sonioxKey.source !== "none");
  const [editingKey, setEditingKey] = useState(false);

  const showKeyForm =
    sonioxKey?.source !== "environment" &&
    sonioxKey?.can_save !== false &&
    (!configured || editingKey);

  const keyForm = useProviderKeyForm({
    describeError: (error) => describeSonioxSaveError(error, t),
    helper: t(voiceKeyMessages.sonioxPurpose),
    label: t(voiceKeyMessages.apiKey, { provider: "Soniox" }),
    labelAction: <ProviderKeyLink href={SONIOX_CONSOLE_URL} />,
    onCancel: configured ? () => setEditingKey(false) : undefined,
    pendingLabel: t(voiceKeyMessages.turningOn),
    save: async (apiKey) => {
      await teamHubData(
        client.api.PUT("/v0/voice-provider-keys/{provider}", {
          body: { api_key: apiKey },
          params: { path: { provider: "soniox" } },
        }),
      );
      await refreshVoiceMediaPolicy(client, tenantId);
      setEditingKey(false);
      onKeySaved();
    },
  });

  const sourceLabel =
    sonioxKey?.source === "environment"
      ? t(accountSettingsMessages.keySetByServer)
      : sonioxKey?.source === "stored"
        ? t(accountSettingsMessages.keyActive)
        : t(accountSettingsMessages.keyNotSet);

  const detailsOpen = expanded || editingKey;
  const hasKeySection =
    savedNotice ||
    sonioxKey?.source === "environment" ||
    sonioxKey?.can_save === false ||
    showKeyForm;

  function toggleDetails() {
    if (editingKey) {
      setEditingKey(false);
      onExpandedChange(false);
    } else {
      onExpandedChange(!expanded);
    }
  }

  return (
    <article
      className={cn(
        "@container overflow-hidden transition-colors duration-150 motion-reduce:transition-none has-[button:focus-visible]:bg-muted/35",
        detailsOpen ? "bg-muted/[0.14]" : "bg-card hover:bg-muted/30",
      )}
      data-speech-model="soniox-cloud"
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3">
        <button
          aria-expanded={detailsOpen}
          className="flex min-w-0 items-center gap-3 rounded-md text-left focus-visible:outline-none"
          onClick={toggleDetails}
          type="button"
        >
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/35 text-foreground/75 ring-1 ring-inset ring-border/45"
          >
            <Icon icon={CloudIcon} size={15} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">
                {t(m.cloudHeading)}
              </span>
              <Hint
                align="start"
                floating
                placement="top"
                text={t(m.cloudDescription)}
              >
                <span
                  aria-hidden
                  className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground/50 transition-colors hover:text-muted-foreground"
                >
                  <Icon icon={InformationCircleIcon} size={13} />
                </span>
              </Hint>
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 text-xs leading-snug text-muted-foreground">
              {cloudActive ? (
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full bg-app-success"
                />
              ) : configured ? (
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full bg-muted-foreground/60"
                />
              ) : null}
              {cloudActive ? (
                <>
                  <span className="font-medium text-app-success">
                    {t(m.cloudUsingBadge)}
                  </span>
                  <span>{"·"}</span>
                </>
              ) : null}
              <span>{sourceLabel}</span>
            </span>
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {configured && !cloudActive ? (
            <Button
              loading={savingProvider}
              onClick={onUseCloud}
              size="compact"
              tone="primary"
            >
              {t(m.cloudUseButton)}
            </Button>
          ) : null}
          {configured && sonioxKey?.can_save && !editingKey ? (
            <Button
              onClick={() => {
                onClearSavedNotice();
                setEditingKey(true);
                onExpandedChange(true);
              }}
              size="compact"
              tone="ghost"
            >
              {t(m.cloudKeyReplace)}
            </Button>
          ) : null}
          {!configured && sonioxKey?.can_save !== false && !detailsOpen ? (
            <Button
              onClick={() => onExpandedChange(true)}
              size="compact"
              tone="subtle"
            >
              {t(m.cloudKeyAdd)}
            </Button>
          ) : null}
          <button
            aria-expanded={detailsOpen}
            aria-label={t(m.cloudHeading)}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={toggleDetails}
            type="button"
          >
            <Icon
              className={cn(
                "transition-transform duration-150",
                detailsOpen ? "rotate-0" : "-rotate-90",
              )}
              icon={ArrowDown01Icon}
              size={14}
            />
          </button>
        </div>
      </div>

      <AutoHeight open={detailsOpen}>
        <div className="border-t border-border/40 bg-muted/20 px-5 py-4">
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-x-6 gap-y-4 @lg:grid-cols-4">
              <SpecTile
                label={t(m.factDeployment)}
                subline={t(m.factDeploymentStreaming)}
                value={t(m.factDeploymentCloud)}
              />
              <SpecTile
                label={t(m.factSpeakers)}
                subline={t(m.factSpeakersSeparation)}
                value={t(m.factSpeakersDiarization)}
              />
              <SpecTile
                label={t(m.factOnDisk)}
                subline={t(m.factNoLocalStorage)}
                value="0 MB"
              />
              <SpecTile
                label={t(m.factLanguages)}
                subline={t(m.factLanguagesMultilingual)}
                value={t(m.factLanguagesCloud)}
              />
            </div>

            <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-t border-border/40 pt-3.5 @lg:grid-cols-4">
              <MetaItem label={t(m.factProvider)} value="Soniox" />
              <MetaItem label={t(m.factEngine)} value="Soniox STT" />
              <MetaItem
                label={t(m.factApiKey)}
                subline={
                  sonioxKey?.source === "environment" ? sourceLabel : undefined
                }
                value={
                  sonioxKey?.source === "environment" ? (
                    <code className="font-mono">SONIOX_API_KEY</code>
                  ) : (
                    sourceLabel
                  )
                }
              />
              <MetaItem
                label={t(m.factPrivacy)}
                value={t(m.factPrivacyCloudAudio)}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-border/40 pt-3 text-xs">
              <a
                className="inline-flex max-w-full items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                href={SONIOX_CONSOLE_URL}
                rel="noopener noreferrer"
                target="_blank"
              >
                <span className="truncate">console.soniox.com</span>
                <Icon className="shrink-0" icon={LinkSquare02Icon} size={12} />
              </a>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 text-[11px] font-medium text-muted-foreground">
                  {t(m.capabilityCloud)}
                </span>
                <span className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 text-[11px] font-medium text-muted-foreground">
                  {t(m.capabilityDiarization)}
                </span>
              </div>
            </div>

            {hasKeySection ? (
              <div className="space-y-3 border-t border-border/40 pt-3 text-xs text-muted-foreground">
                {savedNotice ? (
                  <p
                    className="flex items-center gap-2 text-xs text-app-success"
                    role="status"
                  >
                    <Icon icon={Tick02Icon} size={14} />
                    {t(m.cloudKeySaved)}
                  </p>
                ) : null}

                {sonioxKey?.source === "environment" ? (
                  <p>
                    <RichMessage
                      message={voiceKeyMessages.keyFromEnvironmentNotice}
                      tags={{
                        code: (text) => (
                          <code className="font-mono">{text}</code>
                        ),
                      }}
                      values={{
                        provider: "Soniox",
                        variable: "SONIOX_API_KEY",
                      }}
                    />
                  </p>
                ) : sonioxKey?.can_save === false ? (
                  <p>
                    <RichMessage
                      message={voiceKeyMessages.cannotSaveHere}
                      tags={{
                        code: (text) => (
                          <code className="font-mono">{text}</code>
                        ),
                      }}
                      values={{
                        provider: "Soniox",
                        storageVariable: STORAGE_VARIABLE,
                        variable: "SONIOX_API_KEY",
                      }}
                    />
                  </p>
                ) : showKeyForm ? (
                  <div className="space-y-4 pt-1 text-sm text-app-body">
                    {!configured ? (
                      <p className="text-xs text-muted-foreground">
                        {t(m.cloudNotConfiguredHint)}
                      </p>
                    ) : null}
                    {keyForm.fields}
                    <div className="flex justify-end gap-2">
                      {keyForm.actions}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </AutoHeight>
    </article>
  );
}

function MicrophoneInputRow({ tenantId }: { tenantId: string }) {
  const t = useT();
  const voiceControl = useOptionalVoiceControl();

  const [localDevices, setLocalDevices] = useState<VoiceMicrophoneDevice[]>([]);
  const [storedDeviceId, setStoredDeviceId] = useState<string>(
    () => readDeviceBinding(tenantId)?.deviceId ?? "",
  );
  const [permissionNeeded, setPermissionNeeded] = useState(false);
  const [grantingAccess, setGrantingAccess] = useState(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);

  const devices = voiceControl?.devices.length
    ? voiceControl.devices
    : localDevices;
  const selectedDeviceId =
    voiceControl?.boundDevice?.deviceId ??
    voiceControl?.selectedDeviceId ??
    storedDeviceId;

  const refreshDeviceList = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setLocalDevices([]);
      return;
    }
    try {
      const raw = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = raw.filter((device) => device.kind === "audioinput");
      const hasLabeled = audioInputs.some(
        (device) =>
          Boolean(device.deviceId) &&
          device.deviceId !== "default" &&
          device.deviceId !== "communications" &&
          device.label.trim() !== "",
      );
      if (!hasLabeled) {
        setPermissionNeeded(true);
        setLocalDevices([]);
        return;
      }
      setPermissionNeeded(false);
      const listed = await listVoiceMicrophones(navigator.mediaDevices);
      setLocalDevices(listed);
    } catch {
      setLocalDevices([]);
    }
  }, []);

  useEffect(() => {
    void refreshDeviceList();
    if (!navigator.mediaDevices?.addEventListener) return;
    const onChange = () => {
      void refreshDeviceList();
    };
    navigator.mediaDevices.addEventListener("devicechange", onChange);
    return () =>
      navigator.mediaDevices.removeEventListener("devicechange", onChange);
  }, [refreshDeviceList]);

  const micTest = useMicrophoneTest(selectedDeviceId || undefined);

  async function handleGrantAccess() {
    setDeviceError(null);
    setGrantingAccess(true);
    try {
      if (voiceControl?.discoverDevices) {
        const discovered = await voiceControl.discoverDevices();
        setLocalDevices(discovered);
      } else {
        const result = await discoverVoiceMicrophones({
          preferredDeviceId: selectedDeviceId || undefined,
        });
        setLocalDevices(result.devices);
      }
      setPermissionNeeded(false);
    } catch (cause) {
      setDeviceError(describeVoiceMediaError(cause));
    } finally {
      setGrantingAccess(false);
    }
  }

  async function handleSelectDevice(nextValue: string) {
    setDeviceError(null);
    if (nextValue === SYSTEM_DEFAULT_DEVICE_VALUE) {
      setStoredDeviceId("");
      removeStorage(deviceStorageKey(tenantId));
      await voiceControl?.clearDeviceBinding?.().catch(() => undefined);
      return;
    }
    const chosen = devices.find((item) => item.deviceId === nextValue);
    if (!chosen) return;
    setStoredDeviceId(chosen.deviceId);
    if (voiceControl?.selectDevice) {
      try {
        await voiceControl.selectDevice(chosen.deviceId, { manual: true });
      } catch (cause) {
        setDeviceError(describeVoiceMediaError(cause));
      }
    } else {
      writeStorage(
        deviceStorageKey(tenantId),
        JSON.stringify({ ...chosen, manual: true }),
      );
    }
  }

  const selectValue =
    selectedDeviceId &&
    devices.some((device) => device.deviceId === selectedDeviceId)
      ? selectedDeviceId
      : SYSTEM_DEFAULT_DEVICE_VALUE;

  const meterPercent = Math.round(
    Math.min(1, Math.max(0, micTest.level)) * 100,
  );

  return (
    <div className="px-4 py-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="min-w-0 flex-1 text-sm font-medium text-foreground">
          {t(m.inputLabel)}
        </p>

        <div className="flex flex-wrap items-center gap-2">
          {permissionNeeded && devices.length === 0 ? (
            <Button
              data-voice-risk="confirm"
              loading={grantingAccess}
              onClick={() => void handleGrantAccess()}
              size="compact"
              tone="secondary"
            >
              {t(m.inputGrantAccess)}
            </Button>
          ) : (
            <div className="min-w-0 flex-1 sm:w-52 sm:flex-none">
              <Select
                aria-label={t(m.inputLabel)}
                className="w-full"
                onValueChange={(value) => void handleSelectDevice(value)}
                value={selectValue}
              >
                <SelectItem value={SYSTEM_DEFAULT_DEVICE_VALUE}>
                  {t(m.inputSystemDefault)}
                </SelectItem>
                {devices.map((device) => (
                  <SelectItem key={device.deviceId} value={device.deviceId}>
                    {device.label}
                  </SelectItem>
                ))}
              </Select>
            </div>
          )}

          <Button
            disabled={micTest.blockedByActiveSession}
            loading={micTest.starting}
            onClick={() => {
              if (micTest.testing) micTest.stopTest();
              else void micTest.startTest();
            }}
            size="compact"
            tone={micTest.testing ? "primary" : "secondary"}
          >
            {micTest.starting ? null : <Icon icon={Mic01Icon} size={14} />}
            {micTest.testing ? t(m.inputStopTest) : t(m.inputTest)}
          </Button>
        </div>
      </div>

      {micTest.blockedByActiveSession ? (
        <p className="mt-2 text-xs text-muted-foreground" role="status">
          {t(m.inputActiveSessionHint)}
        </p>
      ) : null}

      <AutoHeight open={micTest.testing}>
        <div className="pt-3">
          <div className="rounded-lg border border-border/80 bg-muted/35 px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>{t(m.inputTestingHint)}</span>
              <span className="tabular-nums">{meterPercent}%</span>
            </div>
            <div
              aria-label={t(m.inputLevelLabel)}
              aria-valuemax={100}
              aria-valuemin={0}
              aria-valuenow={meterPercent}
              className="mt-2 h-2 w-full overflow-hidden rounded-full bg-muted"
              role="meter"
            >
              <div
                className="h-full rounded-full bg-app-success transition-[width] duration-75"
                style={{ width: `${meterPercent}%` }}
              />
            </div>
          </div>
        </div>
      </AutoHeight>

      {micTest.timedOut ? (
        <p className="mt-2 text-xs text-muted-foreground" role="status">
          {t(m.inputTestTimedOut)}
        </p>
      ) : null}

      {deviceError || micTest.error ? (
        <div className="mt-2.5">
          <FormFeedback tone="danger">
            {deviceError ?? micTest.error}
          </FormFeedback>
        </div>
      ) : null}
    </div>
  );
}
