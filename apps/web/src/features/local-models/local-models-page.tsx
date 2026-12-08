import {
  Alert02Icon,
  InformationCircleIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { sameLocalPiModel } from "@linger/service-kit/local-pi-model";
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Link,
  useBlocker,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { relativeTime } from "@/features/local-computer/computer-relative-time";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import {
  anotherMeQueryOptions,
  teamHubIdentityQueryOptions,
  tenantAgentAvailabilityQueryKey,
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryKey,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useVoiceMediaPolicy } from "@/features/rooms/voice-control/use-voice-media-policy";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { ApiKeysSettings } from "@/features/settings/api-keys-settings";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { VoiceLocalModelsSection } from "@/features/voice-settings/voice-local-models-section";
import { VoiceLocalTtsModelsSection } from "@/features/voice-settings/voice-tts-section";
import { localSpeechQueryOptions } from "@/features/voice-settings/voice-settings-queries";
import { voiceSettingsMessages } from "@/features/voice-settings/voice-settings.messages";
import type {
  TeamHubLocalComputerPage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { RichMessage, useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ComputerPicker, type ComputerPickerOption } from "./computer-picker";
import {
  readLastModelsComputer,
  writeLastModelsComputer,
} from "./last-models-computer";
import {
  type AssignableLocalModelAgent,
  assignableLocalModelAgents,
  buildLocalModelRuntimeUpdate,
  isAgentUsingModel,
  usedByAgentNames,
} from "./local-model-agents";
import {
  dismissFeaturedSpotlight,
  FeaturedModelSpotlight,
  isFeaturedSpotlightDismissed,
} from "./featured-model-spotlight";
import { AdvancedDialog } from "./local-model-details";
import { LocalModelsKitUpdateBanner } from "./local-models-kit-update";
import { ModelRow } from "./local-model-row";
import { ModelStorageSummaryRow } from "./model-storage-location";
import { useAutoDownloadSource } from "./use-auto-download-source";
import {
  MakeRoomDialog,
  RemoveModelDialog,
  UnloadModelDialog,
} from "./local-model-dialogs";
import {
  UpdateDriverDialog,
  type DriverUpdateReason,
} from "./local-model-driver-dialog";
import {
  parseBusyAgentNames,
  UpgradeEngineDialog,
} from "./local-model-engine-upgrade";
import { useDesktopDriverUpdate } from "./desktop-driver-update";
import { prewarmDesktopPi } from "./desktop-pi-prewarm";
import {
  actionErrorCopy,
  debugBannerCopy,
  hostBlockerCopy,
  libraryUnavailableCopy,
  loadNoRoomRefusalCopy,
  memoryInsufficientRefusalCopy,
  modelSourceReadErrorCopy,
} from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import {
  actOnLocalComputerModel,
  invalidateOfflineComputer,
  localModelActionMutationKey,
  localModelsQueryKey,
  localModelsQueryOptions,
  localModelsRefreshMutationKey,
  refreshLocalComputerModels,
  type LocalModelAction,
  type LocalModelActionInput,
  type LocalModelsRefreshAccepted,
  type LocalModelsView,
} from "./local-models-queries";
import {
  buildModelGroups,
  downloadStopped,
  hostBlocker,
  joinList,
  loadCheck,
  modelEntries,
  parseLocalModelRefusalDetails,
  poolFreeBytes,
  poolOf,
  requiredLoadBytes,
  type LocalModelRefusalDetails,
  type ModelCardGroup,
  type ModelEntry,
  type ModelStatus,
} from "./local-models-rules";
import { type ByokDraftState, ByokPanel, isByokDraftDirty } from "./byok-panel";
import {
  ModelSourceTabs,
  type ModelsVoiceTabStatus,
  type ModelsPageTab,
  useModelSourceSwitch,
} from "./model-source-panel";
import {
  modelSourceQueryKey,
  modelSourceQueryOptions,
  type ModelSourceStatus,
  type ModelSourceView,
} from "./model-source-queries";

const offlinePollIntervalMs = 5_000;

function isModelSourceOffline(
  data: ModelSourceView | undefined,
  error: Error | null,
) {
  return (
    data?.online === false ||
    (error instanceof TeamHubError && error.code === "LOCAL_COMPUTER_OFFLINE")
  );
}

type Dialog =
  | { kind: "advanced" }
  | { kind: "makeRoom"; modelId: string; switchSource?: boolean }
  | { kind: "remove"; modelId: string }
  | { kind: "unload"; modelId: string }
  | { kind: "updateDriver"; modelId?: string; reason: DriverUpdateReason }
  | {
      busyAgents?: string[];
      busyCode?: "AGENT_HAS_ACTIVE_RUNS" | "MODEL_BUSY";
      kind: "upgradeEngine";
      modelId: string;
    };

/**
 * The model states each confirmed action applies to, as the row offers it. A
 * stopped download is failed too but offers none of them.
 */
const actionStatuses: Record<"load" | "remove" | "unload", ModelStatus[]> = {
  load: ["idle", "failed"],
  remove: ["loaded", "idle", "failed"],
  unload: ["loaded"],
};

function computersPath(tenantId: string) {
  return `/t/${tenantId}/settings/computers`;
}

type InventoryComputer = TeamHubLocalComputerPage["items"][number];

/**
 * Where one Computer's Agents get their model, chosen by `?computer=`, and
 * its local model library. Without it the desktop app opens its own Computer
 * and a browser the first one.
 */
export function ModelsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const { data: inventory } = useSuspenseQuery(
    localComputersQueryOptions(client, tenantId),
  );
  const desktop = useDesktopComputer();
  const [searchParams, setSearchParams] = useSearchParams();
  const keysTabActive = searchParams.get("tab") === "keys";
  const setKeysTabInUrl = useCallback(
    (active: boolean) => {
      setSearchParams(
        (current) => {
          const hasKeys = current.get("tab") === "keys";
          if (hasKeys === active) return current;
          const next = new URLSearchParams(current);
          if (active) next.set("tab", "keys");
          else next.delete("tab");
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const computers = inventory.items;
  const linkedId = searchParams.get("computer");
  const linkedOwned = linkedId
    ? computers.find((item) => item.computer_id === linkedId)
    : undefined;
  const savedId = readLastModelsComputer(tenantId);
  const savedOwned = savedId
    ? computers.find((item) => item.computer_id === savedId)
    : undefined;
  const desktopOwned = desktop?.status?.computerId
    ? computers.find((item) => item.computer_id === desktop.status?.computerId)
    : undefined;
  const defaultComputer =
    computers.find((item) => item.status === "online") ?? computers[0];
  // A linked Computer the viewer does not own may be another member's: the
  // library API, not the owned inventory, decides whether they may read it.
  const sharedId = linkedId && !linkedOwned ? linkedId : undefined;
  const computer = sharedId
    ? undefined
    : (linkedOwned ?? savedOwned ?? desktopOwned ?? defaultComputer);

  useEffect(() => {
    if (linkedOwned) {
      writeLastModelsComputer(tenantId, linkedOwned.computer_id);
    }
  }, [linkedOwned, tenantId]);

  function select(computerId: string) {
    if (computers.some((item) => item.computer_id === computerId)) {
      writeLastModelsComputer(tenantId, computerId);
    }
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("computer", computerId);
        return next;
      },
      { replace: true },
    );
  }

  return (
    // Keeps its content's height so the Settings viewport scrolls it instead
    // of squeezing the cards inside.
    <main className="mx-auto flex w-full max-w-(--app-settings-width) flex-col pb-10">
      {sharedId ? (
        <ComputerModels
          computerId={sharedId}
          defaultComputerName={defaultComputer?.display_name}
          key={sharedId}
          keysTabActive={keysTabActive}
          onKeysTabChange={setKeysTabInUrl}
          onOpenDefaultComputer={
            defaultComputer
              ? () => select(defaultComputer.computer_id)
              : undefined
          }
          onSelectComputer={select}
          ownedComputers={computers}
          tenantId={tenantId}
        />
      ) : computer ? (
        <ComputerModels
          computer={computer}
          computerId={computer.computer_id}
          displayName={computer.display_name}
          isLocalDesktop={Boolean(
            desktop?.status?.computerId &&
            desktop.status.computerId === computer.computer_id,
          )}
          key={computer.computer_id}
          keysTabActive={keysTabActive}
          onKeysTabChange={setKeysTabInUrl}
          onSelectComputer={select}
          ownedComputers={computers}
          tenantId={tenantId}
        />
      ) : (
        <>
          <h1 className="text-2xl text-foreground">{t(m.title)}</h1>
          <div
            className="mt-5 flex flex-wrap items-start justify-between gap-x-3 gap-y-2"
            data-models-toolbar=""
          >
            <div className="flex min-h-8.5 items-center">
              <ModelSourceTabs
                keysLabel={t(m.tabApiKeys)}
                onChange={(next) => setKeysTabInUrl(next === "keys")}
                showKeysTab
                showSourceTabs={false}
                value={keysTabActive ? "keys" : "local"}
              />
            </div>
          </div>
          {keysTabActive ? (
            <div className="mt-5">
              <ApiKeysSettings hideHeading />
            </div>
          ) : (
            <EmptyState title={t(m.noComputersTitle)}>
              <RichMessage
                message={m.noComputersBody}
                tags={{
                  link: (text) => (
                    <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
                  ),
                }}
              />
            </EmptyState>
          )}
        </>
      )}
    </main>
  );
}

function EmptyModelMark() {
  return (
    <svg
      aria-hidden
      className="size-6 shrink-0"
      fill="none"
      viewBox="0 0 24 24"
    >
      <path
        d="M12 4 19.5 8.25 12 12.5 4.5 8.25 12 4Z"
        fill="currentColor"
        fillOpacity={0.09}
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth={1.5}
      />
      <path
        d="M4.5 12.25 12 16.5l7.5-4.25M4.5 16 12 20.25 19.5 16"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity={0.72}
        strokeWidth={1.4}
      />
    </svg>
  );
}

function EmptyState({
  action,
  children,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  title: string;
}) {
  return (
    <section
      aria-label={title}
      className="mt-6 flex flex-col items-center rounded-2xl bg-card px-6 py-14 text-center shadow-outline"
    >
      <span className="flex size-12 items-center justify-center rounded-xl bg-muted/65 text-foreground/65">
        <EmptyModelMark />
      </span>
      <h2 className="mt-4 text-base font-medium text-foreground">{title}</h2>
      <p className="mt-1.5 max-w-md text-sm text-muted-foreground">
        {children}
      </p>
      {action}
    </section>
  );
}

/** The link to Settings › Computers inside a sentence. */
function ComputersLink({
  children,
  tenantId,
}: {
  children: ReactNode;
  tenantId: string;
}) {
  return (
    <Link
      className="font-medium text-app-link underline-offset-2 hover:underline"
      to={computersPath(tenantId)}
    >
      {children}
    </Link>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div
      className="mt-4 flex items-start gap-2.5 rounded-2xl bg-muted/45 px-4 py-3 text-sm text-muted-foreground"
      role="status"
    >
      <Icon
        className="mt-0.5 shrink-0 text-muted-foreground"
        icon={InformationCircleIcon}
        size={15}
      />
      <p className="min-w-0 flex-1">{children}</p>
    </div>
  );
}

function ModelsLoadingSkeleton({ label }: { label: string }) {
  return (
    <div aria-busy="true" className="mt-5 space-y-5" role="status">
      <span className="sr-only">{label}</span>
      <div className="divide-y divide-border/55 overflow-hidden rounded-2xl bg-card shadow-outline">
        {[0, 1, 2].map((index) => (
          <div className="flex items-center gap-3 px-4 py-3" key={index}>
            <Skeleton className="size-8 shrink-0 rounded-lg" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-3 w-24" />
            </div>
            <Skeleton className="h-7 w-20 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  );
}

function ComputerModels({
  computer,
  computerId,
  defaultComputerName,
  displayName,
  isLocalDesktop = false,
  keysTabActive,
  onKeysTabChange,
  onOpenDefaultComputer,
  onSelectComputer,
  ownedComputers,
  tenantId,
}: {
  computer?: InventoryComputer;
  computerId: string;
  defaultComputerName?: string;
  /** Absent for a Computer outside the viewer's own inventory. */
  displayName?: string;
  isLocalDesktop?: boolean;
  keysTabActive: boolean;
  onKeysTabChange: (active: boolean) => void;
  onOpenDefaultComputer?: () => void;
  onSelectComputer: (computerId: string) => void;
  ownedComputers: readonly InventoryComputer[];
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // Only the owner switches sources, and only their own Computers carry a
  // display name here.
  const hasOwnedSource = displayName !== undefined;
  const source = useQuery({
    ...modelSourceQueryOptions(client, tenantId, computerId),
    enabled: hasOwnedSource,
    refetchInterval: (state) =>
      isModelSourceOffline(state.state.data, state.state.error)
        ? offlinePollIntervalMs
        : false,
  });
  const sourceOffline = isModelSourceOffline(source.data, source.error);
  const query = useQuery({
    ...localModelsQueryOptions(client, tenantId, computerId),
    refetchInterval: (state) =>
      state.state.data?.computer.status === "offline" || sourceOffline
        ? offlinePollIntervalMs
        : false,
  });
  const view = query.data;
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const reportedOffline = view
    ? view.computer.status === "offline"
    : computer?.status === "offline";
  const offline = reportedOffline || sourceOffline;
  const [wasOffline, setWasOffline] = useState(offline);
  if (wasOffline !== offline) {
    setWasOffline(offline);
    if (!offline) {
      setRefreshError(null);
    }
  }
  const previousInventoryStatusRef = useRef(computer?.status);
  useEffect(() => {
    const nextStatus = computer?.status;
    if (
      previousInventoryStatusRef.current !== undefined &&
      nextStatus !== undefined &&
      previousInventoryStatusRef.current !== nextStatus
    ) {
      void queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      });
      if (hasOwnedSource) {
        void queryClient.invalidateQueries({
          queryKey: modelSourceQueryKey(tenantId, computerId),
        });
      }
    }
    previousInventoryStatusRef.current = nextStatus;
  }, [computer?.status, computerId, hasOwnedSource, queryClient, tenantId]);
  const onlineRefetchTriggeredRef = useRef(false);
  useEffect(() => {
    if (
      hasOwnedSource &&
      !reportedOffline &&
      sourceOffline &&
      !source.isFetching &&
      !onlineRefetchTriggeredRef.current
    ) {
      onlineRefetchTriggeredRef.current = true;
      void queryClient.invalidateQueries({
        queryKey: modelSourceQueryKey(tenantId, computerId),
      });
      return;
    }
    if ((!sourceOffline && source.data?.online) || reportedOffline) {
      onlineRefetchTriggeredRef.current = false;
    }
  }, [
    computerId,
    hasOwnedSource,
    queryClient,
    reportedOffline,
    source.data?.online,
    source.isFetching,
    sourceOffline,
    tenantId,
  ]);
  const status = source.data?.status;
  const voicePolicy = useVoiceMediaPolicy(tenantId, hasOwnedSource);
  const localSpeechEnabled = voicePolicy?.local_speech_enabled === true;
  const localSpeech = useQuery({
    ...localSpeechQueryOptions(client, tenantId, computerId),
    enabled: hasOwnedSource && localSpeechEnabled,
  });
  // TeamHub counts an installed model as ready even while the runtime cannot
  // load it, so the tab reads the Computer's runtime before saying In use.
  const voiceStatus: ModelsVoiceTabStatus | undefined =
    localSpeech.data?.available && localSpeech.data.runtime?.state === "error"
      ? "failed"
      : voicePolicy?.active_speech_provider === "local" &&
          voicePolicy.local_speech_ready
        ? "in-use"
        : undefined;
  const [tab, setTab] = useState<Exclude<ModelsPageTab, "keys"> | null>(null);
  // A Computer on a subscription opens on Local model, which offers the way
  // off it; the Subscription tab is not offered.
  const shownTab: ModelsPageTab = keysTabActive
    ? "keys"
    : (tab ?? (status?.mode === "byok" ? "byok" : "local"));
  const piPrewarmedRef = useRef(false);
  const triggerPiPrewarm = useCallback(
    (reason: "byok" | "local") => {
      if (piPrewarmedRef.current || !isLocalDesktop) return;
      piPrewarmedRef.current = true;
      prewarmDesktopPi(reason);
    },
    [isLocalDesktop],
  );
  // Prewarm automatically only when the Computer is already on a Pi-backed
  // source or the user explicitly opened BYOK; Subscription users visiting
  // Settings › Models (e.g. to check Voice) stay untouched until they act.
  const piIntentReason: "byok" | "local" | null =
    shownTab === "byok" && (tab === "byok" || status?.mode === "byok")
      ? "byok"
      : shownTab === "local" && status?.mode === "local"
        ? "local"
        : null;
  useEffect(() => {
    if (piIntentReason !== null) {
      triggerPiPrewarm(piIntentReason);
    }
  }, [piIntentReason, triggerPiPrewarm]);
  const computerName =
    displayName ?? view?.computer.display_name ?? t(m.thisComputer);
  const { feedback, switcher } = useModelSourceSwitch({
    computerId,
    computerName,
    tenantId,
  });
  const switching = switcher.pending !== undefined;
  // Preserve BYOK edits across Local model ↔ BYOK ↔ Voice tab switches on this
  // Computer, resetting automatically after a successful save or mode switch.
  const byokDraftKey = status ? `${status.mode}:${switcher.saveRevision}` : "";
  const [byokDraftState, setByokDraftState] = useState<{
    draft: ByokDraftState;
    key: string;
  } | null>(null);
  const activeByokDraft =
    byokDraftState && byokDraftState.key === byokDraftKey
      ? byokDraftState.draft
      : undefined;
  const hasUnsavedByokChanges = Boolean(
    status && activeByokDraft && isByokDraftDirty(activeByokDraft, status),
  );
  const byokNavigationBlocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      hasUnsavedByokChanges &&
      !switching &&
      currentLocation.pathname !== nextLocation.pathname &&
      nextLocation.pathname !== "/login",
  );
  const refresh = useMutation<
    LocalModelsRefreshAccepted,
    Error,
    { automatic?: boolean; reconnected?: boolean } | undefined
  >({
    mutationFn: () => refreshLocalComputerModels(client, tenantId, computerId),
    mutationKey: localModelsRefreshMutationKey(tenantId, computerId),
    onError: (error, options) => {
      const code =
        error instanceof TeamHubError ? error.code : "REFRESH_FAILED";
      if (!options?.automatic) {
        setRefreshError(code);
      }
      if (code === "LOCAL_COMPUTER_OFFLINE") {
        return invalidateOfflineComputer(queryClient, tenantId, computerId);
      }
      return undefined;
    },
    onMutate: () => setRefreshError(null),
    onSettled: (_data, error) => {
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        return undefined;
      }
      return queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      });
    },
    onSuccess: (_data, options) => {
      if (options?.reconnected && hasOwnedSource) {
        void queryClient.invalidateQueries({
          queryKey: modelSourceQueryKey(tenantId, computerId),
        });
      }
    },
  });
  const { mutate: triggerRefresh } = refresh;
  function recheckMemory() {
    if (refresh.isPending) return;
    triggerRefresh(undefined);
  }
  const canRecheck = Boolean(
    view?.available && view.viewer_is_owner && !offline,
  );
  useAutoDownloadSource({
    computerId,
    enabled: canRecheck,
    tenantId,
  });
  const autoRefreshRef = useRef({
    computerId,
    didMountRefresh: false,
    wasOffline: false,
  });
  useEffect(() => {
    if (autoRefreshRef.current.computerId !== computerId) {
      autoRefreshRef.current = {
        computerId,
        didMountRefresh: false,
        wasOffline: false,
      };
    }
    if (offline) {
      autoRefreshRef.current.wasOffline = true;
      return;
    }
    if (!canRecheck || (hasOwnedSource && source.isPending)) return;
    if (
      autoRefreshRef.current.didMountRefresh &&
      !autoRefreshRef.current.wasOffline
    ) {
      return;
    }
    const reconnected = autoRefreshRef.current.wasOffline;
    autoRefreshRef.current.didMountRefresh = true;
    autoRefreshRef.current.wasOffline = false;
    triggerRefresh({ automatic: true, reconnected });
  }, [
    canRecheck,
    computerId,
    hasOwnedSource,
    offline,
    source.isPending,
    triggerRefresh,
  ]);
  const blocker = view?.available ? hostBlocker(view) : null;
  const queryErrorCode =
    query.error instanceof TeamHubError ? query.error.code : undefined;
  const showComputerPicker =
    displayName !== undefined
      ? ownedComputers.length > 1
      : Boolean(view && ownedComputers.length > 0);
  const computerPickerOptions: ComputerPickerOption[] = [
    ...(displayName === undefined && view
      ? [
          {
            computerId,
            displayName: view.computer.display_name,
            online: view.computer.status === "online",
          },
        ]
      : []),
    ...ownedComputers.map((item) => ({
      computerId: item.computer_id,
      displayName: item.display_name,
      online: item.status === "online",
    })),
  ];
  const computerPicker = showComputerPicker ? (
    <ComputerPicker
      onSelect={onSelectComputer}
      options={computerPickerOptions}
      value={computerId}
    />
  ) : null;

  function changeTab(next: ModelsPageTab) {
    if (next === "keys") {
      onKeysTabChange(true);
    } else {
      setTab(next);
      onKeysTabChange(false);
    }
    setRefreshError(null);
    switcher.clearFeedback();
    if (next === "local") {
      void queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      });
    }
  }

  const showHeaderUtilities =
    Boolean(view?.available) &&
    shownTab !== "byok" &&
    shownTab !== "voice" &&
    shownTab !== "keys";
  const showTabsSkeleton =
    !status && hasOwnedSource && !offline && source.isPending;

  return (
    <>
      {byokNavigationBlocker.state === "blocked" ? (
        <ModalDialog
          description={t(m.byokDiscardUnsavedDescription)}
          footer={
            <>
              <Button
                onClick={() => byokNavigationBlocker.reset()}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                onClick={() => byokNavigationBlocker.proceed()}
                size="compact"
                tone="danger"
              >
                {t(m.byokDiscardChanges)}
              </Button>
            </>
          }
          onClose={() => byokNavigationBlocker.reset()}
          size="sm"
          title={t(m.byokDiscardUnsavedTitle)}
        >
          {null}
        </ModalDialog>
      ) : null}
      <header className="flex flex-wrap items-start justify-between gap-3 sm:gap-4">
        <div className="min-w-48 flex-1">
          <h1 className="text-2xl text-foreground">{t(m.title)}</h1>
        </div>
        {computerPicker || showHeaderUtilities ? (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {computerPicker}
            {showHeaderUtilities && canRecheck ? (
              <Button
                loading={refresh.isPending}
                onClick={recheckMemory}
                size="compact"
                tone="ghost"
              >
                {refresh.isPending ? null : (
                  <Icon icon={RefreshIcon} size={14} />
                )}
                {t(m.recheckMemory)}
              </Button>
            ) : null}
            {showHeaderUtilities ? (
              <Button
                onClick={() => setDialog({ kind: "advanced" })}
                size="compact"
                tone="subtle"
              >
                {t(m.details)}
              </Button>
            ) : null}
          </div>
        ) : null}
      </header>

      <div
        className="mt-5 flex flex-wrap items-start justify-between gap-x-3 gap-y-2"
        data-models-toolbar=""
      >
        <div className="flex min-h-8.5 items-center">
          {status ? (
            <ModelSourceTabs
              active={status.mode}
              keysLabel={t(m.tabApiKeys)}
              onChange={changeTab}
              showKeysTab
              showVoiceTab={localSpeechEnabled}
              value={shownTab}
              voiceLabel={t(voiceSettingsMessages.modelsTabVoice)}
              voiceStatus={voiceStatus}
            />
          ) : showTabsSkeleton ? (
            <div aria-hidden className="flex" data-model-source-tabs-loading="">
              <div className="inline-flex h-8 items-center gap-0.5 rounded-lg bg-muted p-0.5">
                <Skeleton className="h-7 w-[88px] rounded-md" />
                <Skeleton className="h-7 w-[58px] rounded-md opacity-50" />
              </div>
            </div>
          ) : (
            <ModelSourceTabs
              keysLabel={t(m.tabApiKeys)}
              onChange={changeTab}
              showKeysTab
              showSourceTabs={false}
              value={shownTab === "keys" ? "keys" : "local"}
            />
          )}
        </div>
      </div>
      {shownTab !== "keys" &&
      source.isError &&
      !switcher.failure &&
      !offline ? (
        <div className="mt-4">
          <FormFeedback tone="danger">
            <span className="flex flex-wrap items-center gap-2">
              <span>
                {modelSourceReadErrorCopy(
                  source.error instanceof TeamHubError
                    ? source.error.code
                    : undefined,
                  t,
                )}
              </span>
              <button
                className="font-medium underline underline-offset-2 disabled:opacity-50"
                disabled={source.isFetching}
                onClick={() => void source.refetch()}
                type="button"
              >
                {t(source.isFetching ? m.retrying : commonMessages.retry)}
              </button>
            </span>
          </FormFeedback>
        </div>
      ) : null}
      {shownTab !== "keys" && switcher.failure ? (
        <div className="mt-4">
          <FormFeedback tone="danger">{switcher.failure}</FormFeedback>
        </div>
      ) : null}
      {shownTab !== "keys" && refreshError ? (
        <div className="mt-4">
          <FormFeedback tone="danger">
            {actionErrorCopy(refreshError, t)}
          </FormFeedback>
        </div>
      ) : null}
      {shownTab !== "keys" && switching ? (
        <p className="mt-4 text-sm text-muted-foreground" role="status">
          {t(m.switchingComputer, { computer: computerName })}
        </p>
      ) : null}
      {shownTab !== "keys" ? feedback : null}
      {shownTab === "keys" ? (
        <div className="mt-5">
          <ApiKeysSettings hideHeading />
        </div>
      ) : status && shownTab === "voice" ? (
        <div className="mt-5 space-y-6">
          <VoiceLocalModelsSection
            compact
            computerId={computerId}
            computerName={computerName}
            computerOffline={offline}
            // Cloud speech is set up in Settings › Voice, on its Cloud tab.
            onSwitchToCloud={() =>
              void navigate(`/t/${tenantId}/settings/voice?tab=cloud`)
            }
            tenantId={tenantId}
          />
          <VoiceLocalTtsModelsSection
            computerId={computerId}
            computerName={computerName}
            computerOffline={offline}
            tenantId={tenantId}
          />
        </div>
      ) : status && shownTab === "byok" ? (
        <>
          {offline && view ? (
            <Notice>
              <OfflineMessage
                lastSeenAt={view.computer.last_seen_at}
                messages={[m.offlineByok, m.offlineByokLastSeen]}
                name={view.computer.display_name}
                tenantId={tenantId}
              />
            </Notice>
          ) : null}
          <ByokPanel
            computerId={computerId}
            disabled={switching || offline}
            draft={activeByokDraft}
            key={byokDraftKey}
            onDraftChange={(next) =>
              setByokDraftState(
                next ? { draft: next, key: byokDraftKey } : null,
              )
            }
            status={status}
            switcher={switcher}
            tenantId={tenantId}
          />
        </>
      ) : view ? (
        <>
          <LocalModelsKitUpdateBanner
            computerId={computerId}
            offline={offline}
            tenantId={tenantId}
          />
          <ModelStorageSummaryRow isLocalDesktop={isLocalDesktop} view={view} />
          <Library
            blocker={blocker}
            computer={computer}
            dialog={dialog}
            isLocalDesktop={isLocalDesktop}
            offline={offline}
            onLocalModelIntent={() => triggerPiPrewarm("local")}
            onRefresh={recheckMemory}
            onSwitchToByok={status ? () => changeTab("byok") : undefined}
            onSwitchToCloud={() =>
              void navigate(`/t/${tenantId}/settings/voice?tab=cloud`)
            }
            onUseForAgents={(modelId) => {
              triggerPiPrewarm("local");
              switcher.request({ local_model_id: modelId, mode: "local" });
            }}
            rechecking={refresh.isPending}
            setDialog={setDialog}
            showVoiceModels={voicePolicy?.local_speech_enabled === true}
            status={status}
            switching={switching}
            switchingModelId={
              switcher.pending?.mode === "local"
                ? switcher.pending.local_model_id
                : undefined
            }
            tenantId={tenantId}
            view={view}
          />
        </>
      ) : query.isError ? (
        <EmptyState
          action={
            <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
              {onOpenDefaultComputer ? (
                <Button
                  onClick={onOpenDefaultComputer}
                  size="compact"
                  tone="primary"
                >
                  {defaultComputerName
                    ? t(m.openComputer, { name: defaultComputerName })
                    : t(m.openMyComputers)}
                </Button>
              ) : null}
              <Button onClick={() => void query.refetch()} size="compact">
                {t(commonMessages.tryAgain)}
              </Button>
            </div>
          }
          title={
            displayName === undefined
              ? t(m.loadFailedTitleThisComputer)
              : t(m.loadFailedTitle, { name: displayName })
          }
        >
          {actionErrorCopy(queryErrorCode, t)}
        </EmptyState>
      ) : (
        <ModelsLoadingSkeleton label={t(m.loadingModels)} />
      )}
    </>
  );
}

/**
 * A Computer is offline, with when it was last seen once known. `messages`
 * holds the sentence without and with that time.
 */
function OfflineMessage({
  lastSeenAt,
  messages,
  name,
  tenantId,
}: {
  lastSeenAt: string | null | undefined;
  messages:
    | readonly [typeof m.offlineByok, typeof m.offlineByokLastSeen]
    | readonly [typeof m.offlineLibrary, typeof m.offlineLibraryLastSeen]
    | readonly [typeof m.offlineReadOnly, typeof m.offlineReadOnlyLastSeen];
  name: string;
  tenantId: string;
}) {
  const translation = useTranslation();
  const tags = {
    link: (text: ReactNode) => (
      <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
    ),
    strong: (text: ReactNode) => (
      <span className="text-foreground">{text}</span>
    ),
  };
  return lastSeenAt ? (
    <RichMessage
      message={messages[1]}
      tags={tags}
      values={{ name, time: relativeTime(lastSeenAt, translation) }}
    />
  ) : (
    <RichMessage message={messages[0]} tags={tags} values={{ name }} />
  );
}

function Library({
  blocker,
  computer,
  dialog,
  isLocalDesktop = false,
  offline: computerOffline,
  onLocalModelIntent,
  onRefresh,
  onSwitchToByok,
  onSwitchToCloud,
  onUseForAgents,
  rechecking,
  setDialog,
  showVoiceModels = false,
  status,
  switching,
  switchingModelId,
  tenantId,
  view,
}: {
  blocker: ReturnType<typeof hostBlocker>;
  computer?: InventoryComputer;
  dialog: Dialog | null;
  isLocalDesktop?: boolean;
  offline: boolean;
  onLocalModelIntent?: () => void;
  onRefresh: () => void;
  onSwitchToByok?: () => void;
  onSwitchToCloud?: () => void;
  onUseForAgents: (modelId: string) => void;
  rechecking: boolean;
  setDialog: (dialog: Dialog | null) => void;
  showVoiceModels?: boolean;
  status: ModelSourceStatus | undefined;
  switching: boolean;
  switchingModelId: string | undefined;
  tenantId: string;
  view: LocalModelsView;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const computerId = view.computer.computer_id;
  const name = view.computer.display_name;
  const offline = computerOffline || view.computer.status === "offline";
  const readOnly = !view.viewer_is_owner;
  const canManageAgents = !readOnly;
  const piReady =
    !computer ||
    computer.runtimes.some(
      (runtime) => runtime.type === "pi" && runtime.status === "ready",
    );
  const canSwitchAgents =
    !offline &&
    canManageAgents &&
    piReady &&
    (status?.direct_pi === true || !status?.mode || status.mode === "local");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [selectedVariants, setSelectedVariants] = useState<
    Record<string, string>
  >({});
  const [failure, setFailure] = useState<{
    code?: string;
    modelId: string;
    refusal?: LocalModelRefusalDetails;
  } | null>(null);
  const [assignError, setAssignError] = useState<string | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<{
    agentIds: string[];
    modelId: string;
    switchSource?: boolean;
  } | null>(null);
  const completedSwitchKeyRef = useRef<string | null>(null);
  const onUseForAgentsRef = useRef(onUseForAgents);
  useEffect(() => {
    onUseForAgentsRef.current = onUseForAgents;
  }, [onUseForAgents]);
  // An action the Computer accepted, shown on its row until a snapshot moves
  // the model on: a different status, error, or a newer snapshot.
  const [accepted, setAccepted] = useState<
    Record<
      string,
      {
        action: LocalModelAction;
        errorCode?: string;
        from?: ModelStatus;
        observedAt?: string;
        upgradeState?: string;
      }
    >
  >({});
  const identityQuery = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: canManageAgents,
  });
  const anotherMeQuery = useQuery({
    ...anotherMeQueryOptions(client, tenantId),
    enabled: canManageAgents,
  });
  const agentsQuery = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: canManageAgents,
  });
  const availabilityQuery = useQuery({
    ...tenantAgentAvailabilityQueryOptions(client, tenantId),
    enabled: canManageAgents,
  });
  const currentActorId = identityQuery.data?.actors.find(
    (candidate) => candidate.tenant_id === tenantId,
  )?.id;
  const assignableAgents = useMemo(
    () =>
      canManageAgents
        ? assignableLocalModelAgents({
            agents: agentsQuery.data?.items,
            anotherMeActorId: anotherMeQuery.data?.agent_actor_id,
            availability: availabilityQuery.data?.items,
            computer,
            computerId,
            currentActorId,
          })
        : [],
    [
      agentsQuery.data?.items,
      anotherMeQuery.data?.agent_actor_id,
      availabilityQuery.data?.items,
      canManageAgents,
      computer,
      computerId,
      currentActorId,
    ],
  );
  const anotherMeChatHref = anotherMeQuery.data?.room_id
    ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(anotherMeQuery.data.room_id)}/chat`
    : undefined;
  const entries = useMemo(
    () => (view.available ? modelEntries(view) : []),
    [view],
  );
  const sections = useMemo(() => buildModelGroups(entries), [entries]);
  const availableCatalog = useMemo(
    () => [
      ...sections.available,
      ...sections.downloadOnly,
      ...sections.unavailable,
    ],
    [sections.available, sections.downloadOnly, sections.unavailable],
  );
  const find = (modelId: string) =>
    entries.find((entry) => entry.model.id === modelId);
  const mutationKey = localModelActionMutationKey(tenantId, computerId);
  const action = useMutation({
    mutationFn: (input: LocalModelActionInput) =>
      actOnLocalComputerModel(client, tenantId, computerId, input),
    mutationKey,
    onError: (error, input) => {
      if (
        input.action === "upgrade_engine" &&
        error instanceof TeamHubError &&
        (error.code === "AGENT_HAS_ACTIVE_RUNS" || error.code === "MODEL_BUSY")
      ) {
        setFailure(null);
        setDialog({
          busyAgents: parseBusyAgentNames(error.details),
          busyCode: error.code,
          kind: "upgradeEngine",
          modelId: input.modelId,
        });
        return;
      }
      setFailure({
        code: error instanceof TeamHubError ? error.code : undefined,
        modelId: input.modelId,
        refusal:
          error instanceof TeamHubError
            ? parseLocalModelRefusalDetails(error.details)
            : undefined,
      });
      setPendingSwitch((current) =>
        current?.modelId === input.modelId ? null : current,
      );
    },
    onMutate: (input) => {
      setFailure(null);
      const current = find(input.modelId);
      return {
        errorCode: current?.model.error?.code,
        from: current?.status,
        observedAt: view.observed_at,
        upgradeState: current?.model.engine_update?.upgrade_state,
      };
    },
    onSuccess: (_result, input, started) =>
      setAccepted((current) => ({
        ...current,
        [input.modelId]: {
          action: input.action,
          errorCode: started?.errorCode,
          from: started?.from,
          observedAt: started?.observedAt,
          upgradeState: started?.upgradeState,
        },
      })),
    // The Computer answers at once; a fresh read shows what it started even
    // before its next snapshot hint.
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      }),
  });
  const assignMutation = useMutation({
    mutationFn: ({
      agent,
      piModel,
    }: {
      agent: AssignableLocalModelAgent;
      piModel: string;
      preserveError?: boolean;
    }) =>
      teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
          body: {
            expected_configuration_revision: agent.configurationRevision,
            runtime: buildLocalModelRuntimeUpdate(
              agent,
              piModel,
              computerId,
              computer,
            ),
          },
          params: { path: { agentId: agent.actorId, tenantId } },
        }),
      ),
    onError: (error, variables) => {
      if (!variables.preserveError) {
        setAssignError(
          error instanceof Error ? error.message : translate(m.assignFailed),
        );
      }
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentAvailabilityQueryKey(tenantId),
        }),
      ]);
    },
    onMutate: (variables) => {
      if (!variables.preserveError) {
        setAssignError(null);
      }
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(
        tenantAgentsQueryKey(tenantId),
        (current: { items: TeamHubTenantAgent[] } | undefined) =>
          current
            ? {
                ...current,
                items: current.items.map((item) =>
                  item.actor.id === updated.actor.id
                    ? { ...item, ...updated }
                    : item,
                ),
              }
            : current,
      );
      queryClient.setQueryData(
        localModelsQueryKey(tenantId, computerId),
        (current: LocalModelsView | undefined) => {
          if (!current?.available) return current;
          const placement =
            updated.runtime.placement?.type === "local"
              ? updated.runtime.placement
              : undefined;
          const onThisComputerPi =
            placement?.computer_id === computerId &&
            placement.runtime_type === "pi";
          return {
            ...current,
            models: current.models.map((item) => {
              const without = item.used_by.filter(
                (user) => user.agent_id !== updated.agent_management_id,
              );
              const matches =
                onThisComputerPi &&
                sameLocalPiModel(item.model.pi_model, updated.runtime.model);
              return {
                ...item,
                used_by: matches
                  ? [
                      ...without,
                      {
                        agent_id: updated.agent_management_id,
                        name: updated.actor.display_name,
                      },
                    ]
                  : without,
              };
            }),
          };
        },
      );
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: localModelsQueryKey(tenantId, computerId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentAvailabilityQueryKey(tenantId),
        }),
      ]);
    },
  });
  const { mutateAsync: applyAgentAssignment } = assignMutation;
  const assigningAgentId = assignMutation.isPending
    ? assignMutation.variables?.agent.actorId
    : undefined;
  const sending = useMutationState({
    filters: { mutationKey, status: "pending" },
    select: (mutation) =>
      mutation.state.variables as LocalModelActionInput | undefined,
  });
  // The action each row shows as under way: one being sent, or one accepted
  // that no snapshot reflects yet. Offline snapshots stay as last reported.
  const requests = new Map<string, LocalModelAction>();
  if (!offline) {
    for (const [modelId, request] of Object.entries(accepted)) {
      const current = find(modelId);
      if (
        request.observedAt === view.observed_at &&
        request.from === current?.status &&
        request.errorCode === current?.model.error?.code &&
        request.upgradeState === current?.model.engine_update?.upgrade_state
      )
        requests.set(modelId, request.action);
    }
  }
  for (const input of sending) {
    if (input) requests.set(input.modelId, input.action);
  }
  // A download the Computer accepted is a job it can cancel before the
  // first progress reaches a snapshot; every other request holds the row.
  const busy = (modelId: string) =>
    requests.has(modelId) &&
    (requests.get(modelId) !== "download" ||
      sending.some((input) => input?.modelId === modelId));
  const pendingLoadInFlight = pendingSwitch
    ? requests.get(pendingSwitch.modelId) === "load"
    : false;
  useEffect(() => {
    if (!pendingSwitch) return;
    const target = entries.find(
      (entry) => entry.model.id === pendingSwitch.modelId,
    );
    if (
      !target ||
      (!pendingLoadInFlight &&
        (target.status === "failed" ||
          target.status === "available" ||
          target.status === "download_only" ||
          target.status === "unavailable"))
    ) {
      setPendingSwitch(null);
      return;
    }
    if (target.status !== "loaded") return;
    if (pendingSwitch.switchSource) {
      const sourceKey = `source:${pendingSwitch.modelId}:${view.observed_at ?? ""}`;
      if (completedSwitchKeyRef.current === sourceKey) return;
      completedSwitchKeyRef.current = sourceKey;
      const targetModelId = pendingSwitch.modelId;
      setPendingSwitch(null);
      onUseForAgentsRef.current(targetModelId);
      return;
    }
    if (!target.model.pi_model) return;
    const key = `${pendingSwitch.modelId}:${view.observed_at ?? ""}:${pendingSwitch.agentIds.join(",")}`;
    if (completedSwitchKeyRef.current === key) return;
    completedSwitchKeyRef.current = key;
    const piModel = target.model.pi_model;
    const matching = assignableAgents.filter(
      (agent) =>
        pendingSwitch.agentIds.includes(agent.actorId) &&
        !isAgentUsingModel(target, agent, computerId),
    );
    const busySkipped = matching.filter((agent) => agent.busy);
    const targets = matching.filter((agent) => !agent.busy);
    setPendingSwitch(null);
    const busyMessage = busySkipped.length
      ? translate(m.assignBusy, {
          agents: joinList(
            busySkipped.map((agent) => agent.name),
            translate,
          ),
          model: target.model.name,
        })
      : null;
    if (busyMessage) {
      setAssignError(busyMessage);
    }
    if (!targets.length) return;
    void (async () => {
      const results: PromiseSettledResult<unknown>[] = [];
      let remaining = targets;
      // Switch Another Me first so TeamHub syncs follower Agents before their
      // own requests arrive, avoiding a lock race that would detach followers.
      if (targets[0]?.isAnotherMe) {
        const [first, ...rest] = targets;
        remaining = rest;
        try {
          const value = await applyAgentAssignment({
            agent: first,
            piModel,
            preserveError: true,
          });
          results.push({ status: "fulfilled", value });
        } catch (reason) {
          results.push({ status: "rejected", reason });
        }
      }
      if (remaining.length) {
        results.push(
          ...(await Promise.allSettled(
            remaining.map((agent) =>
              applyAgentAssignment({ agent, piModel, preserveError: true }),
            ),
          )),
        );
      }
      const failedNames = targets
        .filter((_, index) => results[index]?.status === "rejected")
        .map((agent) => agent.name);
      const failureMessage = failedNames.length
        ? translate(m.assignFailedNamed, {
            agents: joinList(failedNames, translate),
            model: target.model.name,
          })
        : null;
      const combined =
        busyMessage && failureMessage
          ? translate(m.sentences, {
              first: busyMessage,
              second: failureMessage,
            })
          : (busyMessage ?? failureMessage);
      if (combined) setAssignError(combined);
    })();
  }, [
    applyAgentAssignment,
    assignableAgents,
    computerId,
    entries,
    pendingLoadInFlight,
    pendingSwitch,
    view.observed_at,
  ]);
  // A dialog stays open across snapshots, so its confirm checks the model
  // and Computer as they are now, the way the row's buttons do.
  const confirmable = (
    entry: ModelEntry,
    action: "load" | "remove" | "unload",
  ) =>
    !offline &&
    !readOnly &&
    !requests.has(entry.model.id) &&
    !downloadStopped(entry.model) &&
    actionStatuses[action].includes(entry.status);
  const dialogEntry =
    dialog && "modelId" in dialog && dialog.modelId
      ? find(dialog.modelId)
      : undefined;
  const dialogPool = dialogEntry
    ? poolOf(view, dialogEntry.model.pool)
    : undefined;
  const makeRoom =
    dialog?.kind === "makeRoom" && dialogEntry
      ? (loadCheck(view, dialogEntry.model) ??
        (dialogPool
          ? {
              freeBytes: poolFreeBytes(dialogPool),
              kept: [],
              loaded: [],
              needBytes: requiredLoadBytes(dialogEntry.model),
              pool: dialogPool,
            }
          : null))
      : null;
  const failedEntry = failure ? find(failure.modelId) : undefined;
  const debugCopy =
    view.available && view.debug ? debugBannerCopy(view.debug, t) : undefined;
  const blockerCopy =
    view.available && blocker ? hostBlockerCopy(blocker, t) : undefined;

  function act(input: LocalModelActionInput) {
    setDialog(null);
    if (
      (input.action === "cancel" ||
        input.action === "remove" ||
        input.action === "unload") &&
      pendingSwitch?.modelId === input.modelId
    ) {
      setPendingSwitch(null);
    }
    if (input.action === "download" || input.action === "load") {
      onLocalModelIntent?.();
    }
    action.mutate(input);
  }

  function load(entry: ModelEntry) {
    if (loadCheck(view, entry.model))
      setDialog({ kind: "makeRoom", modelId: entry.model.id });
    else act({ action: "load", modelId: entry.model.id });
  }

  function switchForAgents(entry: ModelEntry) {
    if (entry.status === "idle" && loadCheck(view, entry.model)) {
      setDialog({
        kind: "makeRoom",
        modelId: entry.model.id,
        switchSource: true,
      });
      return;
    }
    setPendingSwitch(null);
    onUseForAgents(entry.model.id);
  }

  function unload(entry: ModelEntry) {
    if (usedByAgentNames(entry, assignableAgents, computerId).length)
      setDialog({ kind: "unload", modelId: entry.model.id });
    else act({ action: "unload", modelId: entry.model.id });
  }

  function upgradeEngine(entry: ModelEntry) {
    // Idle (unloaded) models upgrade in place with zero running-model disruption.
    if (entry.status === "idle") {
      act({ action: "upgrade_engine", modelId: entry.model.id });
      return;
    }
    setDialog({ kind: "upgradeEngine", modelId: entry.model.id });
  }

  const unavailable = view.available
    ? undefined
    : libraryUnavailableCopy(view.reason?.code, name, t);
  const canRetryUnavailable =
    !offline && !readOnly && view.reason?.code === "TOOL_FAILED";
  const pendingSwitchTarget = pendingSwitch
    ? find(pendingSwitch.modelId)
    : undefined;
  const pendingSwitchNames: string[] = [];
  if (pendingSwitch) {
    const pendingIds = new Set(pendingSwitch.agentIds);
    for (const agent of assignableAgents) {
      if (pendingIds.has(agent.actorId)) pendingSwitchNames.push(agent.name);
    }
  }

  const desktopDriver = useDesktopDriverUpdate(
    isLocalDesktop && !offline && !readOnly,
  );
  const driverInstallState = desktopDriver?.installState;
  const [driverBannerDismissed, setDriverBannerDismissed] = useState(false);
  const [spotlightDismissed, setSpotlightDismissed] = useState(
    isFeaturedSpotlightDismissed,
  );
  const resumedDriverVersionRef = useRef<string | null>(null);
  const onRefreshRef = useRef(onRefresh);
  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  useEffect(() => {
    if (
      !isLocalDesktop ||
      offline ||
      readOnly ||
      driverInstallState?.phase !== "completed"
    ) {
      return;
    }
    if (resumedDriverVersionRef.current === driverInstallState.version) return;
    resumedDriverVersionRef.current = driverInstallState.version;
    onRefreshRef.current();
  }, [driverInstallState, isLocalDesktop, offline, readOnly]);

  const resumeModelEntry =
    driverInstallState?.phase === "completed" &&
    driverInstallState.resumeModelId
      ? find(driverInstallState.resumeModelId)
      : undefined;
  const resumeModelDownloadable = resumeModelEntry?.status === "available";
  const showDriverResumeBanner =
    !driverBannerDismissed &&
    (driverInstallState?.phase === "completed" ||
      driverInstallState?.phase === "reboot_required");

  function dismissDriverBanner() {
    setDriverBannerDismissed(true);
    void desktopDriver?.api.clearInstallState?.().catch(() => undefined);
  }

  const isModelSelected = (entry: ModelEntry) =>
    status?.mode === "local" &&
    (entry.status === "loaded" || entry.status === "idle") &&
    Boolean(
      status.runtime_model &&
      (sameLocalPiModel(entry.model.pi_model, status.runtime_model) ||
        entry.model.id === status.runtime_model),
    );

  const canUseModelForAgents = (entry: ModelEntry) =>
    !offline &&
    !readOnly &&
    Boolean(status) &&
    (entry.status === "loaded" ||
      (entry.status === "idle" && entry.model.fit !== "none")) &&
    !isModelSelected(entry);

  const renderModelGroup = (group: ModelCardGroup, inSpotlight = false) => {
    const selectedId = selectedVariants[group.key];
    const entry =
      (selectedId
        ? group.variants.find((variant) => variant.model.id === selectedId)
        : undefined) ?? group.defaultEntry;
    const modelId = entry.model.id;
    const selectedForAgents = isModelSelected(entry);
    const canUseForAgents = canUseModelForAgents(entry);
    const driverReason: DriverUpdateReason | undefined =
      entry.status === "unavailable" &&
      entry.model.availability.reason?.code === "DRIVER_UPDATE_REQUIRED"
        ? entry.model.availability.reason
        : entry.model.engine_update?.available &&
            !entry.model.engine_update.upgradeable &&
            entry.model.engine_update.blocked_reason ===
              "cuda_driver_update_required"
          ? {}
          : undefined;
    return (
      <ModelRow
        anotherMeChatHref={anotherMeChatHref}
        assignableAgents={assignableAgents}
        assigningAgentId={assigningAgentId}
        computer={computer}
        disabled={offline || readOnly || switching || busy(modelId)}
        entry={entry}
        expanded={expandedKey === group.key}
        inSpotlight={inSpotlight}
        isLocalDesktop={isLocalDesktop}
        key={group.key}
        onAssignAgent={
          entry.model.pi_model && canSwitchAgents
            ? (agent) =>
                assignMutation.mutate({
                  agent,
                  piModel: entry.model.pi_model!,
                })
            : undefined
        }
        onCancel={() => act({ action: "cancel", modelId })}
        onCancelEngineUpgrade={() => act({ action: "cancel", modelId })}
        onDownload={() => act({ action: "download", modelId })}
        onForceLoad={() => act({ action: "load", force: true, modelId })}
        onLoad={() => load(entry)}
        onRecheck={!offline && !readOnly ? onRefresh : undefined}
        onRemove={() => setDialog({ kind: "remove", modelId })}
        onSelectVariant={
          group.variants.length > 1
            ? (nextModelId) =>
                setSelectedVariants((current) => ({
                  ...current,
                  [group.key]: nextModelId,
                }))
            : undefined
        }
        onToggle={() =>
          setExpandedKey((current) =>
            current === group.key ? null : group.key,
          )
        }
        onUnload={() => unload(entry)}
        onUpdateDriver={
          driverReason
            ? () =>
                setDialog({
                  kind: "updateDriver",
                  modelId,
                  reason: driverReason,
                })
            : undefined
        }
        onUpgradeEngine={() => upgradeEngine(entry)}
        onUseForAgents={
          canUseForAgents ? () => switchForAgents(entry) : undefined
        }
        rechecking={rechecking}
        requested={requests.get(modelId)}
        selectedForAgents={selectedForAgents}
        showEngineBadge={sections.showEngineBadge}
        switchingForAgents={switchingModelId === modelId}
        variants={group.variants}
        view={view}
      />
    );
  };

  function handleDismissSpotlight() {
    dismissFeaturedSpotlight();
    setSpotlightDismissed(true);
  }

  const showSpotlight = !blocker && !spotlightDismissed;
  const spotlightEntry = sections.spotlight
    ? ((selectedVariants[sections.spotlight.key]
        ? sections.spotlight.variants.find(
            (variant) =>
              variant.model.id === selectedVariants[sections.spotlight!.key],
          )
        : undefined) ?? sections.spotlight.defaultEntry)
    : undefined;
  const spotlightNode = showSpotlight ? (
    <FeaturedModelSpotlight
      model={spotlightEntry?.model}
      onDismiss={handleDismissSpotlight}
    >
      {sections.spotlight ? renderModelGroup(sections.spotlight, true) : null}
    </FeaturedModelSpotlight>
  ) : sections.spotlight ? (
    <div className="overflow-hidden rounded-2xl bg-card shadow-sm">
      {renderModelGroup(sections.spotlight, false)}
    </div>
  ) : null;

  return (
    <>
      {offline ? (
        <Notice>
          <OfflineMessage
            lastSeenAt={view.computer.last_seen_at}
            messages={
              readOnly
                ? [m.offlineReadOnly, m.offlineReadOnlyLastSeen]
                : [m.offlineLibrary, m.offlineLibraryLastSeen]
            }
            name={name}
            tenantId={tenantId}
          />
        </Notice>
      ) : null}
      {readOnly && !offline ? (
        <Notice>{t(m.readOnlyNotice, { name })}</Notice>
      ) : null}

      {unavailable ? (
        <EmptyState
          action={
            canRetryUnavailable ? (
              <Button
                className="mt-6"
                loading={rechecking}
                onClick={onRefresh}
                size="compact"
              >
                {t(commonMessages.tryAgain)}
              </Button>
            ) : undefined
          }
          title={unavailable.title}
        >
          {unavailable.body}
        </EmptyState>
      ) : (
        <>
          {failure ? (
            <div className="mt-6">
              <FormFeedback tone="danger">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {(() => {
                      const reason =
                        failure.code === "LOCAL_MODEL_NO_ROOM"
                          ? loadNoRoomRefusalCopy(failure.refusal, t)
                          : failure.code === "LOCAL_MODEL_MEMORY_INSUFFICIENT"
                            ? memoryInsufficientRefusalCopy(failure.refusal, t)
                            : actionErrorCopy(
                                failure.code,
                                t,
                                failure.refusal?.detail,
                              );
                      return failedEntry
                        ? t(m.modelFailure, {
                            name: failedEntry.model.name,
                            reason,
                          })
                        : reason;
                    })()}
                  </span>
                  {(failure.code === "LOCAL_MODEL_NO_ROOM" ||
                    (failure.code === "LOCAL_MODEL_MEMORY_INSUFFICIENT" &&
                      (failedEntry?.status === "idle" ||
                        failedEntry?.status === "failed"))) &&
                  failedEntry &&
                  !offline &&
                  !readOnly ? (
                    <span className="flex flex-wrap items-center gap-1.5">
                      <Button
                        disabled={busy(failure.modelId)}
                        onClick={() => load(failedEntry)}
                        size="compact"
                        tone="secondary"
                      >
                        {t(commonMessages.retry)}
                      </Button>
                      {failure.refusal?.canForce === true ? (
                        <Button
                          disabled={busy(failure.modelId)}
                          onClick={() =>
                            act({
                              action: "load",
                              force: true,
                              modelId: failure.modelId,
                            })
                          }
                          size="compact"
                          title={t(m.loadAnywayWarning)}
                          tone="ghost"
                        >
                          {t(m.actionLoadAnyway)}
                        </Button>
                      ) : null}
                    </span>
                  ) : null}
                </span>
              </FormFeedback>
            </div>
          ) : null}
          {assignError ? (
            <div className="mt-6">
              <FormFeedback tone="danger">{assignError}</FormFeedback>
            </div>
          ) : null}
          {pendingSwitchTarget && pendingSwitchNames.length ? (
            <div className="mt-6">
              <FormFeedback tone="info">
                {t(m.willSwitch, {
                  agents: joinList(pendingSwitchNames, t),
                  model: pendingSwitchTarget.model.name,
                })}
              </FormFeedback>
            </div>
          ) : null}
          {showDriverResumeBanner && driverInstallState ? (
            <aside
              aria-label={t(m.driverResumeBannerRegion)}
              className={cn(
                "mt-5 flex flex-col items-start justify-between gap-3 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center",
                driverInstallState.phase === "completed"
                  ? "bg-[var(--app-status-success-surface)]/75"
                  : "bg-[var(--app-status-warning-surface)]/75",
              )}
            >
              <div className="min-w-0 flex-1">
                <p
                  className={cn(
                    "text-sm font-medium",
                    driverInstallState.phase === "completed"
                      ? "text-app-success"
                      : "text-app-warning",
                  )}
                >
                  {driverInstallState.phase === "completed"
                    ? t(m.driverResumeReadyTitle, {
                        version: driverInstallState.version,
                      })
                    : t(m.driverResumeRebootTitle)}
                </p>
                <p className="mt-0.5 text-sm text-muted-foreground">
                  {driverInstallState.phase === "completed"
                    ? resumeModelEntry && resumeModelDownloadable
                      ? t(m.driverResumeReadyModelBody, {
                          model: resumeModelEntry.model.name,
                        })
                      : t(m.driverResumeReadyBody)
                    : t(m.driverResumeRebootBody, {
                        version: driverInstallState.version,
                      })}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {driverInstallState.phase === "completed" &&
                resumeModelEntry &&
                resumeModelDownloadable ? (
                  <Button
                    onClick={() => {
                      dismissDriverBanner();
                      act({
                        action: "download",
                        modelId: resumeModelEntry.model.id,
                      });
                    }}
                    size="compact"
                    tone="primary"
                  >
                    {t(m.driverResumeDownloadModel, {
                      model: resumeModelEntry.model.name,
                    })}
                  </Button>
                ) : null}
                <Button
                  data-voice-close
                  onClick={dismissDriverBanner}
                  size="compact"
                  tone="subtle"
                >
                  {t(m.driverResumeDismiss)}
                </Button>
              </div>
            </aside>
          ) : null}
          {debugCopy ? (
            <aside
              aria-label={t(m.debugBannerRegion)}
              className="mt-5 flex flex-col items-start justify-between gap-3 rounded-2xl bg-[var(--app-status-warning-surface)]/75 px-4 py-3.5 sm:flex-row sm:items-center"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <Icon
                  className="mt-0.5 shrink-0 text-app-warning"
                  icon={Alert02Icon}
                  size={16}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-app-warning">
                    {debugCopy.title}
                  </p>
                  <p className="mt-0.5 text-sm text-muted-foreground">
                    {debugCopy.body}
                  </p>
                </div>
              </div>
            </aside>
          ) : null}
          {blocker && blockerCopy ? (
            <aside
              aria-label={t(m.hostBlockerRegion)}
              className={cn(
                "mt-5 flex flex-col items-start justify-between gap-3 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center",
                blocker.code === "GPU_UNSUPPORTED"
                  ? "bg-muted/50"
                  : "bg-[var(--app-status-warning-surface)]/75",
              )}
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <Icon
                  className={cn(
                    "mt-0.5 shrink-0",
                    blocker.code === "GPU_UNSUPPORTED"
                      ? "text-muted-foreground"
                      : "text-app-warning",
                  )}
                  icon={
                    blocker.code === "GPU_UNSUPPORTED"
                      ? InformationCircleIcon
                      : Alert02Icon
                  }
                  size={16}
                />
                <div className="min-w-0 flex-1">
                  <p
                    className={cn(
                      "text-sm font-medium",
                      blocker.code === "GPU_UNSUPPORTED"
                        ? "text-foreground"
                        : "text-app-warning",
                    )}
                  >
                    {blockerCopy.title}
                  </p>
                  <p className="mt-0.5 text-sm text-muted-foreground">
                    {blockerCopy.body}
                  </p>
                </div>
              </div>
              {blocker.code === "GPU_UNSUPPORTED" ? (
                onSwitchToByok && !readOnly ? (
                  <Button
                    className="shrink-0"
                    onClick={onSwitchToByok}
                    size="compact"
                    tone="primary"
                  >
                    {t(m.switchToByok)}
                  </Button>
                ) : null
              ) : blocker.code === "DRIVER_UPDATE_REQUIRED" ? (
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button
                    onClick={() =>
                      setDialog({
                        kind: "updateDriver",
                        reason: blocker,
                      })
                    }
                    size="compact"
                    tone="primary"
                  >
                    {t(m.updateDriverAction)}
                  </Button>
                  {!offline && !readOnly ? (
                    <Button
                      loading={rechecking}
                      onClick={onRefresh}
                      size="compact"
                      tone="subtle"
                    >
                      {t(m.recheckMemory)}
                    </Button>
                  ) : null}
                </div>
              ) : !offline && !readOnly ? (
                <Button
                  className="shrink-0"
                  loading={rechecking}
                  onClick={onRefresh}
                  size="compact"
                  tone="subtle"
                >
                  {t(m.recheckMemory)}
                </Button>
              ) : null}
            </aside>
          ) : null}
          {entries.length === 0 ? (
            <>
              <EmptyState title={t(m.noModelsTitle)}>
                {t(m.noModelsBody, { name })}
              </EmptyState>
              {showVoiceModels ? (
                <section
                  aria-label={t(voiceSettingsMessages.modelsTabVoice)}
                  className="mt-6 grid gap-4"
                >
                  <VoiceLocalModelsSection
                    compact
                    computerId={computerId}
                    computerName={name}
                    computerOffline={offline}
                    headingLevel="h2"
                    onSwitchToCloud={onSwitchToCloud}
                    tenantId={tenantId}
                  />
                  <VoiceLocalTtsModelsSection
                    computerId={computerId}
                    computerName={name}
                    computerOffline={offline}
                    headingLevel="h2"
                    tenantId={tenantId}
                  />
                </section>
              ) : null}
            </>
          ) : (
            <section aria-label={t(m.title)} className="mt-6 grid gap-6">
              {sections.spotlightPosition === "top" ? spotlightNode : null}
              {sections.onComputer.length > 0 ? (
                <div className="grid gap-2">
                  <h2 className="px-1 text-xs font-medium text-muted-foreground">
                    {t(m.sectionOnComputer)}
                  </h2>
                  <div className="divide-y divide-border/50 overflow-hidden rounded-2xl bg-card shadow-sm">
                    {sections.onComputer.map((group) =>
                      renderModelGroup(group),
                    )}
                  </div>
                </div>
              ) : null}
              {availableCatalog.length > 0 || showVoiceModels ? (
                <div className="grid gap-4">
                  <h2 className="px-1 text-xs font-medium text-muted-foreground">
                    {t(m.sectionAvailable)}
                  </h2>
                  {showVoiceModels ? (
                    <>
                      {availableCatalog.length > 0 ? (
                        <div className="grid gap-2">
                          <h3 className="px-1 text-xs font-medium text-muted-foreground">
                            {t(m.sectionMainModel)}
                          </h3>
                          <div className="divide-y divide-border/50 overflow-hidden rounded-2xl bg-card shadow-sm">
                            {availableCatalog.map((group) =>
                              renderModelGroup(group),
                            )}
                          </div>
                        </div>
                      ) : null}
                      <div className="grid gap-4">
                        <VoiceLocalModelsSection
                          compact
                          computerId={computerId}
                          computerName={name}
                          computerOffline={offline}
                          headingLevel="h3"
                          onSwitchToCloud={onSwitchToCloud}
                          tenantId={tenantId}
                        />
                        <VoiceLocalTtsModelsSection
                          computerId={computerId}
                          computerName={name}
                          computerOffline={offline}
                          headingLevel="h3"
                          tenantId={tenantId}
                        />
                      </div>
                    </>
                  ) : (
                    <div className="divide-y divide-border/50 overflow-hidden rounded-2xl bg-card shadow-sm">
                      {availableCatalog.map((group) => renderModelGroup(group))}
                    </div>
                  )}
                </div>
              ) : null}
              {sections.spotlightPosition === "afterAvailable"
                ? spotlightNode
                : null}
            </section>
          )}
        </>
      )}

      {dialog?.kind === "advanced" ? (
        <AdvancedDialog
          isLocalDesktop={isLocalDesktop}
          onClose={() => setDialog(null)}
          tenantId={tenantId}
          view={view}
        />
      ) : null}
      {dialog?.kind === "updateDriver" ? (
        <UpdateDriverDialog
          isLocalDesktop={isLocalDesktop}
          model={dialogEntry?.model}
          offline={offline}
          onClose={() => setDialog(null)}
          onRecheck={!offline && !readOnly ? onRefresh : undefined}
          reason={dialog.reason}
          rechecking={rechecking}
          view={view}
        />
      ) : null}
      {dialogEntry && makeRoom ? (
        <MakeRoomDialog
          assignableAgents={canSwitchAgents ? assignableAgents : []}
          check={makeRoom}
          disabled={!confirmable(dialogEntry, "load")}
          entry={dialogEntry}
          onClose={() => setDialog(null)}
          onConfirm={(unloadFirst, switchAgentIds) => {
            completedSwitchKeyRef.current = null;
            const switchSource =
              dialog?.kind === "makeRoom" && Boolean(dialog.switchSource);
            const nextAgentIds = canSwitchAgents ? switchAgentIds : [];
            setPendingSwitch(
              switchSource || nextAgentIds.length
                ? {
                    agentIds: nextAgentIds,
                    modelId: dialogEntry.model.id,
                    switchSource,
                  }
                : null,
            );
            act({
              action: "load",
              modelId: dialogEntry.model.id,
              unloadFirst,
            });
          }}
          onForceLoad={(unloadFirst, switchAgentIds) => {
            completedSwitchKeyRef.current = null;
            const switchSource =
              dialog?.kind === "makeRoom" && Boolean(dialog.switchSource);
            const nextAgentIds = canSwitchAgents ? switchAgentIds : [];
            setPendingSwitch(
              switchSource || nextAgentIds.length
                ? {
                    agentIds: nextAgentIds,
                    modelId: dialogEntry.model.id,
                    switchSource,
                  }
                : null,
            );
            act({
              action: "load",
              force: true,
              modelId: dialogEntry.model.id,
              unloadFirst,
            });
          }}
          onRecheck={!offline && !readOnly ? onRefresh : undefined}
          rechecking={rechecking}
          showEngineBadge={sections.showEngineBadge}
          switchSource={
            dialog?.kind === "makeRoom" && Boolean(dialog.switchSource)
          }
          view={view}
        />
      ) : null}
      {dialogEntry && dialog?.kind === "unload" ? (
        <UnloadModelDialog
          assignableAgents={assignableAgents}
          disabled={!confirmable(dialogEntry, "unload")}
          entry={dialogEntry}
          onClose={() => setDialog(null)}
          onConfirm={() =>
            act({ action: "unload", modelId: dialogEntry.model.id })
          }
          showEngineBadge={sections.showEngineBadge}
          view={view}
        />
      ) : null}
      {dialogEntry && dialog?.kind === "remove" ? (
        <RemoveModelDialog
          assignableAgents={assignableAgents}
          disabled={!confirmable(dialogEntry, "remove")}
          entry={dialogEntry}
          onClose={() => setDialog(null)}
          onConfirm={() =>
            act({ action: "remove", modelId: dialogEntry.model.id })
          }
          showEngineBadge={sections.showEngineBadge}
          view={view}
        />
      ) : null}
      {dialogEntry && dialog?.kind === "upgradeEngine" ? (
        <UpgradeEngineDialog
          assignableAgents={assignableAgents}
          busyAgents={dialog.busyAgents}
          busyCode={dialog.busyCode}
          disabled={
            offline ||
            readOnly ||
            requests.has(dialogEntry.model.id) ||
            (dialogEntry.status !== "loaded" && dialogEntry.status !== "idle")
          }
          entry={dialogEntry}
          onClose={() => setDialog(null)}
          onConfirm={() =>
            act({ action: "upgrade_engine", modelId: dialogEntry.model.id })
          }
          onDeferUntilIdle={() =>
            act({
              action: "upgrade_engine",
              deferUntilIdle: true,
              modelId: dialogEntry.model.id,
            })
          }
          onForceTerminate={() =>
            act({
              action: "upgrade_engine",
              forceTerminate: true,
              modelId: dialogEntry.model.id,
            })
          }
          view={view}
        />
      ) : null}
    </>
  );
}
