import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  InformationCircleIcon,
  LinkSquare02Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { Hint } from "@/features/local-computer/computer-hint";
import { SpeechModelBrandIcon } from "@/features/local-models/local-model-brand-icon";
import {
  MetaItem,
  SpecTile,
} from "@/features/local-models/local-model-details";
import { useVoiceMediaPolicy } from "@/features/rooms/voice-control/use-voice-media-policy";
import { SaveDiagnosticsButton } from "@/features/settings/save-diagnostics-button";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechActionRequest,
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechRuntime,
  TeamHubLocalSpeechView,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  activateLocalSpeechModel,
  actOnLocalComputerSpeech,
  DEFAULT_VOICE_SETTINGS,
  localSpeechActionMutationKey,
  localSpeechQueryKey,
  localSpeechQueryOptions,
  refreshLocalComputerSpeech,
  refreshVoiceMediaPolicy,
  updateVoiceSettings,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "./voice-settings-queries";
import {
  fallbackReasonCopy,
  formatLicenseDisplayName,
  formatSpeechDownloadPercent,
  formatSpeechDownloadStats,
  formatSpeechSize,
  isGpuDevice,
  requiresLicenseDisclosure,
  speechActionErrorCopy,
  speechModelDescription,
  speechModelDetailsMeta,
  speechModelDisplayName,
  speechUnavailableMessage,
} from "./voice-speech-copy";

export interface VoiceLocalModelsSectionProps {
  /** Compact mode for Settings → Models (adds Voice settings link). */
  compact?: boolean;
  computerId?: string;
  computerName?: string;
  computerOffline?: boolean;
  /** Optional custom heading label in compact mode. */
  heading?: string;
  /** Heading element level in compact mode; defaults to h2. */
  headingLevel?: "h2" | "h3";
  /** Hide the built-in refresh button when the parent renders one in its heading. */
  hideRefreshButton?: boolean;
  /** Optional row placed at the top of the same unified model list card. */
  leadingRow?: ReactNode;
  onSwitchToCloud?: () => void;
  tenantId: string;
  /** Optional row placed at the bottom of the same unified model list card. */
  trailingRow?: ReactNode;
}

const activeDownloadPollMs = 1_500;
// A Computer that accepted an action but never reports its effect stops
// holding the row's pending state after this long.
const unreportedActionLimitMs = 60_000;

function speechRowKey(computerId: string, modelId: string): string {
  return `${computerId}\0${modelId}`;
}

interface PendingSpeechAction {
  action: TeamHubLocalSpeechActionRequest["action"] | "use";
  seq: number;
}

/**
 * A library action TeamHub accepted, with the snapshot shown when it was
 * requested. Until the Computer reports a newer snapshot or the model's state
 * moves, the list cannot show the action's effect, so the row keeps the
 * action's pending state and the list polls instead of waiting for a realtime
 * hint, which a hidden or reconnecting page never receives. The state check
 * covers a report that lands within the same observed_at second. A download
 * waits for the model itself to move: the Computer may report snapshots
 * before its download job starts, and those must not flip the row back to
 * Not downloaded.
 */
interface AcceptedSpeechAction {
  action: TeamHubLocalSpeechActionRequest["action"];
  computerId: string;
  expiresAt: number;
  modelId: string;
  requestedFrom: RequestedSpeechSnapshot;
  seq: number;
  /** The Computer missed the answer deadline; say so if nothing moves. */
  unconfirmed?: boolean;
}

interface RequestedSpeechSnapshot {
  modelError: string | undefined;
  modelState: TeamHubLocalSpeechModel["state"] | undefined;
  observedAt: string | undefined;
}

interface LocalSpeechActionVariables {
  clearSelectedModelOnSuccess?: boolean;
  computerId: string;
  request: TeamHubLocalSpeechActionRequest;
}

interface LocalSpeechActionContext {
  requestedFrom: RequestedSpeechSnapshot;
  seq?: number;
}

interface UseLocalSpeechModelVariables {
  computerId: string;
  model: TeamHubLocalSpeechModel;
}

interface UseLocalSpeechModelContext {
  seq: number;
}

interface ScopedSpeechModelTarget {
  computerId: string;
  model: TeamHubLocalSpeechModel;
}

function requestedSpeechSnapshot(
  view: TeamHubLocalSpeechView | undefined,
  modelId: string | undefined,
): RequestedSpeechSnapshot {
  const model = view?.models.find((item) => item.id === modelId);
  return {
    modelError: model?.error?.message,
    modelState: model?.state,
    observedAt: view?.observed_at,
  };
}

function isUnreportedSpeechAction(
  accepted: AcceptedSpeechAction,
  view: TeamHubLocalSpeechView | undefined,
) {
  const now = requestedSpeechSnapshot(view, accepted.modelId);
  const unmoved =
    now.modelState === accepted.requestedFrom.modelState &&
    now.modelError === accepted.requestedFrom.modelError;
  if (accepted.action === "download") return unmoved;
  return unmoved && now.observedAt === accepted.requestedFrom.observedAt;
}

/** Every row on the current Computer still waiting for its action's effect. */
function unreportedSpeechActions(
  acceptedByModel: Record<string, AcceptedSpeechAction>,
  computerId: string | undefined,
  view: TeamHubLocalSpeechView | undefined,
): AcceptedSpeechAction[] {
  if (!computerId) return [];
  return Object.values(acceptedByModel).filter(
    (accepted) =>
      accepted.computerId === computerId &&
      isUnreportedSpeechAction(accepted, view),
  );
}

/**
 * Shared local speech model library mounted in both Settings → Voice and
 * Settings → Models → Voice. Reads and mutates the same TanStack Query cache
 * so download progress, active model, and GPU/CPU runtime state stay synced.
 */
export function VoiceLocalModelsSection({
  compact = false,
  computerId,
  computerName,
  computerOffline = false,
  heading,
  headingLevel = "h2",
  hideRefreshButton = false,
  leadingRow,
  onSwitchToCloud,
  tenantId,
  trailingRow,
}: VoiceLocalModelsSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const policy = useVoiceMediaPolicy(tenantId, true);

  const [actionErrorByComputer, setActionErrorByComputer] = useState<
    Record<string, string>
  >({});
  const [deleteTarget, setDeleteTarget] =
    useState<ScopedSpeechModelTarget | null>(null);
  const [licenseTarget, setLicenseTarget] =
    useState<ScopedSpeechModelTarget | null>(null);
  const [dialogComputerId, setDialogComputerId] = useState(computerId);
  if (dialogComputerId !== computerId) {
    setDialogComputerId(computerId);
    if (deleteTarget !== null) setDeleteTarget(null);
    if (licenseTarget !== null) setLicenseTarget(null);
  }
  // Keyed by Computer and model so one row settling or switching Computers
  // never clears or bleeds another row's pending or unreported state.
  const [pendingByModel, setPendingByModel] = useState<
    Record<string, PendingSpeechAction>
  >({});
  const [acceptedByModel, setAcceptedByModel] = useState<
    Record<string, AcceptedSpeechAction>
  >({});
  const [refreshingByComputer, setRefreshingByComputer] = useState<
    Record<string, number>
  >({});
  // Monotonic per-row mutation sequence so out-of-order responses from an
  // earlier action never overwrite or error a newer action on the same row.
  const latestRowSeqRef = useRef<Map<string, number>>(new Map());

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

  function nextRowSeq(rowKey: string): number {
    const seq = (latestRowSeqRef.current.get(rowKey) ?? 0) + 1;
    latestRowSeqRef.current.set(rowKey, seq);
    return seq;
  }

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

  const settingsQuery = useQuery(voiceSettingsQueryOptions(client, tenantId));
  const settings: TeamHubVoiceSettings =
    settingsQuery.data ?? DEFAULT_VOICE_SETTINGS;

  const speechQuery = useQuery({
    ...localSpeechQueryOptions(client, tenantId, computerId ?? ""),
    enabled: Boolean(computerId),
    refetchInterval: (query) => {
      if (
        unreportedSpeechActions(acceptedByModel, computerId, query.state.data)
          .length
      ) {
        return activeDownloadPollMs;
      }
      const models = query.state.data?.models;
      if (
        models?.some(
          (model) => model.state === "downloading" || model.state === "loading",
        )
      ) {
        return activeDownloadPollMs;
      }
      return false;
    },
  });

  const view = speechQuery.data;
  const unreportedActions = unreportedSpeechActions(
    acceptedByModel,
    computerId,
    view,
  );

  // Track the earliest per-row deadline with a single timer so accepting a
  // later row never extends an earlier row's window.
  useEffect(() => {
    const entries = Object.values(acceptedByModel);
    if (!entries.length) return;
    const nextExpiry = Math.min(...entries.map((entry) => entry.expiresAt));
    const timer = setTimeout(
      () => {
        const cutoff = Math.max(Date.now(), nextExpiry);
        const expired = entries.filter((entry) => entry.expiresAt <= cutoff);
        setAcceptedByModel((current) => {
          let changed = false;
          let next = current;
          for (const entry of expired) {
            const key = speechRowKey(entry.computerId, entry.modelId);
            if (current[key] !== entry) continue;
            if (!changed) {
              next = { ...current };
              changed = true;
            }
            delete next[key];
          }
          return changed ? next : current;
        });
        if (!computerId) return;
        const activeUnconfirmed = expired.filter(
          (entry) =>
            entry.unconfirmed &&
            entry.computerId === computerId &&
            latestRowSeqRef.current.get(
              speechRowKey(entry.computerId, entry.modelId),
            ) === entry.seq,
        );
        if (!activeUnconfirmed.length) return;
        // Only inspect the actively polled Computer's cache; an inactive
        // Computer's cache is frozen while viewing another Computer.
        const latest = queryClient.getQueryData<TeamHubLocalSpeechView>(
          localSpeechQueryKey(tenantId, computerId),
        );
        const hasUnconfirmed = activeUnconfirmed.some((entry) =>
          isUnreportedSpeechAction(entry, latest),
        );
        if (hasUnconfirmed) {
          const message = speechActionErrorCopy(
            "LOCAL_SPEECH_ACTION_UNCONFIRMED",
            t,
          );
          setActionErrorByComputer((current) =>
            current[computerId] === message
              ? current
              : { ...current, [computerId]: message },
          );
        }
      },
      Math.max(0, nextExpiry - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [acceptedByModel, computerId, queryClient, t, tenantId]);
  const resolvedComputerName =
    computerName ?? view?.computer.display_name ?? "";
  const isOffline =
    computerOffline || (view ? view.computer.status === "offline" : false);
  const canAct = Boolean(computerId && view?.viewer_is_owner && !isOffline);

  const actionMutation = useMutation<
    unknown,
    Error,
    LocalSpeechActionVariables,
    LocalSpeechActionContext
  >({
    mutationFn: async ({ computerId: targetComputerId, request }) => {
      if (!targetComputerId) throw new Error("No computer selected");
      return actOnLocalComputerSpeech(
        client,
        tenantId,
        targetComputerId,
        request,
      );
    },
    mutationKey: localSpeechActionMutationKey(tenantId, computerId ?? ""),
    onError: (error, { computerId: targetComputerId, request }, context) => {
      if (request.model_id) {
        const rowKey = speechRowKey(targetComputerId, request.model_id);
        if (latestRowSeqRef.current.get(rowKey) !== context?.seq) return;
      }
      const code = error instanceof TeamHubError ? error.code : undefined;
      const seq = context?.seq;
      if (
        code === "LOCAL_SPEECH_ACTION_UNCONFIRMED" &&
        request.model_id &&
        context &&
        seq !== undefined &&
        (request.action === "download" || request.action === "load")
      ) {
        // A slow kit start misses the answer deadline but keeps running, so
        // the row waits for the Computer's snapshot like an accepted action.
        const modelId = request.model_id;
        const rowKey = speechRowKey(targetComputerId, modelId);
        setAcceptedByModel((accepted) => ({
          ...accepted,
          [rowKey]: {
            action: request.action,
            computerId: targetComputerId,
            expiresAt: Date.now() + unreportedActionLimitMs,
            modelId,
            requestedFrom: context.requestedFrom,
            seq,
            unconfirmed: true,
          },
        }));
        return;
      }
      setComputerActionError(targetComputerId, speechActionErrorCopy(code, t));
    },
    onMutate: ({ computerId: targetComputerId, request }) => {
      clearComputerActionError(targetComputerId);
      let seq: number | undefined;
      if (request.model_id) {
        const rowKey = speechRowKey(targetComputerId, request.model_id);
        const nextSeq = nextRowSeq(rowKey);
        seq = nextSeq;
        setPendingByModel((pending) => ({
          ...pending,
          [rowKey]: { action: request.action, seq: nextSeq },
        }));
      }
      const targetView = queryClient.getQueryData<TeamHubLocalSpeechView>(
        localSpeechQueryKey(tenantId, targetComputerId),
      );
      return {
        requestedFrom: requestedSpeechSnapshot(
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
        const modelId = request.model_id;
        const rowKey = speechRowKey(targetComputerId, modelId);
        const seq = context.seq;
        if (seq !== undefined && latestRowSeqRef.current.get(rowKey) === seq) {
          setAcceptedByModel((accepted) => ({
            ...accepted,
            [rowKey]: {
              action: request.action,
              computerId: targetComputerId,
              expiresAt: Date.now() + unreportedActionLimitMs,
              modelId,
              requestedFrom: context.requestedFrom,
              seq,
            },
          }));
        }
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
          (!latestSettings.local_model_id ||
            latestSettings.local_model_id === request.model_id);
        if (stillTargetsRemovedModel) {
          void updateVoiceSettings(client, tenantId, {
            local_model_id: "",
            ...(latestSettings.speech_provider === "local"
              ? { speech_provider: "auto" }
              : {}),
          })
            .then((updated) => {
              queryClient.setQueryData(
                voiceSettingsQueryKey(tenantId),
                updated,
              );
              return refreshVoiceMediaPolicy(client, tenantId);
            })
            .catch(() => undefined);
        }
      }
    },
    onSettled: (
      _accepted,
      _error,
      { computerId: targetComputerId, request },
      context,
    ) => {
      if (request.model_id) {
        const rowKey = speechRowKey(targetComputerId, request.model_id);
        setPendingByModel((pending) => {
          if (pending[rowKey]?.seq !== context?.seq) return pending;
          const { [rowKey]: _settled, ...rest } = pending;
          return rest;
        });
      }
      if (targetComputerId) {
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, targetComputerId),
        });
      }
      void refreshVoiceMediaPolicy(client, tenantId);
    },
  });

  const useModelMutation = useMutation<
    Awaited<ReturnType<typeof activateLocalSpeechModel>>,
    Error,
    UseLocalSpeechModelVariables,
    UseLocalSpeechModelContext
  >({
    mutationFn: async ({ computerId: targetComputerId, model }) => {
      if (!targetComputerId) throw new Error("No computer selected");
      return activateLocalSpeechModel(
        client,
        tenantId,
        targetComputerId,
        model.id,
        queryClient,
      );
    },
    onError: (error, { computerId: targetComputerId, model }, context) => {
      const rowKey = speechRowKey(targetComputerId, model.id);
      if (latestRowSeqRef.current.get(rowKey) !== context?.seq) return;
      const code = error instanceof TeamHubError ? error.code : undefined;
      setComputerActionError(
        targetComputerId,
        code ? speechActionErrorCopy(code, t) : t(m.errorSettingsSave),
      );
    },
    onMutate: ({ computerId: targetComputerId, model }) => {
      clearComputerActionError(targetComputerId);
      const rowKey = speechRowKey(targetComputerId, model.id);
      const seq = nextRowSeq(rowKey);
      setPendingByModel((pending) => ({
        ...pending,
        [rowKey]: { action: "use", seq },
      }));
      return { seq };
    },
    onSettled: (
      _accepted,
      _error,
      { computerId: targetComputerId, model },
      context,
    ) => {
      const rowKey = speechRowKey(targetComputerId, model.id);
      setPendingByModel((pending) => {
        if (pending[rowKey]?.seq !== context?.seq) return pending;
        const { [rowKey]: _settled, ...rest } = pending;
        return rest;
      });
      void queryClient.invalidateQueries({
        queryKey: voiceSettingsQueryKey(tenantId),
      });
      if (targetComputerId) {
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, targetComputerId),
        });
      }
    },
  });

  const refreshMutation = useMutation<unknown, Error, string>({
    mutationFn: async (targetComputerId) => {
      if (!targetComputerId) throw new Error("No computer selected");
      return refreshLocalComputerSpeech(client, tenantId, targetComputerId);
    },
    onError: (error, targetComputerId) => {
      const code = error instanceof TeamHubError ? error.code : undefined;
      setComputerActionError(targetComputerId, speechActionErrorCopy(code, t));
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
          const remaining = (current[targetComputerId] ?? 0) - 1;
          if (remaining > 0) {
            return { ...current, [targetComputerId]: remaining };
          }
          if (!(targetComputerId in current)) return current;
          const { [targetComputerId]: _done, ...rest } = current;
          return rest;
        });
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, targetComputerId),
        });
      }
    },
  });
  const isRefreshing = Boolean(
    computerId && (refreshingByComputer[computerId] ?? 0) > 0,
  );

  function startDownload(
    targetComputerId: string,
    model: TeamHubLocalSpeechModel,
  ) {
    actionMutation.mutate({
      computerId: targetComputerId,
      request: {
        action: "download",
        include_gpu_engine: settings.use_gpu && model.gpu_supported,
        model_id: model.id,
      },
    });
  }

  function handleDownload(model: TeamHubLocalSpeechModel) {
    if (!computerId) return;
    if (requiresLicenseDisclosure(model) && model.state === "absent") {
      setLicenseTarget({ computerId, model });
      return;
    }
    startDownload(computerId, model);
  }

  function handleConfirmLicenseDownload() {
    if (!activeLicenseTarget) return;
    const { computerId: targetComputerId, model: target } = activeLicenseTarget;
    setLicenseTarget(null);
    startDownload(targetComputerId, target);
  }

  function handleCancel(model: TeamHubLocalSpeechModel) {
    if (!computerId) return;
    actionMutation.mutate({
      computerId,
      request: { action: "cancel", model_id: model.id },
    });
  }

  function handleUse(model: TeamHubLocalSpeechModel) {
    if (!computerId) return;
    useModelMutation.mutate({ computerId, model });
  }

  function handleRetryLoad(model: TeamHubLocalSpeechModel) {
    if (!computerId) return;
    actionMutation.mutate({
      computerId,
      request: { action: "load", model_id: model.id },
    });
  }

  function handleConfirmDelete() {
    if (!activeDeleteTarget) return;
    const { computerId: targetComputerId, model: target } = activeDeleteTarget;
    setDeleteTarget(null);
    const matchesConfiguredComputer =
      !settings.local_computer_id ||
      settings.local_computer_id === targetComputerId;
    const removingSelectedModel =
      matchesConfiguredComputer &&
      (settings.local_model_id === target.id ||
        (!settings.local_model_id && target.active));
    actionMutation.mutate({
      clearSelectedModelOnSuccess: removingSelectedModel,
      computerId: targetComputerId,
      request: { action: "remove", model_id: target.id },
    });
  }

  const runtime = view?.runtime;
  // INT8 CPU-only models run on CPU by design; only surface actual GPU fallback warnings.
  const showFallbackNotice = Boolean(
    view?.available &&
    runtime?.fallback_reason &&
    runtime.fallback_reason !== "cpu_optimal_for_int8" &&
    (settings.use_gpu || runtime.requested_device === "gpu"),
  );

  // Local models are only considered active in Linger when the user selected
  // local speech (or auto has actually resolved to local), never while cloud
  // Soniox is still the active provider.
  const localProviderActive =
    settings.speech_provider === "local" ||
    (settings.speech_provider === "auto" &&
      (Boolean(settings.local_model_id) ||
        policy?.active_speech_provider === "local"));
  const selectedForLocal =
    localProviderActive &&
    (!settings.local_computer_id || settings.local_computer_id === computerId);

  // The runtime reports error when the selected model's engine could not
  // start or keeps crashing. The Computer copies the detail onto that model.
  const runtimeFailed = Boolean(view?.available && runtime?.state === "error");
  const failedModelId = runtimeFailed
    ? (runtime?.active_model ??
      view?.config?.model_id ??
      settings.local_model_id ??
      undefined)
    : undefined;
  const failedModel = view?.models.find((model) => model.id === failedModelId);
  const alternativeModel = runtimeFailed
    ? view?.models.find(
        (model) => model.id !== failedModelId && model.state === "idle",
      )
    : undefined;

  const compactHeadingText = heading ?? t(m.speechModelHeading);
  const compactHeader = compact ? (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        {headingLevel === "h3" ? (
          <h3 className="px-1 text-xs font-medium text-muted-foreground">
            {compactHeadingText}
          </h3>
        ) : (
          <h2 className="text-sm font-medium text-foreground">
            {compactHeadingText}
          </h2>
        )}
        {view?.available && runtime ? (
          <RuntimeDevicePill runtime={runtime} />
        ) : null}
      </div>
      <Link
        className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        to={`/t/${tenantId}/settings/voice`}
      >
        {t(m.voiceSettingsLink)}
        <Icon icon={ArrowRight01Icon} size={14} />
      </Link>
    </div>
  ) : null;

  const fallbackCloudCard =
    leadingRow || trailingRow ? (
      <div className="divide-y divide-border/50 overflow-hidden rounded-2xl bg-card shadow-sm">
        {leadingRow}
        {trailingRow}
      </div>
    ) : null;

  if (!computerId) {
    return (
      <div className="space-y-3">
        {compactHeader}
        {fallbackCloudCard}
        <UnavailableCard
          onSwitchToCloud={onSwitchToCloud}
          tenantId={tenantId}
          title={t(m.unavailableNoComputerTitle)}
        >
          <RichMessage
            message={m.unavailableNoComputerBody}
            tags={{
              link: (text: ReactNode) => (
                <ComputersSettingsLink tenantId={tenantId}>
                  {text}
                </ComputersSettingsLink>
              ),
            }}
          />
        </UnavailableCard>
      </div>
    );
  }

  if (speechQuery.isLoading && !view) {
    return (
      <div className="space-y-3">
        {compactHeader}
        {fallbackCloudCard}
        <div
          aria-busy="true"
          className="space-y-2.5 rounded-xl border border-border bg-card p-4"
          role="status"
        >
          <Skeleton className="h-5 w-44" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      </div>
    );
  }

  if (speechQuery.isError && !view) {
    const errorCode =
      speechQuery.error instanceof TeamHubError
        ? speechQuery.error.code
        : undefined;
    return (
      <div className="space-y-3">
        {compactHeader}
        {fallbackCloudCard}
        <UnavailableCard
          actions={
            <Button onClick={() => void speechQuery.refetch()} size="compact">
              {t(commonMessages.tryAgain)}
            </Button>
          }
          onSwitchToCloud={onSwitchToCloud}
          tenantId={tenantId}
          title={t(m.loadFailedTitle)}
        >
          {speechActionErrorCopy(errorCode, t)}
        </UnavailableCard>
      </div>
    );
  }

  if (isOffline && (!view || !view.available || view.models.length === 0)) {
    return (
      <div className="space-y-3">
        {compactHeader}
        {fallbackCloudCard}
        <UnavailableCard
          onSwitchToCloud={onSwitchToCloud}
          tenantId={tenantId}
          title={t(m.unavailableOfflineTitle, {
            name: resolvedComputerName || t(m.tabLocal),
          })}
        >
          <RichMessage
            message={m.unavailableOfflineBody}
            tags={{
              link: (text: ReactNode) => (
                <ComputersSettingsLink tenantId={tenantId}>
                  {text}
                </ComputersSettingsLink>
              ),
            }}
            values={{ name: resolvedComputerName || t(m.tabLocal) }}
          />
        </UnavailableCard>
      </div>
    );
  }

  if (view && !view.available) {
    const message = speechUnavailableMessage(view.reason?.code);
    return (
      <div className="space-y-3">
        {compactHeader}
        {fallbackCloudCard}
        <UnavailableCard
          actions={
            canAct ? (
              <Button
                loading={isRefreshing}
                onClick={() => refreshMutation.mutate(computerId)}
                size="compact"
              >
                {isRefreshing ? null : <Icon icon={RefreshIcon} size={14} />}
                {t(m.actionRefresh)}
              </Button>
            ) : null
          }
          onSwitchToCloud={onSwitchToCloud}
          tenantId={tenantId}
          title={t(m.speechModelHeading)}
        >
          <RichMessage
            message={message}
            tags={{
              link: (text: ReactNode) => (
                <ComputersSettingsLink tenantId={tenantId}>
                  {text}
                </ComputersSettingsLink>
              ),
            }}
          />
        </UnavailableCard>
      </div>
    );
  }

  const models = view?.models ?? [];
  const showTopBar = Boolean(
    !compact &&
    view?.available &&
    (runtime?.state === "error" ||
      runtime?.state === "loading" ||
      isOffline ||
      (canAct && !hideRefreshButton)),
  );

  return (
    <div className="space-y-3">
      {compactHeader}

      {showTopBar ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {runtime ? <RuntimeDevicePill runtime={runtime} /> : null}
            {isOffline ? (
              <StatusPill tone="warning">
                {t(m.unavailableOfflineTitle, { name: resolvedComputerName })}
              </StatusPill>
            ) : null}
          </div>
          {canAct && !hideRefreshButton ? (
            <Button
              loading={isRefreshing}
              onClick={() => refreshMutation.mutate(computerId)}
              size="compact"
              tone="ghost"
            >
              {isRefreshing ? null : <Icon icon={RefreshIcon} size={14} />}
              {t(m.actionRefresh)}
            </Button>
          ) : null}
        </div>
      ) : null}

      {isOffline && view?.models.length ? (
        <FormFeedback tone="warning">
          <RichMessage
            message={m.unavailableOfflineBody}
            tags={{
              link: (text: ReactNode) => (
                <ComputersSettingsLink tenantId={tenantId}>
                  {text}
                </ComputersSettingsLink>
              ),
            }}
            values={{ name: resolvedComputerName || t(m.tabLocal) }}
          />
        </FormFeedback>
      ) : null}

      {view && !view.viewer_is_owner ? (
        <FormFeedback tone="info">{t(m.unavailableReadOnly)}</FormFeedback>
      ) : null}

      {showFallbackNotice && runtime?.fallback_reason ? (
        <FormFeedback tone="warning">
          {fallbackReasonCopy(runtime.fallback_reason, t)}
        </FormFeedback>
      ) : null}

      {actionError ? (
        <FormFeedback tone="danger">{actionError}</FormFeedback>
      ) : null}

      {runtimeFailed ? (
        <RuntimeFailureCard
          alternative={canAct ? alternativeModel : undefined}
          canAct={canAct}
          model={failedModel}
          onRetry={failedModel ? () => handleRetryLoad(failedModel) : undefined}
          onSwitchToCloud={onSwitchToCloud}
          onUse={handleUse}
          retrying={
            failedModel !== undefined &&
            (pendingByModel[speechRowKey(computerId, failedModel.id)]
              ?.action === "load" ||
              unreportedActions.some(
                (accepted) =>
                  accepted.modelId === failedModel.id &&
                  accepted.action === "load",
              ))
          }
        />
      ) : null}

      <div className="divide-y divide-border/50 overflow-hidden rounded-2xl bg-card shadow-sm">
        {leadingRow}
        {models.map((model) => {
          const downloaded =
            model.state === "idle" ||
            model.state === "loading" ||
            model.state === "loaded";
          const isSelected =
            selectedForLocal &&
            downloaded &&
            (settings.local_model_id !== null &&
            settings.local_model_id !== undefined
              ? settings.local_model_id === model.id
              : model.active);
          const pendingAction =
            pendingByModel[speechRowKey(computerId, model.id)]?.action ??
            unreportedActions.find((accepted) => accepted.modelId === model.id)
              ?.action;
          return (
            <SpeechModelRow
              canAct={canAct}
              isSelected={isSelected}
              key={speechRowKey(computerId, model.id)}
              loadFailed={runtimeFailed && model.id === failedModelId}
              model={model}
              onCancel={() => handleCancel(model)}
              onDelete={() => setDeleteTarget({ computerId, model })}
              onDownload={() => handleDownload(model)}
              onUse={() => handleUse(model)}
              pendingAction={pendingAction}
              runtime={runtime}
            />
          );
        })}
        {trailingRow}
      </div>

      {activeLicenseTarget ? (
        <ModalDialog
          closeOnBackdrop
          footer={
            <div className="flex justify-end gap-2">
              <Button
                onClick={() => setLicenseTarget(null)}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                onClick={handleConfirmLicenseDownload}
                size="compact"
                tone="primary"
              >
                {t(m.licenseDialogConfirm)}
              </Button>
            </div>
          }
          onClose={() => setLicenseTarget(null)}
          size="sm"
          title={t(m.licenseDialogTitle)}
        >
          <div className="space-y-3 px-5 py-4 text-sm text-muted-foreground">
            <p>
              {t(m.licenseDialogBody, {
                license: formatLicenseDisplayName(
                  activeLicenseTarget.model.license,
                ),
                name: speechModelDisplayName(activeLicenseTarget.model.name),
              })}
            </p>
            <a
              className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground underline underline-offset-2 hover:text-app-info focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              href={activeLicenseTarget.model.license_url}
              rel="noopener noreferrer"
              target="_blank"
            >
              <span>
                {t(m.licenseDialogViewLink, {
                  license: formatLicenseDisplayName(
                    activeLicenseTarget.model.license,
                  ),
                })}
              </span>
              <Icon icon={LinkSquare02Icon} size={12} />
            </a>
          </div>
        </ModalDialog>
      ) : null}

      {activeDeleteTarget ? (
        <ModalDialog
          closeOnBackdrop
          footer={
            <div className="flex justify-end gap-2">
              <Button
                onClick={() => setDeleteTarget(null)}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                onClick={handleConfirmDelete}
                size="compact"
                tone="danger"
              >
                {t(m.deleteDialogConfirm)}
              </Button>
            </div>
          }
          onClose={() => setDeleteTarget(null)}
          size="sm"
          title={t(m.deleteDialogTitle)}
        >
          <p className="px-5 py-4 text-sm text-muted-foreground">
            {t(m.deleteDialogBody, {
              name: speechModelDisplayName(activeDeleteTarget.model.name),
              size: formatSpeechSize(
                activeDeleteTarget.model.disk_size_bytes,
                t,
              ),
            })}
          </p>
        </ModalDialog>
      ) : null}
    </div>
  );
}

function RuntimeDevicePill({
  runtime,
}: {
  runtime: TeamHubLocalSpeechRuntime;
}) {
  const t = useT();
  if (runtime.state === "error") {
    return <StatusPill tone="danger">{t(m.runtimeError)}</StatusPill>;
  }
  if (runtime.state === "loading") {
    return (
      <StatusPill tone="info">
        <span className="town-shimmer-text">{t(m.runtimeLoading)}</span>
      </StatusPill>
    );
  }
  return null;
}

function SpeechModelRow({
  canAct,
  isSelected,
  loadFailed = false,
  model,
  onCancel,
  onDelete,
  onDownload,
  onUse,
  pendingAction,
  runtime,
}: {
  canAct: boolean;
  isSelected: boolean;
  /** The runtime could not load this model; it is not in use. */
  loadFailed?: boolean;
  model: TeamHubLocalSpeechModel;
  onCancel: () => void;
  onDelete: () => void;
  onDownload: () => void;
  onUse: () => void;
  pendingAction?: TeamHubLocalSpeechActionRequest["action"] | "use";
  runtime?: TeamHubLocalSpeechRuntime;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [steady, setSteady] = useState<SteadyDownload | null>(null);
  const nextSteady = steadyDownload(steady, model);
  if (nextSteady !== steady) setSteady(nextSteady);
  const download: TeamHubLocalSpeechModel["download"] =
    model.download && nextSteady
      ? {
          ...model.download,
          bytes_per_second: nextSteady.bytesPerSecond,
          done_bytes: nextSteady.doneBytes,
          step: nextSteady.verifying ? "verify" : "download",
        }
      : model.download;

  const isDownloading =
    model.state === "downloading" || pendingAction === "download";
  const isLoading = model.state === "loading" && !loadFailed;
  const isLoaded = model.state === "loaded" && !loadFailed;
  const isIdle = model.state === "idle";
  const isFailed = model.state === "failed" && pendingAction !== "download";
  const isAbsent = model.state === "absent" && pendingAction !== "download";
  const isLoadFailed = loadFailed && !isDownloading && !isAbsent;
  const isInUse =
    !isLoadFailed && isSelected && (isIdle || isLoading || isLoaded);
  const isVerifying = download?.step === "verify";

  const needsDisclosure = requiresLicenseDisclosure(model);
  const licenseName = formatLicenseDisplayName(model.license);
  const displayName = speechModelDisplayName(model.name);
  const progressPercent = isVerifying
    ? 100
    : formatSpeechDownloadPercent(download);
  const sizeLabel = formatSpeechSize(model.disk_size_bytes, t);
  const description = speechModelDescription(model, t);
  const detailsMeta = speechModelDetailsMeta(model);
  const isOnComputer = isIdle || isLoading || isLoaded;
  const memoryBytes =
    model.vram_estimate_bytes > 0
      ? model.vram_estimate_bytes
      : model.ram_estimate_bytes;
  const languagesValue =
    model.language_count <= 10
      ? t(m.factLanguagesExact, { count: model.language_count })
      : t(m.modelLanguagesCount, { count: model.language_count });
  const languagesSubline =
    model.id === "sensevoice-small" || model.quality_rating === "fast-cjk"
      ? t(m.factLanguagesSensevoice)
      : model.id === "qwen3-asr-0.6b"
        ? t(m.factLanguagesQwen3Asr)
        : t(m.factLanguagesMultilingual);

  const deviceBadge =
    isInUse && runtime?.active_model === model.id && runtime.effective_device
      ? isGpuDevice(runtime.effective_device)
        ? t(m.badgeGpu)
        : t(m.badgeCpu)
      : isInUse && !model.gpu_supported
        ? t(m.badgeCpu)
        : null;

  const statusDotClass = isInUse
    ? "bg-app-success"
    : isDownloading || isLoading
      ? "bg-app-info"
      : isFailed || isLoadFailed
        ? "bg-app-danger"
        : isIdle || isLoaded
          ? "bg-muted-foreground/60"
          : undefined;

  const statusLabel =
    pendingAction === "cancel"
      ? t(m.endingCancel)
      : pendingAction === "remove"
        ? t(m.endingRemove)
        : isDownloading
          ? download
            ? formatSpeechDownloadStats(download, t)
            : t(m.statusDownloading)
          : isLoading
            ? t(m.statusLoading)
            : isLoadFailed
              ? t(m.statusLoadFailed)
              : isInUse
                ? t(m.statusInUse)
                : isIdle || isLoaded
                  ? t(m.statusDownloaded)
                  : isFailed
                    ? t(m.statusFailed)
                    : undefined;

  const rowClasses = cn(
    "overflow-hidden transition-colors duration-150 motion-reduce:transition-none has-[button:focus-visible]:bg-muted/35",
    isFailed || isLoadFailed
      ? "bg-[var(--app-status-danger-surface)]/30 hover:bg-[var(--app-status-danger-surface)]/45"
      : expanded
        ? "bg-muted/[0.14]"
        : "bg-card hover:bg-muted/30",
  );

  return (
    <article
      className={cn("@container", rowClasses)}
      data-speech-model={model.id}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3">
        <button
          aria-expanded={expanded}
          className="flex min-w-0 items-center gap-3 rounded-md text-left focus-visible:outline-none"
          onClick={() => setExpanded((value) => !value)}
          type="button"
        >
          <SpeechModelBrandIcon
            modelId={model.id}
            muted={isFailed || isLoadFailed}
          />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">
                {displayName}
              </span>
              <Hint align="start" floating placement="top" text={description}>
                <span
                  aria-hidden
                  className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground/50 transition-colors hover:text-muted-foreground"
                >
                  <Icon icon={InformationCircleIcon} size={13} />
                </span>
              </Hint>
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 text-xs leading-snug tabular-nums text-muted-foreground">
              {statusDotClass ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    statusDotClass,
                  )}
                />
              ) : null}
              {statusLabel ? (
                <span
                  className={cn(
                    isInUse && "font-medium text-app-success",
                    (isFailed || isLoadFailed) && "text-app-danger",
                    (isDownloading || isLoading) && "town-shimmer-text",
                  )}
                >
                  {statusLabel}
                </span>
              ) : null}
              {statusLabel ? <span>{"·"}</span> : null}
              <span>{sizeLabel}</span>
            </span>
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {isAbsent ? (
            <Button
              aria-label={`${t(m.actionDownload)} ${displayName}`}
              disabled={!canAct || pendingAction !== undefined}
              onClick={onDownload}
              size="compact"
              tone="subtle"
            >
              {t(m.actionDownload)}
            </Button>
          ) : null}

          {isDownloading ? (
            <Button
              aria-label={`${t(m.actionCancel)} ${displayName}`}
              disabled={!canAct || pendingAction === "cancel"}
              loading={pendingAction === "cancel"}
              onClick={onCancel}
              size="compact"
              tone="secondary"
            >
              {t(m.actionCancel)}
            </Button>
          ) : null}

          {(isIdle || isLoaded) && !isInUse && !isLoadFailed ? (
            <Button
              aria-label={`${t(m.actionUse)} ${displayName}`}
              disabled={!canAct || pendingAction !== undefined}
              loading={pendingAction === "use"}
              onClick={onUse}
              size="compact"
              tone="primary"
            >
              {t(m.actionUse)}
            </Button>
          ) : null}

          {isInUse && deviceBadge ? (
            <span className="inline-flex h-6 items-center rounded-full bg-muted/80 px-2 text-[11px] font-medium text-muted-foreground">
              {deviceBadge}
            </span>
          ) : null}

          {isFailed ? (
            <Button
              aria-label={`${t(m.actionRetry)} ${displayName}`}
              disabled={!canAct || pendingAction !== undefined}
              onClick={onDownload}
              size="compact"
              tone="secondary"
            >
              {t(m.actionRetry)}
            </Button>
          ) : null}

          <button
            aria-expanded={expanded}
            aria-label={displayName}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setExpanded((value) => !value)}
            type="button"
          >
            <Icon
              className={cn(
                "transition-transform duration-150",
                expanded ? "rotate-0" : "-rotate-90",
              )}
              icon={ArrowDown01Icon}
              size={14}
            />
          </button>
        </div>
      </div>

      {isDownloading ? (
        <div className="px-4 pb-3">
          <div
            aria-label={t(m.downloadProgressLabel, { name: displayName })}
            aria-valuemax={100}
            aria-valuemin={0}
            aria-valuenow={progressPercent}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
          >
            <div
              className={cn(
                "h-full rounded-full bg-app-info transition-[width] duration-200",
                isVerifying && "animate-pulse",
              )}
              data-download-step={download?.step}
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        </div>
      ) : null}

      {isFailed && model.error?.message ? (
        <div className="px-4 pb-3">
          <p className="text-xs text-app-danger" role="alert">
            {model.error.message}
          </p>
        </div>
      ) : null}

      <AutoHeight open={expanded}>
        <div className="border-t border-border/40 bg-muted/20 px-5 py-4">
          <div className="space-y-4">
            <div
              className={cn(
                "grid grid-cols-2 gap-x-6 gap-y-4",
                detailsMeta.parameters ? "@lg:grid-cols-4" : "@lg:grid-cols-3",
              )}
            >
              {detailsMeta.parameters ? (
                <SpecTile
                  label={t(m.factParameters)}
                  value={detailsMeta.parameters}
                />
              ) : null}
              <SpecTile
                label={t(m.factMemory)}
                subline={t(
                  model.gpu_supported ? m.factMemoryGpuOrCpu : m.factMemoryCpu,
                )}
                value={formatSpeechSize(memoryBytes, t)}
              />
              <SpecTile
                label={t(isOnComputer ? m.factOnDisk : m.factDownload)}
                subline={t(m.factDiskSpace)}
                value={sizeLabel}
              />
              <SpecTile
                label={t(m.factLanguages)}
                subline={languagesSubline}
                value={languagesValue}
              />
            </div>

            <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-t border-border/40 pt-3.5 @lg:grid-cols-4">
              {detailsMeta.publisher ? (
                <MetaItem
                  label={t(m.factPublisher)}
                  value={detailsMeta.publisher}
                />
              ) : null}
              <MetaItem label={t(m.factEngine)} value={model.engine} />
              <MetaItem
                label={t(m.factDevice)}
                value={t(
                  model.gpu_supported
                    ? m.factDeviceGpuOrCpu
                    : m.factDeviceCpuOnly,
                )}
              />
              <MetaItem
                label={t(m.factLicense)}
                subline={
                  needsDisclosure ? t(m.modelLicenseOptInNotice) : undefined
                }
                value={
                  <a
                    className="inline-flex max-w-full items-center gap-1 text-xs font-medium text-foreground/90 underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    href={model.license_url}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    <span className="truncate">{licenseName}</span>
                    <Icon
                      className="shrink-0 text-muted-foreground"
                      icon={LinkSquare02Icon}
                      size={11}
                    />
                  </a>
                }
                wrapSubline
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-border/40 pt-3 text-xs">
              <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2">
                {detailsMeta.sourceUrl && detailsMeta.sourceLabel ? (
                  <a
                    className="inline-flex max-w-full items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    href={detailsMeta.sourceUrl}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    <span className="truncate">{detailsMeta.sourceLabel}</span>
                    <Icon
                      className="shrink-0"
                      icon={LinkSquare02Icon}
                      size={12}
                    />
                  </a>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {detailsMeta.quant ? (
                  <code className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 font-mono text-[11px] font-medium text-muted-foreground">
                    {detailsMeta.quant}
                  </code>
                ) : null}
                <span className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 text-[11px] font-medium text-muted-foreground">
                  {t(m.capabilitySpeech)}
                </span>
              </div>
            </div>

            {canAct && (isIdle || isLoaded || isLoadFailed) ? (
              <div className="flex flex-wrap items-center gap-2 border-t border-border/40 pt-3">
                <Button
                  aria-label={`${t(m.actionRemoveFromComputer)} ${displayName}`}
                  data-voice-risk="never"
                  disabled={pendingAction !== undefined}
                  onClick={onDelete}
                  size="compact"
                  tone="danger"
                >
                  {t(m.actionRemoveFromComputer)}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </AutoHeight>
    </article>
  );
}

/**
 * What a downloading row last showed, so progress never runs backwards: the
 * kit restarts a file's byte count when it starts hashing it, and some kits
 * report those bytes as download progress.
 */
interface SteadyDownload {
  /** The last measured speed; a report between measurements carries 0. */
  bytesPerSecond: number;
  doneBytes: number;
  verifying: boolean;
}

function steadyDownload(
  previous: SteadyDownload | null,
  model: TeamHubLocalSpeechModel,
): SteadyDownload | null {
  const download = model.download;
  if (model.state !== "downloading" || !download) return null;
  const doneBytes = Math.max(previous?.doneBytes ?? 0, download.done_bytes);
  const verifying =
    download.step === "verify" ||
    Boolean(previous?.verifying && download.done_bytes < previous.doneBytes);
  const bytesPerSecond =
    download.bytes_per_second > 0
      ? download.bytes_per_second
      : (previous?.bytesPerSecond ?? 0);
  if (
    previous &&
    previous.doneBytes === doneBytes &&
    previous.verifying === verifying &&
    previous.bytesPerSecond === bytesPerSecond
  ) {
    return previous;
  }
  return { bytesPerSecond, doneBytes, verifying };
}

function RuntimeFailureCard({
  alternative,
  canAct,
  model,
  onRetry,
  onSwitchToCloud,
  onUse,
  retrying,
}: {
  alternative?: TeamHubLocalSpeechModel;
  canAct: boolean;
  model?: TeamHubLocalSpeechModel;
  onRetry?: () => void;
  onSwitchToCloud?: () => void;
  onUse: (model: TeamHubLocalSpeechModel) => void;
  retrying: boolean;
}) {
  const t = useT();
  const detail = model?.error?.message;
  return (
    <div
      className="rounded-xl border border-[var(--app-status-danger-border)] bg-card p-4"
      data-speech-runtime-error=""
      role="alert"
    >
      <p className="text-sm font-medium text-app-danger">
        {model
          ? t(m.runtimeFailedTitle, {
              name: speechModelDisplayName(model.name),
            })
          : t(m.runtimeFailedTitleUnnamed)}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        {t(m.runtimeFailedBody)}
      </p>
      {detail ? (
        // The detail is the engine's own error output, often a traceback;
        // it is for support, so it stays folded.
        <details className="mt-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
            {t(m.runtimeFailedDetails)}
          </summary>
          <p className="mt-1.5 max-h-48 overflow-auto font-mono text-[11px] break-words whitespace-pre-wrap">
            {detail}
          </p>
        </details>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {onRetry ? (
          <Button
            disabled={!canAct || retrying}
            loading={retrying}
            onClick={onRetry}
            size="compact"
            tone="primary"
          >
            {retrying ? null : <Icon icon={RefreshIcon} size={14} />}
            {t(commonMessages.tryAgain)}
          </Button>
        ) : null}
        {alternative ? (
          <Button
            disabled={retrying}
            onClick={() => onUse(alternative)}
            size="compact"
            tone="secondary"
          >
            {t(m.actionUseInstead, {
              name: speechModelDisplayName(alternative.name),
            })}
          </Button>
        ) : null}
        {onSwitchToCloud ? (
          <Button onClick={onSwitchToCloud} size="compact" tone="secondary">
            {t(m.actionSwitchToCloud)}
          </Button>
        ) : null}
        <SaveDiagnosticsButton className="" />
      </div>
    </div>
  );
}

function UnavailableCard({
  actions,
  children,
  onSwitchToCloud,
  tenantId,
  title,
}: {
  actions?: ReactNode;
  children: ReactNode;
  onSwitchToCloud?: () => void;
  tenantId: string;
  title: string;
}) {
  const t = useT();
  return (
    <div
      className="rounded-xl border border-border bg-card p-5"
      data-tenant-id={tenantId}
    >
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      <p className="mt-1.5 text-sm text-muted-foreground">{children}</p>
      {actions || onSwitchToCloud ? (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {onSwitchToCloud ? (
            <Button onClick={onSwitchToCloud} size="compact" tone="primary">
              {t(m.actionSwitchToCloud)}
            </Button>
          ) : null}
          {actions}
        </div>
      ) : null}
    </div>
  );
}

function ComputersSettingsLink({
  children,
  tenantId,
}: {
  children: ReactNode;
  tenantId: string;
}) {
  return (
    <Link
      className="font-medium text-foreground underline underline-offset-2 hover:text-app-info"
      to={`/t/${tenantId}/settings/computers`}
    >
      {children}
    </Link>
  );
}
