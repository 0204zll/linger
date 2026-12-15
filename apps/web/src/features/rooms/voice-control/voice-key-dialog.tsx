import { Download01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { localModelsMessages } from "@/features/local-models/local-models.messages";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalTtsModel,
  TeamHubVoiceMediaPolicy,
  TeamHubVoiceProvider,
  TeamHubVoiceProviderKeyStatus,
} from "@/features/teamhub/teamhub-types";
import {
  requestedVoiceModelSnapshot,
  type RequestedVoiceModelSnapshot,
  useVoiceModelActionState,
  voiceModelRowKey,
} from "@/features/voice-settings/use-voice-model-action-state";
import {
  ModelChoiceRow,
  ModelDownloadingDetail,
  ModelDownloadProgress,
  voiceModelCapabilityLabels,
  voiceModelSummary,
} from "@/features/voice-settings/voice-model-choice";
import {
  voiceProviderSettingsPath,
  VOICE_PROVIDER_DETAILS,
} from "@/features/voice-settings/voice-provider-keys";
import { voiceSettingsMessages as vs } from "@/features/voice-settings/voice-settings.messages";
import {
  type VoiceSource,
  VoiceSourceSwitch,
} from "@/features/voice-settings/voice-settings-layout";
import {
  activateLocalSpeechModel,
  actOnLocalComputerSpeech,
  DEFAULT_VOICE_SETTINGS,
  localSpeechQueryKey,
  localSpeechQueryOptions,
  localTtsQueryKey,
  resolveSpeechComputer,
  visibleLocalSpeechModels,
  updateVoiceSettings,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "@/features/voice-settings/voice-settings-queries";
import {
  formatDownloadLiveAnnouncement,
  formatSpeechDownloadPercent,
  resolveSelectedSpeechModel,
  speechActionErrorCopy,
  useSteadyModelDownload,
} from "@/features/voice-settings/voice-speech-copy";
import {
  resolveSelectedTtsModel,
  ttsActionErrorCopy,
} from "@/features/voice-settings/voice-tts-copy";
import {
  activateLocalTtsModel,
  actOnLocalComputerTts,
  localTtsQueryOptions,
  sortLocalTtsModels,
} from "@/features/voice-settings/voice-tts-queries";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { publishVoiceMediaPolicy } from "./use-voice-media-policy";
import { voiceKeyMessages as m } from "./voice-key.messages";

const QUICK_DOWNLOAD_POLL_MS = 1_500;

interface QuickSetupActionContext {
  readonly computerId: string;
  readonly requestedFrom: RequestedVoiceModelSnapshot;
  readonly seq: number;
}

interface QuickSetupModelItem {
  readonly disk_size_bytes: number;
  readonly download?: TeamHubLocalSpeechModel["download"];
  readonly error?: { readonly message?: string | null } | null;
  readonly id: string;
  readonly language_count: number;
  readonly name: string;
  readonly quality_rating?: string;
  readonly state: string;
}

/**
 * Quick voice setup dialog matching Settings → Voice: a shared Cloud / Local
 * pill switch, capability-labeled ModelChoiceRow cards for Listening (and
 * Speaking when opened from Live Voice), direct activation of a saved Soniox
 * key, and links into Voice settings.
 */
export function VoiceKeyDialog({
  onClose,
  onReady,
  policy,
  preferLocal = false,
  providers,
  tenantId,
}: {
  onClose: () => void;
  onReady: (
    provider: TeamHubVoiceProvider,
    policy: TeamHubVoiceMediaPolicy,
  ) => void;
  policy: TeamHubVoiceMediaPolicy | undefined;
  /** Opens directly on LocalQuickSetupPanel even when cloud speech is configured. */
  preferLocal?: boolean;
  providers: readonly TeamHubVoiceProvider[];
  tenantId: string;
}) {
  const t = useT();
  const inRouter = useInRouterContext();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const mountedRef = useRef(true);
  const switchingRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const localAvailable =
    policy?.local_speech_enabled === true &&
    policy.local_speech_available === true;
  const offerLocal =
    providers.includes("soniox") &&
    localAvailable &&
    (preferLocal || policy?.voice_media_supported === false);
  const wantsLive = providers.includes("xai");
  const sonioxStatus = policy?.soniox_key;
  const canActivateConfiguredSoniox =
    providers.includes("soniox") &&
    policy?.voice_media_supported === false &&
    policy.voice_available !== false &&
    Boolean(sonioxStatus && sonioxStatus.source !== "none");

  const [source, setSource] = useState<VoiceSource>(
    offerLocal ? "local" : "cloud",
  );
  const [switchingToCloud, setSwitchingToCloud] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);

  const singleCloudProvider =
    providers.length === 1 ? (providers[0] ?? "soniox") : undefined;
  const singleDetails = singleCloudProvider
    ? VOICE_PROVIDER_DETAILS[singleCloudProvider]
    : undefined;
  const singleSettingsPath = singleCloudProvider
    ? voiceProviderSettingsPath(tenantId, singleCloudProvider)
    : `/t/${tenantId}/settings/voice`;
  const useSingleConfiguredSoniox =
    source === "cloud" &&
    singleCloudProvider === "soniox" &&
    canActivateConfiguredSoniox;

  async function switchToCloudSoniox(): Promise<
    TeamHubVoiceMediaPolicy | undefined
  > {
    const updated = await updateVoiceSettings(client, tenantId, {
      speech_provider: "cloud",
    }).catch(() => undefined);
    if (!updated) return undefined;
    queryClient.setQueryData(voiceSettingsQueryKey(tenantId), updated);
    const next = await teamHubData(
      client.api.GET("/v0/tenants/{tenantId}/voice-media-policy", {
        params: { path: { tenantId } },
      }),
    ).catch(() => undefined);
    if (next?.voice_media_supported) {
      publishVoiceMediaPolicy(tenantId, next);
      return next;
    }
    return undefined;
  }

  async function activateConfiguredSoniox() {
    if (switchingRef.current) return;
    switchingRef.current = true;
    setSwitchingToCloud(true);
    setSwitchError(null);
    const providerName = VOICE_PROVIDER_DETAILS.soniox.name;
    try {
      const next = await switchToCloudSoniox();
      if (!mountedRef.current) return;
      if (next) {
        onReady("soniox", next);
        return;
      }
      setSwitchError(t(m.switchFailed, { provider: providerName }));
    } finally {
      switchingRef.current = false;
      if (mountedRef.current) setSwitchingToCloud(false);
    }
  }

  function renderSettingsLink({
    className,
    label,
    to,
  }: {
    className: string;
    label: string;
    to: string;
  }) {
    return inRouter ? (
      <Link className={className} onClick={onClose} to={to}>
        {label}
      </Link>
    ) : (
      <a className={className} href={to} onClick={onClose}>
        {label}
      </a>
    );
  }

  const cloudFooter =
    source === "cloud" ? (
      singleCloudProvider ? (
        useSingleConfiguredSoniox ? (
          <>
            <Button
              disabled={switchingToCloud}
              onClick={onClose}
              tone="secondary"
            >
              {t(commonMessages.cancel)}
            </Button>
            <Button
              loading={switchingToCloud}
              onClick={() => void activateConfiguredSoniox()}
              tone="primary"
            >
              {t(m.useProvider, { provider: singleDetails!.name })}
            </Button>
          </>
        ) : (
          <>
            <Button onClick={onClose} tone="secondary">
              {t(commonMessages.cancel)}
            </Button>
            {renderSettingsLink({
              className: buttonClassName({ tone: "primary" }),
              label: t(vs.voiceSettingsLink),
              to: singleSettingsPath,
            })}
          </>
        )
      ) : (
        <Button disabled={switchingToCloud} onClick={onClose} tone="secondary">
          {t(commonMessages.cancel)}
        </Button>
      )
    ) : undefined;

  const dialogTitle =
    !offerLocal && singleDetails
      ? t(m.title, { provider: singleDetails.name })
      : t(m.turnOnVoice);

  return (
    <ModalDialog
      closeOnBackdrop={!switchingToCloud}
      footer={cloudFooter}
      onClose={onClose}
      size={offerLocal || providers.length > 1 ? "md" : "sm"}
      title={dialogTitle}
    >
      <div className="space-y-4 px-5 py-4 text-sm text-app-body">
        {offerLocal ? (
          <VoiceSourceSwitch
            disabled={switchingToCloud}
            onChange={(next) => {
              setSwitchError(null);
              setSource(next);
            }}
            value={source}
          />
        ) : null}

        {source === "local" ? (
          <LocalQuickSetupPanel
            onClose={onClose}
            onEnabled={(nextPolicy) => onReady("soniox", nextPolicy)}
            policy={policy}
            tenantId={tenantId}
            wantsLive={wantsLive}
          />
        ) : singleCloudProvider && singleDetails ? (
          useSingleConfiguredSoniox ? (
            <div className="space-y-3">
              {switchError ? (
                <FormFeedback tone="danger">{switchError}</FormFeedback>
              ) : null}
              <p>{t(singleDetails.purpose)}</p>
              <p className="text-muted-foreground">
                {t(m.savedKeyReadyNotice, { provider: singleDetails.name })}
              </p>
              {sonioxStatus?.source === "environment" ? (
                <p className="text-xs text-muted-foreground">
                  {t(m.keyFromEnvironment, {
                    provider: singleDetails.name,
                    variable: singleDetails.environmentVariable,
                  })}
                </p>
              ) : (
                <div className="pt-0.5">
                  {renderSettingsLink({
                    className:
                      "text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground",
                    label: t(vs.voiceSettingsLink),
                    to: singleSettingsPath,
                  })}
                </div>
              )}
            </div>
          ) : (
            <>
              <p>{t(singleDetails.purpose)}</p>
              <p className="text-muted-foreground">
                {t(m.manageInVoiceSettings, {
                  provider: singleDetails.name,
                })}
              </p>
            </>
          )
        ) : (
          <CloudProvidersPanel
            canActivateConfiguredSoniox={canActivateConfiguredSoniox}
            onActivateSoniox={() => void activateConfiguredSoniox()}
            onClose={onClose}
            policy={policy}
            providers={providers}
            switchError={switchError}
            switchingToCloud={switchingToCloud}
            tenantId={tenantId}
          />
        )}
      </div>
    </ModalDialog>
  );
}

function keyStatusPill(
  status: TeamHubVoiceProviderKeyStatus | undefined,
  t: ReturnType<typeof useT>,
) {
  if (status?.source === "stored") {
    return <StatusPill tone="success">{t(vs.keyStatusReady)}</StatusPill>;
  }
  if (status?.source === "environment") {
    return <StatusPill tone="neutral">{t(vs.keyStatusServer)}</StatusPill>;
  }
  return <StatusPill tone="neutral">{t(vs.keyStatusMissing)}</StatusPill>;
}

function CloudProvidersPanel({
  canActivateConfiguredSoniox,
  onActivateSoniox,
  onClose,
  policy,
  providers,
  switchError,
  switchingToCloud,
  tenantId,
}: {
  canActivateConfiguredSoniox: boolean;
  onActivateSoniox: () => void;
  onClose: () => void;
  policy: TeamHubVoiceMediaPolicy | undefined;
  providers: readonly TeamHubVoiceProvider[];
  switchError: string | null;
  switchingToCloud: boolean;
  tenantId: string;
}) {
  const t = useT();
  const inRouter = useInRouterContext();
  return (
    <div className="space-y-3" data-quick-cloud-panel>
      {switchError ? (
        <FormFeedback tone="danger">{switchError}</FormFeedback>
      ) : null}
      <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xs">
        {providers.map((provider) => {
          const details = VOICE_PROVIDER_DETAILS[provider];
          const status =
            provider === "xai" ? policy?.xai_key : policy?.soniox_key;
          const activateNow =
            provider === "soniox" && canActivateConfiguredSoniox;
          const settingsPath = voiceProviderSettingsPath(tenantId, provider);
          const linkClass = buttonClassName({
            size: "compact",
            tone: "subtle",
          });
          return (
            <div
              className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              data-quick-cloud-provider={provider}
              key={provider}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-foreground">
                    {details.name}
                  </span>
                  {keyStatusPill(status, t)}
                </div>
                <p className="text-xs text-muted-foreground">
                  {t(details.purpose)}
                </p>
                {activateNow && status?.source === "environment" ? (
                  <p className="text-xs text-muted-foreground">
                    {t(m.keyFromEnvironment, {
                      provider: details.name,
                      variable: details.environmentVariable,
                    })}
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {activateNow ? (
                  <Button
                    loading={switchingToCloud}
                    onClick={onActivateSoniox}
                    size="compact"
                    tone="primary"
                  >
                    {t(m.useProvider, { provider: details.name })}
                  </Button>
                ) : inRouter ? (
                  <Link
                    className={linkClass}
                    onClick={onClose}
                    to={settingsPath}
                  >
                    {t(vs.voiceSettingsLink)}
                  </Link>
                ) : (
                  <a
                    className={linkClass}
                    href={settingsPath}
                    onClick={onClose}
                  >
                    {t(vs.voiceSettingsLink)}
                  </a>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function LocalQuickSetupPanel({
  onClose,
  onEnabled,
  policy,
  tenantId,
  wantsLive,
}: {
  onClose: () => void;
  onEnabled: (policy: TeamHubVoiceMediaPolicy) => void;
  policy: TeamHubVoiceMediaPolicy | undefined;
  tenantId: string;
  wantsLive: boolean;
}) {
  const t = useT();
  const inRouter = useInRouterContext();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const desktop = useDesktopComputer();

  const [error, setError] = useState<string | null>(null);
  const [enablingSpeechId, setEnablingSpeechId] = useState<string | null>(null);
  const [activatedSpeechId, setActivatedSpeechId] = useState<string | null>(
    null,
  );
  const [enablingTtsId, setEnablingTtsId] = useState<string | null>(null);
  const [activatedTtsId, setActivatedTtsId] = useState<string | null>(null);
  const [latestPolicy, setLatestPolicy] = useState<
    TeamHubVoiceMediaPolicy | undefined
  >(undefined);

  const activatingSpeechRef = useRef(false);
  const activatingTtsRef = useRef(false);
  const completedRef = useRef(false);
  const sawSpeechDownloadingRef = useRef(false);
  const sawTtsDownloadingRef = useRef(false);
  const requestedSpeechSnapshotRef = useRef<
    RequestedVoiceModelSnapshot | undefined
  >(undefined);
  const requestedTtsSnapshotRef = useRef<
    RequestedVoiceModelSnapshot | undefined
  >(undefined);

  const computersQuery = useQuery(localComputersQueryOptions(client, tenantId));
  const settingsQuery = useQuery(voiceSettingsQueryOptions(client, tenantId));
  const settings = settingsQuery.data ?? DEFAULT_VOICE_SETTINGS;

  const targetComputer = useMemo(
    () =>
      resolveSpeechComputer({
        computers: computersQuery.data?.items ?? [],
        configuredComputerId: settings.local_computer_id,
        desktopComputerId: desktop?.status?.computerId,
      }),
    [
      computersQuery.data?.items,
      desktop?.status?.computerId,
      settings.local_computer_id,
    ],
  );

  const computerId =
    targetComputer?.status === "online"
      ? targetComputer.computer_id
      : undefined;

  const speechActionState = useVoiceModelActionState<"download" | "cancel">({
    computerId,
    getLatestView: (targetComputerId) =>
      queryClient.getQueryData(localSpeechQueryKey(tenantId, targetComputerId)),
    onUnconfirmedTimeout: () => {
      setEnablingSpeechId(null);
      setError(speechActionErrorCopy("LOCAL_SPEECH_ACTION_UNCONFIRMED", t));
    },
  });

  const ttsActionState = useVoiceModelActionState<"download" | "cancel">({
    computerId,
    getLatestView: (targetComputerId) =>
      queryClient.getQueryData(localTtsQueryKey(tenantId, targetComputerId)),
    onUnconfirmedTimeout: () => {
      setEnablingTtsId(null);
      setError(ttsActionErrorCopy("LOCAL_TTS_ACTION_UNCONFIRMED", t));
    },
  });

  const speechQuery = useQuery({
    ...localSpeechQueryOptions(client, tenantId, computerId ?? ""),
    enabled: Boolean(computerId),
    refetchInterval: (query) =>
      speechActionState.pollInterval(query.state.data) ||
      (enablingSpeechId ? QUICK_DOWNLOAD_POLL_MS : false),
  });

  const ttsQuery = useQuery({
    ...localTtsQueryOptions(client, tenantId, computerId ?? ""),
    enabled: wantsLive && Boolean(computerId),
    refetchInterval: (query) =>
      ttsActionState.pollInterval(query.state.data) ||
      (enablingTtsId ? QUICK_DOWNLOAD_POLL_MS : false),
  });

  const { clearConfirmed: clearConfirmedSpeech } = speechActionState;
  useEffect(() => {
    clearConfirmedSpeech(speechQuery.data);
  }, [clearConfirmedSpeech, speechQuery.data]);

  const { clearConfirmed: clearConfirmedTts } = ttsActionState;
  useEffect(() => {
    clearConfirmedTts(ttsQuery.data);
  }, [clearConfirmedTts, ttsQuery.data]);

  function finishSetup(nextPolicy: TeamHubVoiceMediaPolicy) {
    if (completedRef.current) return;
    completedRef.current = true;
    onEnabled(nextPolicy);
  }

  const speechModels = useMemo(
    () => visibleLocalSpeechModels(speechQuery.data?.models ?? []),
    [speechQuery.data?.models],
  );
  const ttsModels = useMemo(
    () =>
      ttsQuery.data?.available ? sortLocalTtsModels(ttsQuery.data.models) : [],
    [ttsQuery.data?.available, ttsQuery.data?.models],
  );
  const showTtsSection = wantsLive && ttsModels.length > 0;
  const showTtsSectionRef = useRef(showTtsSection);
  useEffect(() => {
    showTtsSectionRef.current = showTtsSection;
  }, [showTtsSection]);

  const effectivePolicy = latestPolicy ?? policy;
  const effectivePolicyRef = useRef(effectivePolicy);
  useEffect(() => {
    effectivePolicyRef.current = effectivePolicy;
  }, [effectivePolicy]);

  const selectedSpeech = resolveSelectedSpeechModel(
    speechQuery.data?.available ? speechQuery.data.models : [],
    settings.local_model_id,
    speechQuery.data?.config?.model_id,
  );
  const selectedTts = resolveSelectedTtsModel(ttsModels, settings.tts_model_id);
  const hasActiveLocalTts =
    activatedTtsId !== null ||
    (settings.tts_engine === "local" &&
      Boolean(
        selectedTts &&
        (selectedTts.state === "idle" || selectedTts.state === "loaded"),
      ));
  const hasActiveLocalTtsRef = useRef(hasActiveLocalTts);
  useEffect(() => {
    hasActiveLocalTtsRef.current = hasActiveLocalTts;
  }, [hasActiveLocalTts]);

  const speechLabels = useMemo(
    () => voiceModelCapabilityLabels(speechModels, t),
    [speechModels, t],
  );
  const ttsLabels = useMemo(
    () => voiceModelCapabilityLabels(ttsModels, t),
    [t, ttsModels],
  );

  const activateSpeech = useMutation({
    mutationFn: async (modelId: string) => {
      if (!computerId) throw new Error("No online computer");
      const { policy: nextPolicy } = await activateLocalSpeechModel(
        client,
        tenantId,
        computerId,
        modelId,
        queryClient,
      );
      return { modelId, nextPolicy };
    },
    onError: (cause) => {
      activatingSpeechRef.current = false;
      setEnablingSpeechId(null);
      const code = cause instanceof TeamHubError ? cause.code : undefined;
      setError(code ? speechActionErrorCopy(code, t) : t(vs.errorSettingsSave));
    },
    onSuccess: ({ modelId, nextPolicy }) => {
      activatingSpeechRef.current = false;
      setEnablingSpeechId(null);
      if (nextPolicy) {
        effectivePolicyRef.current = nextPolicy;
        setLatestPolicy(nextPolicy);
      }
      if (
        nextPolicy?.voice_media_supported ||
        nextPolicy?.cascaded_live_supported
      ) {
        setActivatedSpeechId(modelId);
        // On TeamHub releases without cascaded_live_supported, finish once
        // speech is ready and local TTS is already active (or unneeded).
        if (
          !showTtsSectionRef.current ||
          nextPolicy.cascaded_live_supported === true ||
          hasActiveLocalTtsRef.current
        ) {
          finishSetup(nextPolicy);
        }
      } else {
        setError(t(m.setupFailed));
      }
    },
  });

  const activateTts = useMutation({
    mutationFn: async (model: TeamHubLocalTtsModel) => {
      if (!computerId) throw new Error("No online computer");
      const { policy: nextPolicy } = await activateLocalTtsModel(
        client,
        tenantId,
        computerId,
        model,
        queryClient,
      );
      return { modelId: model.id, nextPolicy };
    },
    onError: (cause) => {
      activatingTtsRef.current = false;
      setEnablingTtsId(null);
      const code = cause instanceof TeamHubError ? cause.code : undefined;
      setError(code ? ttsActionErrorCopy(code, t) : t(vs.errorSettingsSave));
    },
    onSuccess: ({ modelId, nextPolicy }) => {
      activatingTtsRef.current = false;
      setEnablingTtsId(null);
      hasActiveLocalTtsRef.current = true;
      setActivatedTtsId(modelId);
      const resolvedPolicy = nextPolicy ?? effectivePolicyRef.current;
      if (nextPolicy) {
        effectivePolicyRef.current = nextPolicy;
        setLatestPolicy(nextPolicy);
      }
      if (
        resolvedPolicy &&
        (resolvedPolicy.cascaded_live_supported === true ||
          resolvedPolicy.voice_media_supported)
      ) {
        finishSetup(resolvedPolicy);
      }
    },
  });

  const downloadSpeechMutation = useMutation<
    unknown,
    Error,
    TeamHubLocalSpeechModel,
    QuickSetupActionContext
  >({
    mutationFn: async (model) => {
      if (!computerId) throw new Error("No online computer");
      return actOnLocalComputerSpeech(client, tenantId, computerId, {
        action: "download",
        include_gpu_engine: settings.use_gpu && model.gpu_supported,
        model_id: model.id,
      });
    },
    onError: (cause, model, context) => {
      if (
        context &&
        !speechActionState.isLatestSeq(
          context.computerId,
          model.id,
          context.seq,
        )
      ) {
        return;
      }
      const code = cause instanceof TeamHubError ? cause.code : undefined;
      if (code === "LOCAL_SPEECH_ACTION_UNCONFIRMED" && context) {
        speechActionState.recordAccepted({
          action: "download",
          computerId: context.computerId,
          modelId: model.id,
          requestedFrom: context.requestedFrom,
          seq: context.seq,
          unconfirmed: true,
        });
        return;
      }
      setEnablingSpeechId(null);
      setError(speechActionErrorCopy(code, t));
    },
    onMutate: (model) => {
      const targetComputerId = computerId ?? "";
      setError(null);
      const seq = speechActionState.beginAction(
        targetComputerId,
        model.id,
        "download",
      );
      const requestedFrom = requestedVoiceModelSnapshot(
        queryClient.getQueryData(
          localSpeechQueryKey(tenantId, targetComputerId),
        ) ?? speechQuery.data,
        model.id,
      );
      requestedSpeechSnapshotRef.current = requestedFrom;
      sawSpeechDownloadingRef.current = false;
      setEnablingSpeechId(model.id);
      return { computerId: targetComputerId, requestedFrom, seq };
    },
    onSettled: (_data, _error, model, context) => {
      if (context) {
        speechActionState.clearPending(
          context.computerId,
          model.id,
          context.seq,
        );
      }
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, computerId),
        });
      }
    },
    onSuccess: (_accepted, model, context) => {
      speechActionState.recordAccepted({
        action: "download",
        computerId: context.computerId,
        modelId: model.id,
        requestedFrom: context.requestedFrom,
        seq: context.seq,
      });
    },
  });

  const downloadTtsMutation = useMutation<
    unknown,
    Error,
    TeamHubLocalTtsModel,
    QuickSetupActionContext
  >({
    mutationFn: async (model) => {
      if (!computerId) throw new Error("No online computer");
      return actOnLocalComputerTts(client, tenantId, computerId, {
        action: "download",
        include_gpu_engine: settings.use_gpu && model.gpu_supported,
        model_id: model.id,
      });
    },
    onError: (cause, model, context) => {
      if (
        context &&
        !ttsActionState.isLatestSeq(context.computerId, model.id, context.seq)
      ) {
        return;
      }
      const code = cause instanceof TeamHubError ? cause.code : undefined;
      if (code === "LOCAL_TTS_ACTION_UNCONFIRMED" && context) {
        ttsActionState.recordAccepted({
          action: "download",
          computerId: context.computerId,
          modelId: model.id,
          requestedFrom: context.requestedFrom,
          seq: context.seq,
          unconfirmed: true,
        });
        return;
      }
      setEnablingTtsId(null);
      setError(ttsActionErrorCopy(code, t));
    },
    onMutate: (model) => {
      const targetComputerId = computerId ?? "";
      setError(null);
      const seq = ttsActionState.beginAction(
        targetComputerId,
        model.id,
        "download",
      );
      const requestedFrom = requestedVoiceModelSnapshot(
        queryClient.getQueryData(
          localTtsQueryKey(tenantId, targetComputerId),
        ) ?? ttsQuery.data,
        model.id,
      );
      requestedTtsSnapshotRef.current = requestedFrom;
      sawTtsDownloadingRef.current = false;
      setEnablingTtsId(model.id);
      return { computerId: targetComputerId, requestedFrom, seq };
    },
    onSettled: (_data, _error, model, context) => {
      if (context) {
        ttsActionState.clearPending(context.computerId, model.id, context.seq);
      }
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, computerId),
        });
      }
    },
    onSuccess: (_accepted, model, context) => {
      ttsActionState.recordAccepted({
        action: "download",
        computerId: context.computerId,
        modelId: model.id,
        requestedFrom: context.requestedFrom,
        seq: context.seq,
      });
    },
  });

  const cancelSpeechMutation = useMutation<
    unknown,
    Error,
    string,
    QuickSetupActionContext
  >({
    mutationFn: async (modelId) => {
      if (!computerId) throw new Error("No online computer");
      return actOnLocalComputerSpeech(client, tenantId, computerId, {
        action: "cancel",
        model_id: modelId,
      });
    },
    onError: (cause, modelId, context) => {
      if (
        context &&
        !speechActionState.isLatestSeq(context.computerId, modelId, context.seq)
      ) {
        return;
      }
      const code = cause instanceof TeamHubError ? cause.code : undefined;
      setError(speechActionErrorCopy(code, t));
    },
    onMutate: (modelId) => {
      const targetComputerId = computerId ?? "";
      setEnablingSpeechId(null);
      sawSpeechDownloadingRef.current = false;
      setError(null);
      const seq = speechActionState.beginAction(
        targetComputerId,
        modelId,
        "cancel",
      );
      const requestedFrom = requestedVoiceModelSnapshot(
        queryClient.getQueryData(
          localSpeechQueryKey(tenantId, targetComputerId),
        ) ?? speechQuery.data,
        modelId,
      );
      return { computerId: targetComputerId, requestedFrom, seq };
    },
    onSettled: (_data, _error, modelId, context) => {
      if (context) {
        speechActionState.clearPending(
          context.computerId,
          modelId,
          context.seq,
        );
      }
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, computerId),
        });
      }
    },
    onSuccess: (_accepted, modelId, context) => {
      speechActionState.recordAccepted({
        action: "cancel",
        computerId: context.computerId,
        modelId,
        requestedFrom: context.requestedFrom,
        seq: context.seq,
      });
    },
  });

  const cancelTtsMutation = useMutation<
    unknown,
    Error,
    string,
    QuickSetupActionContext
  >({
    mutationFn: async (modelId) => {
      if (!computerId) throw new Error("No online computer");
      return actOnLocalComputerTts(client, tenantId, computerId, {
        action: "cancel",
        model_id: modelId,
      });
    },
    onError: (cause, modelId, context) => {
      if (
        context &&
        !ttsActionState.isLatestSeq(context.computerId, modelId, context.seq)
      ) {
        return;
      }
      const code = cause instanceof TeamHubError ? cause.code : undefined;
      setError(ttsActionErrorCopy(code, t));
    },
    onMutate: (modelId) => {
      const targetComputerId = computerId ?? "";
      setEnablingTtsId(null);
      sawTtsDownloadingRef.current = false;
      setError(null);
      const seq = ttsActionState.beginAction(
        targetComputerId,
        modelId,
        "cancel",
      );
      const requestedFrom = requestedVoiceModelSnapshot(
        queryClient.getQueryData(
          localTtsQueryKey(tenantId, targetComputerId),
        ) ?? ttsQuery.data,
        modelId,
      );
      return { computerId: targetComputerId, requestedFrom, seq };
    },
    onSettled: (_data, _error, modelId, context) => {
      if (context) {
        ttsActionState.clearPending(context.computerId, modelId, context.seq);
      }
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, computerId),
        });
      }
    },
    onSuccess: (_accepted, modelId, context) => {
      ttsActionState.recordAccepted({
        action: "cancel",
        computerId: context.computerId,
        modelId,
        requestedFrom: context.requestedFrom,
        seq: context.seq,
      });
    },
  });

  // A cancelled Legacy retry returns to absent and disappears from the picker.
  const watchedSpeech = enablingSpeechId
    ? speechQuery.data?.models.find((model) => model.id === enablingSpeechId)
    : undefined;
  const watchedSpeechObservedAt = speechQuery.data?.observed_at;
  const watchedSpeechPendingAction = enablingSpeechId
    ? speechActionState.getRowPendingAction(enablingSpeechId, speechQuery.data)
    : undefined;
  const { mutate: triggerActivateSpeech } = activateSpeech;

  useEffect(() => {
    if (!watchedSpeech || !enablingSpeechId) return;
    if (watchedSpeech.state === "downloading") {
      sawSpeechDownloadingRef.current = true;
      return;
    }
    if (
      (watchedSpeech.state === "idle" || watchedSpeech.state === "loaded") &&
      !activatingSpeechRef.current
    ) {
      activatingSpeechRef.current = true;
      triggerActivateSpeech(enablingSpeechId);
    } else if (
      watchedSpeech.state === "failed" &&
      watchedSpeechPendingAction !== "download" &&
      (sawSpeechDownloadingRef.current ||
        watchedSpeechObservedAt !==
          requestedSpeechSnapshotRef.current?.observedAt)
    ) {
      sawSpeechDownloadingRef.current = false;
      setEnablingSpeechId(null);
      setError(
        watchedSpeech.error?.message || speechActionErrorCopy(undefined, t),
      );
    } else if (
      watchedSpeech.state === "absent" &&
      !activatingSpeechRef.current &&
      (sawSpeechDownloadingRef.current ||
        watchedSpeechPendingAction !== "download")
    ) {
      sawSpeechDownloadingRef.current = false;
      setEnablingSpeechId(null);
    }
  }, [
    enablingSpeechId,
    t,
    triggerActivateSpeech,
    watchedSpeech,
    watchedSpeechObservedAt,
    watchedSpeechPendingAction,
  ]);

  const watchedTts = enablingTtsId
    ? ttsModels.find((model) => model.id === enablingTtsId)
    : undefined;
  const watchedTtsObservedAt = ttsQuery.data?.observed_at;
  const watchedTtsPendingAction = enablingTtsId
    ? ttsActionState.getRowPendingAction(enablingTtsId, ttsQuery.data)
    : undefined;
  const { mutate: triggerActivateTts } = activateTts;

  useEffect(() => {
    if (!watchedTts || !enablingTtsId) return;
    if (watchedTts.state === "downloading") {
      sawTtsDownloadingRef.current = true;
      return;
    }
    if (
      (watchedTts.state === "idle" || watchedTts.state === "loaded") &&
      !activatingTtsRef.current
    ) {
      activatingTtsRef.current = true;
      triggerActivateTts(watchedTts);
    } else if (
      watchedTts.state === "failed" &&
      watchedTtsPendingAction !== "download" &&
      (sawTtsDownloadingRef.current ||
        watchedTtsObservedAt !== requestedTtsSnapshotRef.current?.observedAt)
    ) {
      sawTtsDownloadingRef.current = false;
      setEnablingTtsId(null);
      setError(watchedTts.error?.message || ttsActionErrorCopy(undefined, t));
    } else if (
      watchedTts.state === "absent" &&
      !activatingTtsRef.current &&
      (sawTtsDownloadingRef.current || watchedTtsPendingAction !== "download")
    ) {
      sawTtsDownloadingRef.current = false;
      setEnablingTtsId(null);
    }
  }, [
    enablingTtsId,
    t,
    triggerActivateTts,
    watchedTts,
    watchedTtsObservedAt,
    watchedTtsPendingAction,
  ]);

  function handleSpeechDownloadClick(model: TeamHubLocalSpeechModel) {
    downloadSpeechMutation.mutate(model);
  }

  function handleSpeechSelect(modelId: string) {
    if (enablingSpeechId || activatingSpeechRef.current) return;
    setError(null);
    setEnablingSpeechId(modelId);
    activatingSpeechRef.current = true;
    activateSpeech.mutate(modelId);
  }

  function handleTtsDownloadClick(model: TeamHubLocalTtsModel) {
    downloadTtsMutation.mutate(model);
  }

  function handleTtsSelect(model: TeamHubLocalTtsModel) {
    if (enablingTtsId || activatingTtsRef.current) return;
    setError(null);
    setEnablingTtsId(model.id);
    activatingTtsRef.current = true;
    activateTts.mutate(model);
  }

  const speechReadyForDictation = Boolean(
    effectivePolicy?.voice_media_supported &&
    !effectivePolicy.cascaded_live_supported,
  );

  return (
    <div className="space-y-4">
      <p className="text-muted-foreground">
        {showTtsSection
          ? t(vs.quickSetupLocalLiveSubtitle)
          : t(vs.quickSetupLocalSubtitle)}
      </p>

      {error ? <FormFeedback tone="danger">{error}</FormFeedback> : null}

      {computersQuery.isLoading ||
      (computerId &&
        (speechQuery.isLoading || (wantsLive && ttsQuery.isLoading))) ? (
        <div className="space-y-2">
          <Skeleton className="h-14 w-full rounded-2xl" />
          <Skeleton className="h-14 w-full rounded-2xl" />
        </div>
      ) : !computerId ||
        !speechQuery.data?.available ||
        speechModels.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t(vs.quickSetupNoOnlineComputer)}
        </p>
      ) : (
        <div className="space-y-4">
          <section className="space-y-2">
            {showTtsSection ? (
              <h3 className="px-1 text-xs font-medium text-muted-foreground">
                {t(vs.listeningHeading)}
              </h3>
            ) : null}
            <div
              aria-label={t(vs.speechModelHeading)}
              className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xs"
              role="radiogroup"
            >
              {speechModels.map((model) => {
                const isReady =
                  model.state === "idle" || model.state === "loaded";
                const isChecked =
                  isReady &&
                  (activatedSpeechId === model.id ||
                    (activatedSpeechId === null &&
                      effectivePolicy?.active_speech_provider === "local" &&
                      selectedSpeech?.id === model.id));
                const rowKey = voiceModelRowKey(computerId, model.id);
                return (
                  <QuickSetupModelRow
                    attributes={{ "data-quick-speech-model": model.id }}
                    checked={isChecked}
                    enablingId={enablingSpeechId}
                    isActivating={
                      activateSpeech.isPending && enablingSpeechId === model.id
                    }
                    key={rowKey}
                    label={speechLabels.get(model.id) ?? model.name}
                    model={model}
                    onCancel={() => cancelSpeechMutation.mutate(model.id)}
                    onDownload={() => handleSpeechDownloadClick(model)}
                    onSelect={() => handleSpeechSelect(model.id)}
                    pendingAction={speechActionState.getRowPendingAction(
                      model.id,
                      speechQuery.data,
                    )}
                    rowKey={rowKey}
                  />
                );
              })}
            </div>
          </section>

          {showTtsSection ? (
            <section className="space-y-2">
              <h3 className="px-1 text-xs font-medium text-muted-foreground">
                {t(vs.speakingHeading)}
              </h3>
              <div
                aria-label={t(vs.ttsModelLabel)}
                className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xs"
                role="radiogroup"
              >
                {ttsModels.map((model) => {
                  const isReady =
                    model.state === "idle" || model.state === "loaded";
                  const isChecked =
                    isReady &&
                    (activatedTtsId === model.id ||
                      (activatedTtsId === null &&
                        settings.tts_engine === "local" &&
                        selectedTts?.id === model.id));
                  const rowKey = voiceModelRowKey(computerId, model.id);
                  return (
                    <QuickSetupModelRow
                      attributes={{ "data-quick-tts-model": model.id }}
                      checked={isChecked}
                      enablingId={enablingTtsId}
                      isActivating={
                        activateTts.isPending && enablingTtsId === model.id
                      }
                      key={rowKey}
                      label={ttsLabels.get(model.id) ?? model.name}
                      model={model}
                      onCancel={() => cancelTtsMutation.mutate(model.id)}
                      onDownload={() => handleTtsDownloadClick(model)}
                      onSelect={() => handleTtsSelect(model)}
                      pendingAction={ttsActionState.getRowPendingAction(
                        model.id,
                        ttsQuery.data,
                      )}
                      rowKey={rowKey}
                    />
                  );
                })}
              </div>
            </section>
          ) : null}
        </div>
      )}

      <div className="flex items-center justify-between gap-3 pt-1">
        {inRouter ? (
          <Link
            className="text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground"
            onClick={onClose}
            to={`/t/${tenantId}/settings/voice`}
          >
            {t(vs.openVoiceSettings)}
          </Link>
        ) : (
          <a
            className="text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground"
            href={`/t/${tenantId}/settings/voice`}
            onClick={onClose}
          >
            {t(vs.openVoiceSettings)}
          </a>
        )}
        {showTtsSection && speechReadyForDictation && effectivePolicy ? (
          <Button
            onClick={() => finishSetup(effectivePolicy)}
            size="compact"
            tone="secondary"
          >
            {t(vs.quickSetupStartDictation)}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function QuickSetupModelRow({
  attributes,
  checked,
  enablingId,
  isActivating,
  label,
  model,
  onCancel,
  onDownload,
  onSelect,
  pendingAction,
  rowKey,
}: {
  readonly attributes: Readonly<Record<`data-${string}`, string>>;
  readonly checked: boolean;
  readonly enablingId: string | null;
  readonly isActivating: boolean;
  readonly label: string;
  readonly model: QuickSetupModelItem;
  readonly onCancel: () => void;
  readonly onDownload: () => void;
  readonly onSelect: () => void;
  readonly pendingAction?: "download" | "cancel";
  readonly rowKey: string;
}) {
  const t = useT();
  const { download } = useSteadyModelDownload(
    rowKey,
    model.state,
    model.download,
  );

  const isDownloading =
    model.state === "downloading" || pendingAction === "download";
  const isReady = model.state === "idle" || model.state === "loaded";
  const isCancelling = pendingAction === "cancel";
  const isFailed =
    model.state === "failed" &&
    pendingAction !== "download" &&
    !isCancelling &&
    enablingId !== model.id;
  const isVerifying = download?.step === "verify";
  const percent = formatSpeechDownloadPercent(download);
  const showingDownloadDetail = !isCancelling && !isActivating && isDownloading;
  const busyDetail = isCancelling ? (
    t(vs.endingCancel)
  ) : isActivating ? (
    t(vs.quickSetupEnabling)
  ) : isDownloading ? (
    <ModelDownloadingDetail percent={download ? percent : undefined} />
  ) : model.state === "loading" ? (
    t(vs.statusLoading)
  ) : undefined;
  const failedDetail = isFailed ? t(vs.statusFailed) : undefined;

  return (
    <ModelChoiceRow
      action={
        isDownloading || isCancelling ? (
          <Button
            aria-label={`${t(vs.actionCancel)} ${label}`}
            disabled={isCancelling}
            loading={isCancelling}
            onClick={onCancel}
            size="compact"
            tone="secondary"
          >
            {t(vs.actionCancel)}
          </Button>
        ) : isReady ? (
          !checked ? (
            <Button
              disabled={Boolean(enablingId)}
              loading={isActivating}
              onClick={onSelect}
              size="compact"
              tone="primary"
            >
              {isActivating
                ? t(vs.quickSetupEnabling)
                : t(vs.quickSetupUseModel)}
            </Button>
          ) : undefined
        ) : isFailed ? (
          <Button
            aria-label={`${t(vs.actionRetry)} ${label}`}
            disabled={Boolean(enablingId)}
            onClick={onDownload}
            size="compact"
            tone="secondary"
          >
            {t(vs.actionRetry)}
          </Button>
        ) : (
          <Button
            aria-label={`${t(vs.actionDownload)} ${label}`}
            disabled={Boolean(enablingId)}
            onClick={onDownload}
            size="compact"
            tone="subtle"
          >
            <Icon icon={Download01Icon} size={13} />
            <span>{t(vs.actionDownload)}</span>
          </Button>
        )
      }
      alert={isFailed ? (model.error?.message ?? undefined) : undefined}
      attributes={attributes}
      checked={checked}
      danger={isFailed}
      detail={busyDetail ?? failedDetail ?? voiceModelSummary(model, t)}
      detailDot={showingDownloadDetail ? "bg-app-info" : undefined}
      detailTone={busyDetail ? "busy" : failedDetail ? "danger" : "muted"}
      label={label}
      onSelect={onSelect}
      progress={
        isDownloading ? (
          <ModelDownloadProgress
            announcement={formatDownloadLiveAnnouncement({
              displayName: label,
              download,
              isDownloading,
              progressPercent: percent,
              statusDownloadingText: t(localModelsMessages.statusDownloading),
            })}
            label={t(vs.downloadProgressLabel, { name: label })}
            percent={percent}
            verifying={isVerifying}
          />
        ) : undefined
      }
      selectable={isReady && !enablingId}
    />
  );
}
