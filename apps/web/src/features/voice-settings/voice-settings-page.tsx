import { Mic01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { AppLogoTile } from "@/features/apps/app-logo";
import {
  ProviderKeyLink,
  useProviderKeyForm,
} from "@/features/apps/provider-key-form";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { useAutoDownloadSource } from "@/features/local-models/use-auto-download-source";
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
import { ProviderKeySettingRow } from "@/features/settings/api-keys-settings";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsSection,
} from "@/features/settings/settings-ui";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubUpdateVoiceSettingsRequest,
  TeamHubVoiceMediaPolicy,
  TeamHubVoiceProvider,
  TeamHubVoiceProviderKeyStatus,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { useMicrophoneTest } from "./use-microphone-test";
import { VoiceLocalModelsSection } from "./voice-local-models-section";
import {
  describeVoiceProviderSaveError,
  VOICE_PROVIDER_DETAILS,
} from "./voice-provider-keys";
import { voiceProviderLogo } from "./voice-provider-logos";
import { VoiceTtsSection } from "./voice-tts-section";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  configureLocalComputerSpeech,
  DEFAULT_VOICE_SETTINGS,
  localSpeechQueryKey,
  localSpeechQueryOptions,
  localTtsQueryKey,
  refreshVoiceMediaPolicy,
  resolveSpeechComputer,
  updateVoiceSettings,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "./voice-settings-queries";
import { configureLocalComputerTts } from "./voice-tts-queries";
import { speechLanguageOptions } from "./voice-speech-copy";
import { type VoiceSource, VoiceSourceSwitch } from "./voice-settings-layout";

const SYSTEM_DEFAULT_DEVICE_VALUE = "__system_default__";

/**
 * The source voice uses now: the saved choice, or for `auto` the provider
 * TeamHub dispatches to (preferring Local on cold start when an online
 * Computer is ready for local speech). Deployments without local speech only
 * offer cloud.
 */
function resolveVoiceSource(
  localSpeech: boolean,
  settings: TeamHubVoiceSettings,
  policy: TeamHubVoiceMediaPolicy | undefined,
): VoiceSource {
  if (!localSpeech) return "cloud";
  if (settings.speech_provider === "local") return "local";
  if (settings.speech_provider === "cloud") return "cloud";
  if (policy?.active_speech_provider === "local") return "local";
  if (policy?.active_speech_provider === "cloud" || policy?.live_supported) {
    return "cloud";
  }
  return policy?.local_speech_available ? "local" : "cloud";
}

/**
 * Top-level Settings → Voice page (`/t/:tenantId/settings/voice`). One choice,
 * Cloud or Local, decides how every voice feature runs, and the page shows
 * only that source's setup: provider keys for Cloud; speech models, voice and
 * playback for Local. Language and microphone input sit together under the
 * active source.
 */
export function VoiceSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams] = useSearchParams();
  const providerParam = searchParams.get("provider");
  const requestedProvider =
    providerParam === "xai" || providerParam === "soniox"
      ? providerParam
      : undefined;
  const [handledDeepLinkProvider, setHandledDeepLinkProvider] = useState<
    TeamHubVoiceProvider | undefined
  >(undefined);
  const deepLinkOpenProvider =
    requestedProvider && requestedProvider !== handledDeepLinkProvider
      ? requestedProvider
      : undefined;
  function dismissDeepLink(provider: TeamHubVoiceProvider) {
    if (requestedProvider === provider) {
      setHandledDeepLinkProvider(provider);
    }
  }

  const desktop = useDesktopComputer();

  const policy = useVoiceMediaPolicy(tenantId, true);
  const localSpeech = policy?.local_speech_enabled === true;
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

  const resolvedComputer = useMemo(
    () =>
      resolveSpeechComputer({
        computers,
        configuredComputerId: settings.local_computer_id,
        desktopComputerId: desktop?.status?.computerId,
      }),
    [computers, desktop?.status?.computerId, settings.local_computer_id],
  );

  const computerId = resolvedComputer?.computer_id;
  const computerOnline = resolvedComputer?.status === "online";
  const speechQuery = useQuery({
    ...localSpeechQueryOptions(client, tenantId, computerId ?? ""),
    enabled: localSpeech && Boolean(computerId),
  });

  const savedSource = resolveVoiceSource(localSpeech, settings, policy);
  const settingsLoaded = settingsQuery.data !== undefined;
  const initialLoading = policy === undefined || settingsQuery.isPending;
  const [dismissedDeepLinkProvider, setDismissedDeepLinkProvider] = useState<
    string | null
  >(null);
  const showingRequestedCloud = Boolean(
    requestedProvider &&
    savedSource === "local" &&
    dismissedDeepLinkProvider !== requestedProvider,
  );
  const visiblePanel: VoiceSource = showingRequestedCloud
    ? "cloud"
    : savedSource;

  useAutoDownloadSource({
    computerId: computerId ?? "",
    enabled: Boolean(
      localSpeech &&
      visiblePanel === "local" &&
      computerId &&
      computerOnline &&
      speechQuery.data?.viewer_is_owner,
    ),
    tenantId,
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
      const speechView =
        forwardConfigure && localSpeech && computerId && computerOnline
          ? (speechQuery.data ??
            (await queryClient
              .ensureQueryData(
                localSpeechQueryOptions(client, tenantId, computerId),
              )
              .catch(() => undefined)))
          : undefined;
      const shouldForward = Boolean(
        forwardConfigure &&
        localSpeech &&
        computerId &&
        computerOnline &&
        speechView?.available &&
        speechView.viewer_is_owner,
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
        forwardTtsConfigure && localSpeech && computerId && computerOnline,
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

  function handleSelectSource(next: VoiceSource) {
    if (requestedProvider) {
      setDismissedDeepLinkProvider(requestedProvider);
    }
    if (next === savedSource) return;
    settingsMutation.mutate({
      forwardConfigure: next === "local",
      forwardTtsConfigure: next === "local",
      patch:
        next === "local" && computerId
          ? { local_computer_id: computerId, speech_provider: "local" }
          : { speech_provider: next },
    });
  }

  const languageAndInputCard = (
    <SettingsCard>
      <SettingRow label={t(m.languageLabel)}>
        <div className="w-full sm:w-52">
          <LanguageSelect
            disabled={settingsMutation.isPending}
            onChange={(language) =>
              settingsMutation.mutate({
                forwardConfigure: true,
                patch: { language },
              })
            }
            value={settings.language}
          />
        </div>
      </SettingRow>
      <MicrophoneInputRow tenantId={tenantId} />
    </SettingsCard>
  );

  return (
    <SettingsPage title={t(m.title)}>
      {initialLoading ? (
        <div
          aria-hidden
          className="inline-flex h-8 w-fit items-center gap-0.5 rounded-lg bg-muted p-0.5"
        >
          <Skeleton className="h-7 w-16 rounded-md" />
          <Skeleton className="h-7 w-16 rounded-md opacity-50" />
        </div>
      ) : localSpeech ? (
        <VoiceSourceSwitch
          active={savedSource}
          // Local is saved with its Computer, so wait until that is known.
          disabled={
            !settingsLoaded ||
            settingsMutation.isPending ||
            computersQuery.isPending
          }
          onChange={handleSelectSource}
          value={visiblePanel}
        />
      ) : null}
      {saveError ? (
        <FormFeedback tone="danger">{saveError}</FormFeedback>
      ) : null}

      {initialLoading ? (
        <div
          aria-busy="true"
          className="flex flex-col gap-5"
          data-voice-settings-loading
          role="status"
        >
          <SettingsCard>
            <div className="space-y-2.5 px-4 py-4">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-10 w-full rounded-lg" />
            </div>
          </SettingsCard>
        </div>
      ) : (
        <>
          {visiblePanel === "cloud" ? (
            <div
              className="flex flex-col gap-7"
              data-voice-source-panel="cloud"
            >
              {showingRequestedCloud && requestedProvider ? (
                <FormFeedback tone="info">
                  <span className="flex flex-wrap items-center justify-between gap-3">
                    <span>
                      {t(m.cloudKeyWhileLocalNotice, {
                        provider:
                          VOICE_PROVIDER_DETAILS[requestedProvider].name,
                      })}
                    </span>
                    <Button
                      disabled={settingsMutation.isPending}
                      onClick={() => handleSelectSource("cloud")}
                      size="compact"
                      tone="secondary"
                    >
                      {t(m.actionSwitchToCloud)}
                    </Button>
                  </span>
                </FormFeedback>
              ) : null}

              <VoiceProviderKeySection
                initiallyOpen={deepLinkOpenProvider === "xai"}
                key={`xai:${requestedProvider ?? ""}`}
                keyStatus={policy?.xai_key}
                onDismissDeepLink={() => dismissDeepLink("xai")}
                provider="xai"
                tenantId={tenantId}
                title={t(m.liveVoiceHeading)}
              />

              <VoiceProviderKeySection
                initiallyOpen={deepLinkOpenProvider === "soniox"}
                key={`soniox:${requestedProvider ?? ""}`}
                keyStatus={policy?.soniox_key}
                onDismissDeepLink={() => dismissDeepLink("soniox")}
                provider="soniox"
                tenantId={tenantId}
                title={t(m.meetingRecordingHeading)}
              />

              {languageAndInputCard}
            </div>
          ) : (
            <div
              className="flex flex-col gap-7"
              data-voice-source-panel="local"
            >
              <SettingsSection title={t(m.listeningHeading)}>
                <VoiceLocalModelsSection
                  computerId={computerId}
                  computerName={resolvedComputer?.display_name}
                  computerOffline={resolvedComputer?.status === "offline"}
                  onSwitchToCloud={() => handleSelectSource("cloud")}
                  tenantId={tenantId}
                />
                {languageAndInputCard}
              </SettingsSection>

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
                settings={settings}
                tenantId={tenantId}
              />
            </div>
          )}
        </>
      )}
    </SettingsPage>
  );
}

function VoiceProviderKeySection({
  initiallyOpen,
  keyStatus,
  onDismissDeepLink,
  provider,
  tenantId,
  title,
}: {
  initiallyOpen: boolean;
  keyStatus: TeamHubVoiceProviderKeyStatus | undefined;
  onDismissDeepLink: () => void;
  provider: TeamHubVoiceProvider;
  tenantId: string;
  title: string;
}) {
  const t = useT();
  const details = VOICE_PROVIDER_DETAILS[provider];
  const logoUrl = voiceProviderLogo(provider);
  const fromServer = keyStatus?.source === "environment";
  const canSave = !fromServer && keyStatus?.can_save !== false;
  const [dialogOpen, setDialogOpen] = useState(initiallyOpen && canSave);
  const [keySaved, setKeySaved] = useState(false);

  const detail = t(
    fromServer
      ? provider === "xai"
        ? m.xaiDetailFromEnvironment
        : m.sonioxDetailFromEnvironment
      : keyStatus?.can_save === false
        ? accountSettingsMessages.composioDetailCannotSave
        : details.purpose,
  );

  function open() {
    setKeySaved(false);
    setDialogOpen(true);
  }

  return (
    <SettingsSection title={title}>
      <SettingsCard>
        <ProviderKeySettingRow
          canSave={canSave}
          dataProvider={provider}
          detail={detail}
          logoUrl={logoUrl}
          name={details.name}
          onOpen={open}
          source={keyStatus?.source}
        />
      </SettingsCard>

      {keySaved ? (
        <p
          className="flex items-center gap-2 text-sm text-app-success"
          role="status"
        >
          <Icon icon={Tick02Icon} size={16} />
          {t(accountSettingsMessages.providerKeySaved, {
            provider: details.name,
          })}
        </p>
      ) : null}

      {dialogOpen ? (
        <VoiceProviderKeyDialog
          logoUrl={logoUrl}
          onClose={() => {
            onDismissDeepLink();
            setDialogOpen(false);
          }}
          onSaved={() => {
            onDismissDeepLink();
            setKeySaved(true);
            setDialogOpen(false);
          }}
          provider={provider}
          tenantId={tenantId}
        />
      ) : null}
    </SettingsSection>
  );
}

function VoiceProviderKeyDialog({
  logoUrl,
  onClose,
  onSaved,
  provider,
  tenantId,
}: {
  logoUrl: string;
  onClose: () => void;
  onSaved: () => void;
  provider: TeamHubVoiceProvider;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const details = VOICE_PROVIDER_DETAILS[provider];
  const form = useProviderKeyForm({
    describeError: (error) =>
      describeVoiceProviderSaveError(error, provider, t),
    label: t(voiceKeyMessages.apiKey, { provider: details.name }),
    labelAction: <ProviderKeyLink href={details.href} />,
    onCancel: onClose,
    onSaved,
    pendingLabel: t(voiceKeyMessages.turningOn),
    save: async (apiKey) => {
      await teamHubData(
        client.api.PUT("/v0/voice-provider-keys/{provider}", {
          body: { api_key: apiKey },
          params: { path: { provider } },
        }),
      );
      await refreshVoiceMediaPolicy(client, tenantId);
    },
  });

  return (
    <ModalDialog
      closeOnBackdrop
      footer={form.actions}
      onClose={onClose}
      size="sm"
      title={
        <span className="flex items-center gap-2.5">
          <AppLogoTile name={details.name} small url={logoUrl} />
          {t(accountSettingsMessages.providerKey, { provider: details.name })}
        </span>
      }
    >
      <div className="px-5 py-4 text-sm text-app-body">{form.fields}</div>
    </ModalDialog>
  );
}

function LanguageSelect({
  disabled,
  onChange,
  value,
}: {
  disabled: boolean;
  onChange: (language: string) => void;
  value: string;
}) {
  const t = useT();
  const options = useMemo(() => speechLanguageOptions(t), [t]);
  return (
    <Select
      aria-label={t(m.languageLabel)}
      className="w-full"
      disabled={disabled}
      onValueChange={onChange}
      value={value}
    >
      {options.map((option) => (
        <SelectItem key={option.value} value={option.value}>
          {option.label}
        </SelectItem>
      ))}
    </Select>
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
