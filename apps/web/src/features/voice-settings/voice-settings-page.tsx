import {
  ArrowDown01Icon,
  AudioWave01Icon,
  CloudIcon,
  InformationCircleIcon,
  LinkSquare02Icon,
  Mic01Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useParams, useSearchParams } from "react-router";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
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
  readDeviceBinding,
  removeStorage,
  writeStorage,
} from "@/features/rooms/voice-control/voice-control-storage";
import { voiceKeyMessages } from "@/features/rooms/voice-control/voice-key.messages";
import { accountSettingsMessages } from "@/features/settings/account-settings.messages";
import { SettingsPageHeading } from "@/features/settings/settings-page-heading";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalTtsView,
  TeamHubUpdateVoiceSettingsRequest,
  TeamHubVoiceProvider,
  TeamHubVoiceProviderKeyStatus,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useMicrophoneTest } from "./use-microphone-test";
import { VoiceLocalModelsSection } from "./voice-local-models-section";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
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
import {
  speechActionErrorCopy,
  speechLanguageOptions,
} from "./voice-speech-copy";
import { configureLocalComputerTts } from "./voice-tts-queries";
import { VoiceTtsSection } from "./voice-tts-section";

const SYSTEM_DEFAULT_DEVICE_VALUE = "__system_default__";
const SONIOX_CONSOLE_URL = "https://console.soniox.com/";
const XAI_CONSOLE_URL = "https://console.x.ai/";
const STORAGE_VARIABLE = "TEAMHUB_SECRET_ENCRYPTION_KEY";

const VOICE_PROVIDER_META: Record<
  TeamHubVoiceProvider,
  { readonly envVar: string; readonly name: string }
> = {
  soniox: { envVar: "SONIOX_API_KEY", name: "Soniox" },
  xai: { envVar: "XAI_API_KEY", name: "xAI" },
};

function describeVoiceProviderSaveError(
  error: Error,
  provider: TeamHubVoiceProvider,
  t: Translate,
): string {
  const { envVar, name } = VOICE_PROVIDER_META[provider];
  switch (error instanceof TeamHubError ? error.code : undefined) {
    case "INVALID_REQUEST":
      return t(voiceKeyMessages.invalidKey);
    case "VOICE_KEY_REJECTED":
      return t(voiceKeyMessages.keyRejected, { provider: name });
    case "VOICE_KEY_NO_BALANCE":
      return t(voiceKeyMessages.noBalance, { provider: name });
    case "VOICE_KEY_NO_REALTIME_PERMISSION":
      return t(voiceKeyMessages.noRealtimePermission, { provider: name });
    case "VOICE_KEY_FROM_ENVIRONMENT":
      return t(voiceKeyMessages.keyFromEnvironment, {
        provider: name,
        variable: envVar,
      });
    case "VOICE_KEY_STORAGE_UNAVAILABLE":
      return t(voiceKeyMessages.storageUnavailable, {
        storageVariable: STORAGE_VARIABLE,
      });
    case "VOICE_PROVIDER_UNAVAILABLE":
      return t(voiceKeyMessages.providerUnreachable, { provider: name });
    case "VOICE_MEDIA_OFF":
      return t(voiceKeyMessages.voiceOff);
    default:
      return t(voiceKeyMessages.saveFailed);
  }
}

/**
 * Single-authority Settings › Voice page (`/t/:tenantId/settings/voice`),
 * organized into four semantic user-task sections:
 * 1. `#local-hardware` — Shared local computer + GPU switch (local speech only)
 * 2. `#dictation` — Dictation models (local + Soniox), dictation language, mic
 * 3. `#live-voice` — Real-time two-way Live Voice (xAI) key configuration
 * 4. `#read-aloud` — Read Aloud toggles, engine, local model cards, voice & preview
 */
export function VoiceSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const requestedCloud = searchParams.get("tab") === "cloud";
  const requestedLocal = searchParams.get("tab") === "local";
  const anchorId = location.hash ? location.hash.slice(1) : "";
  const desktop = useDesktopComputer();

  const policy = useVoiceMediaPolicy(tenantId, true);
  const localSpeech = policy?.local_speech_enabled === true;

  const localHardwareRef = useRef<HTMLElement>(null);
  const dictationRef = useRef<HTMLElement>(null);
  const localSectionRef = useRef<HTMLDivElement>(null);
  const liveVoiceRef = useRef<HTMLElement>(null);
  const readAloudRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (requestedLocal && localSpeech) {
      const section = localSectionRef.current;
      if (!section) return;
      section.scrollIntoView?.({ block: "start" });
      section.focus({ preventScroll: true });
      return;
    }
    if (requestedCloud && !anchorId) {
      const section = dictationRef.current;
      if (!section) return;
      section.scrollIntoView?.({ block: "start" });
      section.focus({ preventScroll: true });
      return;
    }
    const targetByAnchor: Record<string, HTMLElement | null> = {
      dictation: dictationRef.current,
      "live-voice": liveVoiceRef.current,
      "local-hardware": localSpeech ? localHardwareRef.current : null,
      "read-aloud": readAloudRef.current,
    };
    const target = anchorId ? targetByAnchor[anchorId] : null;
    if (!target) return;
    target.scrollIntoView?.({ block: "start" });
    target.focus({ preventScroll: true });
  }, [anchorId, localSpeech, requestedCloud, requestedLocal]);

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
      const ttsView = computerId
        ? queryClient.getQueryData<TeamHubLocalTtsView>(
            localTtsQueryKey(tenantId, computerId),
          )
        : undefined;
      const effectiveTtsEngine =
        updated.tts_engine ?? DEFAULT_VOICE_SETTINGS.tts_engine ?? "local";
      const shouldForwardTts = Boolean(
        forwardTtsConfigure &&
        localSpeech &&
        computerId &&
        resolvedComputer?.status === "online" &&
        effectiveTtsEngine === "local" &&
        ttsView?.available &&
        ttsView.viewer_is_owner,
      );
      await Promise.all([
        shouldForward && computerId
          ? configureLocalComputerSpeech(client, tenantId, computerId, updated)
          : undefined,
        shouldForwardTts && computerId
          ? configureLocalComputerTts(client, tenantId, computerId, updated)
          : undefined,
      ]);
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

  const sonioxConfigured = Boolean(
    policy?.soniox_key && policy.soniox_key.source !== "none",
  );
  const cloudActive =
    policy?.active_speech_provider === "cloud" && sonioxConfigured;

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

  const showLiveVoiceSection = policy?.voice_available !== false;

  return (
    <main className="mx-auto flex min-h-0 w-full max-w-(--app-settings-width) flex-col gap-8 pb-6">
      <SettingsPageHeading title={t(m.title)} />

      {saveError ? (
        <FormFeedback tone="danger">{saveError}</FormFeedback>
      ) : null}

      {/* Section 1: Local computer (shared hardware context for local STT + TTS) */}
      {localSpeech ? (
        <section
          aria-labelledby="voice-local-hardware-heading"
          className="scroll-mt-4 space-y-3 focus:outline-none"
          data-voice-local-hardware=""
          id="local-hardware"
          ref={localHardwareRef}
          tabIndex={-1}
        >
          <div>
            <h2
              className="text-base font-medium text-foreground"
              id="voice-local-hardware-heading"
            >
              {t(m.localHardwareHeading)}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.localHardwareDescription)}
            </p>
          </div>

          <div className="divide-y divide-border/50 rounded-2xl border border-border/60 bg-card shadow-xs">
            {resolvedComputer && computerId ? (
              <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">
                    {t(m.localHardwareComputerLabel)}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t(m.localHardwareComputerDescription)}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {computers.length > 1 ? (
                    <ComputerPicker
                      onSelect={handleSelectComputer}
                      options={computerPickerOptions}
                      value={computerId}
                    />
                  ) : (
                    <span className="inline-flex items-center gap-2 rounded-lg border border-border/60 bg-muted/35 px-3 py-1.5 text-xs font-medium text-foreground">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          resolvedComputer.status === "online"
                            ? "bg-app-success"
                            : "bg-muted-foreground/50",
                        )}
                      />
                      <span className="truncate">
                        {resolvedComputer.display_name}
                      </span>
                      <span className="text-muted-foreground">
                        {resolvedComputer.status === "online"
                          ? t(m.localHardwareComputerOnline)
                          : t(m.localHardwareComputerOffline)}
                      </span>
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
        </section>
      ) : null}

      {/* Section 2: Dictation (speech-to-text models + dictation language + microphone) */}
      <section
        aria-labelledby="voice-dictation-heading"
        className="scroll-mt-4 space-y-3 focus:outline-none"
        data-voice-dictation-section=""
        id="dictation"
        ref={dictationRef}
        tabIndex={-1}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2
              className="text-base font-medium text-foreground"
              id="voice-dictation-heading"
            >
              {t(m.dictationHeading)}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.dictationDescription)}
            </p>
          </div>
          {canRefreshLocalSpeech ? (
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
          ) : null}
        </div>

        {localSpeech ? (
          <div
            className="focus:outline-none"
            data-voice-local-models-section=""
            ref={localSectionRef}
            tabIndex={-1}
          >
            <VoiceLocalModelsSection
              computerId={computerId}
              computerName={resolvedComputer?.display_name}
              computerOffline={resolvedComputer?.status === "offline"}
              hideRefreshButton
              leadingRow={cloudFirst ? cloudRow : undefined}
              tenantId={tenantId}
              trailingRow={cloudFirst ? undefined : cloudRow}
            />
          </div>
        ) : (
          <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xs">
            {cloudRow}
          </div>
        )}

        {/* Dictation language (strictly scoped to dictation) + Microphone */}
        <div className="divide-y divide-border/50 rounded-2xl border border-border/60 bg-card shadow-xs">
          <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.languageLabel)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.languageDescription)}
              </p>
            </div>
            <div className="shrink-0 sm:w-48">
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

          <MicrophoneInputRow tenantId={tenantId} />
        </div>
      </section>

      {/* Section 3: Live Voice (real-time two-way voice via xAI) */}
      {showLiveVoiceSection ? (
        <section
          aria-labelledby="voice-live-voice-heading"
          className="scroll-mt-4 space-y-3 focus:outline-none"
          data-voice-live-section=""
          id="live-voice"
          ref={liveVoiceRef}
          tabIndex={-1}
        >
          <div>
            <h2
              className="text-base font-medium text-foreground"
              id="voice-live-voice-heading"
            >
              {t(m.liveVoiceHeading)}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.liveVoiceDescription)}
            </p>
          </div>

          <LiveVoiceKeyCard
            initialOpen={anchorId === "live-voice"}
            tenantId={tenantId}
            xaiKey={policy?.xai_key}
          />
        </section>
      ) : null}

      {/* Section 4: Read aloud (TTS) */}
      <VoiceTtsSection
        computerId={computerId}
        computerName={resolvedComputer?.display_name}
        computerOffline={resolvedComputer?.status === "offline"}
        localSpeech={localSpeech}
        onUpdateSettings={(patch, options) =>
          settingsMutation.mutate({
            forwardTtsConfigure: options?.forwardTtsConfigure,
            patch,
          })
        }
        savingSettings={settingsMutation.isPending}
        sectionRef={readAloudRef}
        settings={settings}
        tenantId={tenantId}
      />
    </main>
  );
}

function LiveVoiceKeyCard({
  initialOpen,
  tenantId,
  xaiKey,
}: {
  initialOpen: boolean;
  tenantId: string;
  xaiKey: TeamHubVoiceProviderKeyStatus | undefined;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const configured = Boolean(xaiKey && xaiKey.source !== "none");
  const [editingKey, setEditingKey] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [expandedOverride, setExpandedOverride] = useState<boolean | undefined>(
    undefined,
  );
  const expanded = expandedOverride ?? (initialOpen && !configured);
  const detailsOpen = expanded || editingKey;

  const showKeyForm =
    xaiKey?.source !== "environment" &&
    xaiKey?.can_save !== false &&
    (!configured || editingKey);

  const keyForm = useProviderKeyForm({
    describeError: (error) => describeVoiceProviderSaveError(error, "xai", t),
    helper: t(voiceKeyMessages.xaiPurpose),
    label: t(voiceKeyMessages.apiKey, { provider: "xAI" }),
    labelAction: <ProviderKeyLink href={XAI_CONSOLE_URL} />,
    onCancel: () => {
      setEditingKey(false);
      setExpandedOverride(false);
    },
    pendingLabel: t(voiceKeyMessages.turningOn),
    save: async (apiKey) => {
      await teamHubData(
        client.api.PUT("/v0/voice-provider-keys/{provider}", {
          body: { api_key: apiKey },
          params: { path: { provider: "xai" } },
        }),
      );
      await refreshVoiceMediaPolicy(client, tenantId);
      setEditingKey(false);
      setExpandedOverride(false);
      setSavedNotice(true);
    },
  });

  const statusPill =
    xaiKey?.source === "environment" ? (
      <StatusPill>{t(accountSettingsMessages.keySetByServer)}</StatusPill>
    ) : xaiKey?.source === "stored" ? (
      <StatusPill tone="success">
        {t(accountSettingsMessages.keyActive)}
      </StatusPill>
    ) : (
      <StatusPill>{t(accountSettingsMessages.keyNotSet)}</StatusPill>
    );

  const hasDetailsBody =
    xaiKey?.source === "environment" ||
    xaiKey?.can_save === false ||
    showKeyForm;

  return (
    <div
      className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xs"
      data-voice-provider="xai"
    >
      <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/35 text-foreground/75 ring-1 ring-inset ring-border/45"
          >
            <Icon icon={AudioWave01Icon} size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-medium text-foreground">
                {t(m.liveVoiceProviderTitle)}
              </p>
              {statusPill}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.liveVoiceProviderDescription)}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {configured && xaiKey?.can_save && !editingKey ? (
            <Button
              onClick={() => {
                setSavedNotice(false);
                setEditingKey(true);
                setExpandedOverride(true);
              }}
              size="compact"
              tone="ghost"
            >
              {t(m.cloudKeyReplace)}
            </Button>
          ) : null}
          {!configured && xaiKey?.can_save !== false && !detailsOpen ? (
            <Button
              onClick={() => {
                setSavedNotice(false);
                setExpandedOverride(true);
              }}
              size="compact"
              tone="subtle"
            >
              {t(m.cloudKeyAdd)}
            </Button>
          ) : null}
        </div>
      </div>

      {savedNotice ? (
        <div className="border-t border-border/40 px-4 py-2.5">
          <p
            className="flex items-center gap-2 text-xs text-app-success"
            role="status"
          >
            <Icon icon={Tick02Icon} size={14} />
            {t(m.liveVoiceKeySaved)}
          </p>
        </div>
      ) : null}

      {hasDetailsBody &&
      (detailsOpen ||
        xaiKey?.source === "environment" ||
        xaiKey?.can_save === false) ? (
        <div className="border-t border-border/40 bg-muted/20 px-4 py-3.5 text-xs text-muted-foreground">
          {xaiKey?.source === "environment" ? (
            <p>
              <RichMessage
                message={voiceKeyMessages.keyFromEnvironmentNotice}
                tags={{
                  code: (text) => <code className="font-mono">{text}</code>,
                }}
                values={{
                  provider: "xAI",
                  variable: "XAI_API_KEY",
                }}
              />
            </p>
          ) : xaiKey?.can_save === false ? (
            <p>
              <RichMessage
                message={voiceKeyMessages.cannotSaveHere}
                tags={{
                  code: (text) => <code className="font-mono">{text}</code>,
                }}
                values={{
                  provider: "xAI",
                  storageVariable: STORAGE_VARIABLE,
                  variable: "XAI_API_KEY",
                }}
              />
            </p>
          ) : showKeyForm ? (
            <div className="space-y-4 text-sm text-app-body">
              {!configured ? (
                <p className="text-xs text-muted-foreground">
                  {t(m.liveVoiceNotConfiguredHint)}
                </p>
              ) : null}
              {keyForm.fields}
              <div className="flex justify-end gap-2">{keyForm.actions}</div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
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
    describeError: (error) =>
      describeVoiceProviderSaveError(error, "soniox", t),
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
                "transition-transform duration-150 motion-reduce:transition-none",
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
                value={t(m.factNoLocalStorageValue)}
              />
              <SpecTile
                label={t(m.factLanguages)}
                subline={t(m.factLanguagesMultilingual)}
                value={t(m.factLanguagesCloud)}
              />
            </div>

            <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-t border-border/40 pt-3.5 @lg:grid-cols-4">
              <MetaItem label={t(m.factProvider)} value="Soniox" />
              <MetaItem label={t(m.factEngine)} value={t(m.factEngineSoniox)} />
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
      return;
    }
    const chosen = devices.find((item) => item.deviceId === nextValue);
    if (!chosen) return;
    setStoredDeviceId(chosen.deviceId);
    if (voiceControl?.selectDevice) {
      try {
        await voiceControl.selectDevice(chosen.deviceId);
      } catch (cause) {
        setDeviceError(describeVoiceMediaError(cause));
      }
    } else {
      writeStorage(deviceStorageKey(tenantId), JSON.stringify(chosen));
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
    <div className="px-4 py-3.5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">
            {t(m.inputLabel)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.inputDescription)}
          </p>
        </div>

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
          <div className="rounded-xl border border-border/60 bg-muted/35 px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>{t(m.inputTestingHint)}</span>
              <span className="tabular-nums">{meterPercent}%</span>
            </div>
            <div
              aria-label={t(m.inputLevelLabel)}
              aria-valuemax={100}
              aria-valuemin={0}
              aria-valuenow={meterPercent}
              className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted"
              role="meter"
            >
              <div
                className="h-full w-full origin-left rounded-full bg-app-success transition-transform duration-75 motion-reduce:transition-none"
                style={{ transform: `scaleX(${meterPercent / 100})` }}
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
