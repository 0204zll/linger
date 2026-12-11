import {
  Alert02Icon,
  AlertCircleIcon,
  ArrowUp02Icon,
  Cancel01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatBytes } from "@/lib/format-bytes";

import { localModelsMessages as m } from "./local-models.messages";
import {
  invalidateOfflineComputer,
  localModelsQueryKey,
  type LocalModelsView,
} from "./local-models-queries";

type Schemas = components["schemas"];
export type LocalModelsKitUpdateView = Schemas["LocalModelsKitUpdateView"];
export type LocalModelsKitUpdateStatus = Schemas["LocalModelsKitUpdateStatus"];
export type LocalModelsKitUpdateActionRequest =
  Schemas["LocalModelsKitUpdateActionRequest"];
export type LocalModelsKitUpdateActionResponse =
  Schemas["LocalModelsKitUpdateActionResponse"];

const kitUpdatePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update";
const kitUpdateActionsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update/actions";

const BANNER_STATES = new Set<LocalModelsKitUpdateStatus["state"]>([
  "available",
  "incompatible",
  "downloading",
  "verifying",
  "waiting_for_jobs",
  "activating",
  "rolled_back",
  "failed",
]);

const BUSY_STATES = new Set<LocalModelsKitUpdateStatus["state"]>([
  "checking",
  "downloading",
  "verifying",
  "waiting_for_jobs",
  "activating",
]);

const TRANSFER_STATES = new Set<LocalModelsKitUpdateStatus["state"]>([
  "downloading",
  "verifying",
  "waiting_for_jobs",
  "activating",
]);

const kitActionRefusals: Record<
  Schemas["LocalModelsKitErrorCode"],
  Message<string>
> = {
  LOCAL_COMPUTER_OFFLINE: m.kitRefusalOffline,
  LOCAL_MODELS_KIT_ACTION_FAILED: m.kitRefusalFailed,
  LOCAL_MODELS_KIT_ACTION_FORBIDDEN: m.kitRefusalForbidden,
  LOCAL_MODELS_KIT_ACTION_UNCONFIRMED: m.kitRefusalUnconfirmed,
  LOCAL_MODELS_KIT_NO_ROLLBACK_TARGET: m.kitRefusalNoRollbackTarget,
  LOCAL_MODELS_KIT_SERVICE_UNAVAILABLE: m.kitRefusalServiceUnavailable,
  LOCAL_MODELS_KIT_UNSUPPORTED: m.kitRefusalUnsupported,
  LOCAL_MODELS_KIT_UPDATE_DISABLED: m.kitRefusalDisabled,
  LOCAL_MODELS_KIT_UPDATE_IN_PROGRESS: m.kitRefusalInProgress,
};

/**
 * Nested under `localModelsQueryKey(tenantId, computerId)` so existing
 * `local-models` and `computers` SSE invalidation hints refresh kit update
 * status without adding code to the initial app bundle.
 */
function localModelsKitUpdateQueryKey(tenantId: string, computerId: string) {
  return [...localModelsQueryKey(tenantId, computerId), "kit-update"] as const;
}

function localModelsKitUpdateQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(kitUpdatePath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localModelsKitUpdateQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
  });
}

function actOnLocalComputerModelsKitUpdate(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: LocalModelsKitUpdateActionRequest,
) {
  return teamHubData(
    client.api.POST(kitUpdateActionsPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

function kitActionErrorCopy(code: string | undefined, t: Translate): string {
  if (code === "LOCAL_COMPUTER_NOT_FOUND") {
    return t(m.refusalComputerNotFound);
  }
  return t(
    code && Object.hasOwn(kitActionRefusals, code)
      ? kitActionRefusals[code as keyof typeof kitActionRefusals]
      : m.somethingWentWrong,
  );
}

function selectReleaseNotes(
  notes: Record<string, string[]> | undefined,
  language: string,
): readonly string[] {
  if (!notes) return [];
  const exact = notes[language];
  if (exact && exact.length > 0) return exact;
  const baseLang = language.split("-")[0];
  if (baseLang) {
    for (const [locale, bullets] of Object.entries(notes)) {
      if (
        (locale === baseLang || locale.startsWith(`${baseLang}-`)) &&
        bullets.length > 0
      ) {
        return bullets;
      }
    }
  }
  const english = notes.en ?? notes["en-US"];
  if (english && english.length > 0) return english;
  for (const bullets of Object.values(notes)) {
    if (bullets.length > 0) return bullets;
  }
  return [];
}

function bannerSummaryCopy(notes: readonly string[], t: Translate): string {
  const firstNote = notes[0]?.replace(/^[\s•*-]+/u, "").trim();
  return firstNote || t(m.kitUpdateAvailableSummaryFallback);
}

function kitStateSummary(
  status: LocalModelsKitUpdateStatus,
  t: Translate,
): string {
  switch (status.state) {
    case "idle":
      return t(m.kitStateIdle);
    case "checking":
      return t(m.kitStateChecking);
    case "up_to_date":
      return t(m.kitStateUpToDate);
    case "available":
      return status.available_version
        ? t(m.kitStateAvailable, { version: status.available_version })
        : t(m.kitStateAvailableGeneric);
    case "incompatible":
      return status.min_linger_version
        ? t(m.kitStateIncompatible, { minVersion: status.min_linger_version })
        : t(m.kitStateIncompatibleGeneric);
    case "downloading":
      return t(m.kitStateDownloading);
    case "verifying":
      return t(m.kitStateVerifying);
    case "waiting_for_jobs":
      return t(m.kitStateWaitingForJobs);
    case "activating":
      return t(m.kitStateActivating);
    case "rolled_back":
      return status.rolled_back_to
        ? t(m.kitStateRolledBack, { version: status.rolled_back_to })
        : t(m.kitStateRolledBackGeneric);
    case "failed":
      return t(m.kitStateFailed);
    case "disabled":
      return t(m.kitStateDisabled);
  }
}

function useLocalModelsKitAction(tenantId: string, computerId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation<
    LocalModelsKitUpdateActionResponse,
    Error,
    LocalModelsKitUpdateActionRequest
  >({
    mutationFn: (body) =>
      actOnLocalComputerModelsKitUpdate(client, tenantId, computerId, body),
    onError: (error) => {
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        return invalidateOfflineComputer(queryClient, tenantId, computerId);
      }
      return undefined;
    },
    onSuccess: (response) => {
      if (response.action === "dismiss" && response.status) {
        queryClient.setQueryData<LocalModelsKitUpdateView>(
          localModelsKitUpdateQueryKey(tenantId, computerId),
          (previous) =>
            previous
              ? {
                  ...previous,
                  status: response.status,
                  supported: true,
                }
              : previous,
        );
      }
      return queryClient.invalidateQueries({
        queryKey: localModelsKitUpdateQueryKey(tenantId, computerId),
      });
    },
  });
}

function KitUpdateBannerBody({
  isAutoRollback,
  notes,
  status,
  t,
}: {
  isAutoRollback: boolean;
  notes: readonly string[];
  status: LocalModelsKitUpdateStatus;
  t: Translate;
}) {
  const totalBytes = status.download_bytes ?? 0;
  const downloadedBytes = status.downloaded_bytes ?? 0;
  const speedBps = status.speed_bps ?? 0;
  const progressPct =
    totalBytes > 0
      ? Math.min(
          100,
          Math.max(0, Math.round((downloadedBytes / totalBytes) * 100)),
        )
      : undefined;

  switch (status.state) {
    case "available":
      return (
        <>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <p className="text-sm font-medium tracking-[-0.01em] text-foreground">
              {t(m.kitUpdateAvailableTitle)}
            </p>
            {totalBytes > 0 ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {formatBytes(totalBytes)}
              </span>
            ) : null}
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {bannerSummaryCopy(notes, t)}
          </p>
        </>
      );
    case "incompatible":
      return (
        <>
          <p className="text-sm font-medium tracking-[-0.01em] text-foreground">
            {t(m.kitUpdateIncompatibleTitle)}
          </p>
          <p className="text-xs text-muted-foreground">
            {status.min_linger_version
              ? t(m.kitUpdateIncompatibleBody, {
                  minVersion: status.min_linger_version,
                })
              : t(m.kitUpdateIncompatibleBodyGeneric)}
          </p>
        </>
      );
    case "downloading":
      return (
        <>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
            <p className="text-sm font-medium tracking-[-0.01em] text-foreground">
              {t(m.kitUpdateDownloadingTitle)}
            </p>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
              {totalBytes > 0 ? (
                <span>
                  {t(m.kitUpdateDownloadProgress, {
                    downloaded: formatBytes(downloadedBytes),
                    total: formatBytes(totalBytes),
                  })}
                </span>
              ) : null}
              {progressPct !== undefined ? (
                <span className="font-medium text-foreground/80">
                  {t(m.percent, { percent: String(progressPct) })}
                </span>
              ) : null}
              {speedBps > 0 ? (
                <span>{t(m.perSecond, { size: formatBytes(speedBps) })}</span>
              ) : null}
            </div>
          </div>
          {progressPct !== undefined ? (
            <div
              aria-valuemax={100}
              aria-valuemin={0}
              aria-valuenow={progressPct}
              className="mt-2 h-1 w-full overflow-hidden rounded-full bg-border/80"
              role="progressbar"
            >
              <div
                className="h-full w-full origin-left rounded-full bg-primary transition-transform duration-300 motion-reduce:transition-none"
                style={{ transform: `scaleX(${progressPct / 100})` }}
              />
            </div>
          ) : null}
        </>
      );
    case "verifying":
      return (
        <>
          <p
            className="text-sm font-medium tracking-[-0.01em] text-foreground"
            role="status"
          >
            {t(m.kitUpdateVerifyingTitle)}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(m.kitUpdateVerifyingBody)}
          </p>
        </>
      );
    case "waiting_for_jobs":
      return (
        <>
          <p
            className="text-sm font-medium tracking-[-0.01em] text-foreground"
            role="status"
          >
            {t(m.kitUpdateWaitingForJobsTitle)}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(m.kitUpdateWaitingForJobsBody)}
          </p>
        </>
      );
    case "activating":
      return (
        <>
          <p
            className="text-sm font-medium tracking-[-0.01em] text-foreground"
            role="status"
          >
            {t(m.kitUpdateActivatingTitle)}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(m.kitUpdateActivatingBody)}
          </p>
        </>
      );
    case "rolled_back":
      return isAutoRollback ? (
        <>
          <p className="text-sm font-medium tracking-[-0.01em] text-foreground">
            {status.rolled_back_from && status.rolled_back_to
              ? t(m.kitUpdateRolledBackTitle, {
                  from: status.rolled_back_from,
                  to: status.rolled_back_to,
                })
              : t(m.kitUpdateRolledBackTitleGeneric)}
          </p>
          <p className="text-xs text-muted-foreground">
            {status.error_message || t(m.kitUpdateRolledBackBody)}
          </p>
        </>
      ) : (
        <>
          <p className="text-sm font-medium tracking-[-0.01em] text-foreground">
            {status.rolled_back_from && status.rolled_back_to
              ? t(m.kitUpdateManualRolledBackTitle, {
                  from: status.rolled_back_from,
                  to: status.rolled_back_to,
                })
              : t(m.kitUpdateManualRolledBackTitleGeneric)}
          </p>
          <p className="text-xs text-muted-foreground">
            {status.rolled_back_from
              ? t(m.kitUpdateManualRolledBackBody, {
                  from: status.rolled_back_from,
                })
              : t(m.kitUpdateManualRolledBackBodyGeneric)}
          </p>
        </>
      );
    case "failed":
      return (
        <>
          <p className="text-sm font-medium tracking-[-0.01em] text-foreground">
            {t(m.kitUpdateFailedTitle)}
          </p>
          <p className="text-xs text-muted-foreground">
            {status.error_message || t(m.kitUpdateFailedBody)}
          </p>
        </>
      );
    default:
      return null;
  }
}

export function LocalModelsKitUpdateBanner({
  computerId,
  offline,
  tenantId,
}: {
  computerId: string;
  offline: boolean;
  tenantId: string;
}) {
  const translation = useTranslation();
  const t = translation.t;
  const { client } = useTeamHubRuntime();
  const query = useQuery(
    localModelsKitUpdateQueryOptions(client, tenantId, computerId),
  );
  const action = useLocalModelsKitAction(tenantId, computerId);

  const view = query.data;
  const status = view?.status;
  if (
    offline ||
    !view ||
    !view.viewer_is_owner ||
    !view.online ||
    !view.supported ||
    !status ||
    !BANNER_STATES.has(status.state)
  ) {
    return null;
  }

  const errorCode = action.isError
    ? action.error instanceof TeamHubError
      ? action.error.code
      : undefined
    : undefined;
  const pendingAction = action.isPending ? action.variables?.action : undefined;
  const isAutoRollback =
    status.state === "rolled_back" && Boolean(status.error_code);
  const isWarning = status.state === "incompatible" || isAutoRollback;
  const isFailure = status.state === "failed";
  const isTransferring = TRANSFER_STATES.has(status.state);

  const notes = selectReleaseNotes(status.release_notes, translation.language);

  return (
    <section
      aria-label={t(m.kitUpdateBannerRegion)}
      className={cn(
        // An outer ring, like the Settings card outline, so the banner and a
        // card in the same place share their edges.
        "mt-4 rounded-2xl px-4 py-3 ring-1",
        isFailure
          ? "bg-[var(--app-status-danger-surface)] ring-[var(--app-status-danger-border)]"
          : isWarning
            ? "bg-[var(--app-status-warning-surface)] ring-[var(--app-status-warning-border)]"
            : "bg-muted/50 ring-border/80",
      )}
      data-kit-update-banner={status.state}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div
            aria-hidden
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-xl border",
              isFailure
                ? "border-[var(--app-status-danger-border)] bg-card text-destructive"
                : isWarning
                  ? "border-[var(--app-status-warning-border)] bg-card text-app-warning"
                  : "border-border/70 bg-card text-foreground shadow-outline",
            )}
          >
            {isTransferring ? (
              <Spinner size={14} />
            ) : (
              <Icon
                icon={
                  isFailure
                    ? AlertCircleIcon
                    : isWarning
                      ? Alert02Icon
                      : ArrowUp02Icon
                }
                size={15}
              />
            )}
          </div>

          <div className="min-w-0 flex-1 space-y-0.5">
            <KitUpdateBannerBody
              isAutoRollback={isAutoRollback}
              notes={notes}
              status={status}
              t={t}
            />
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-1.5 sm:justify-start">
          {status.state === "available" ? (
            <button
              aria-busy={pendingAction === "apply" || undefined}
              className="inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-full border border-border-hover bg-card px-3.5 text-xs font-medium text-foreground shadow-outline transition-[color,background-color,border-color,transform] duration-150 hover:border-primary hover:bg-primary hover:text-primary-foreground active:scale-(--chat-press-scale) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none motion-reduce:active:scale-100 disabled:pointer-events-none disabled:opacity-50"
              disabled={action.isPending}
              onClick={() => action.mutate({ action: "apply" })}
              type="button"
            >
              {pendingAction === "apply" ? <Spinner size={13} /> : null}
              {pendingAction === "apply"
                ? t(m.kitUpdateActionUpdating)
                : t(m.kitUpdateActionUpdate)}
            </button>
          ) : null}

          {isAutoRollback ? (
            <Button
              disabled={action.isPending}
              loading={pendingAction === "apply"}
              onClick={() =>
                action.mutate({ action: "apply", force_retry: true })
              }
              size="compact"
              tone="subtle"
            >
              {t(m.kitUpdateActionRetry)}
            </Button>
          ) : null}

          {status.state === "failed" ? (
            <Button
              disabled={action.isPending}
              loading={pendingAction === "check"}
              onClick={() => action.mutate({ action: "check" })}
              size="compact"
              tone="subtle"
            >
              {t(m.kitUpdateActionRetry)}
            </Button>
          ) : null}

          {status.state === "available" ||
          status.state === "incompatible" ||
          status.state === "rolled_back" ||
          status.state === "failed" ? (
            <button
              aria-label={t(m.kitUpdateActionDismiss)}
              className="inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
              data-voice-close=""
              disabled={action.isPending}
              onClick={() => action.mutate({ action: "dismiss" })}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          ) : null}
        </div>
      </div>

      {action.isError ? (
        <div className="mt-2.5">
          <FormFeedback tone="danger">
            {kitActionErrorCopy(errorCode, t)}
          </FormFeedback>
        </div>
      ) : null}
    </section>
  );
}

/**
 * The engine update control in a Computer's details: only Check for updates
 * until a check in this opening of the dialog finds an update, then Update;
 * a check that finds none says so in a line. Closing the dialog forgets it.
 */
export function LocalModelsKitDetailsSection({
  tenantId,
  view,
}: {
  tenantId: string;
  view: LocalModelsView;
}) {
  const t = useTranslation().t;
  const { client } = useTeamHubRuntime();
  const computerId = view.computer.computer_id;
  const query = useQuery(
    localModelsKitUpdateQueryOptions(client, tenantId, computerId),
  );
  const action = useLocalModelsKitAction(tenantId, computerId);
  const [checked, setChecked] = useState(false);
  // The Computer accepts a check or update at once and runs it after, so it
  // stays under way until a snapshot newer than the one it was sent against.
  const [sentFrom, setSentFrom] = useState<{
    action: "apply" | "check";
    observedAt?: string;
  }>();

  const kitView = query.data;
  const status = kitView?.status;
  if (!kitView?.supported || !status) {
    return null;
  }

  const isBusy = BUSY_STATES.has(status.state);
  const canAct =
    kitView.viewer_is_owner && kitView.online && status.state !== "disabled";
  if (!canAct) return null;
  const pendingAction = action.isPending ? action.variables?.action : undefined;
  const errorCode = action.isError
    ? action.error instanceof TeamHubError
      ? action.error.code
      : undefined
    : undefined;
  const awaitingSnapshot = kitView.observed_at === sentFrom?.observedAt;
  const checking =
    pendingAction === "check" ||
    status.state === "checking" ||
    (sentFrom?.action === "check" && awaitingSnapshot);
  const updating =
    pendingAction === "apply" ||
    TRANSFER_STATES.has(status.state) ||
    (sentFrom?.action === "apply" && awaitingSnapshot);
  const offerUpdate =
    updating || (checked && !checking && status.state === "available");
  const checkResult =
    checked && !checking && !offerUpdate
      ? status.state === "idle"
        ? t(m.kitStateUpToDate)
        : kitStateSummary(status, t)
      : null;

  return (
    <section data-kit-details-section="">
      <div className="flex flex-wrap items-center gap-2">
        {offerUpdate ? (
          <Button
            disabled={action.isPending || updating}
            loading={updating}
            onClick={() => {
              action.mutate(
                { action: "apply" },
                {
                  onSuccess: () =>
                    setSentFrom({
                      action: "apply",
                      observedAt: kitView.observed_at,
                    }),
                },
              );
            }}
            size="compact"
            tone="primary"
          >
            {updating
              ? t(m.kitUpdateActionUpdating)
              : t(m.kitUpdateActionUpdate)}
          </Button>
        ) : checkResult ? (
          <p className="text-xs text-muted-foreground" role="status">
            {checkResult}
          </p>
        ) : (
          <Button
            disabled={isBusy || action.isPending}
            loading={checking}
            onClick={() => {
              action.mutate(
                { action: "check" },
                {
                  onSuccess: () => {
                    setChecked(true);
                    setSentFrom({
                      action: "check",
                      observedAt: kitView.observed_at,
                    });
                  },
                },
              );
            }}
            size="compact"
            tone="subtle"
          >
            {checking ? null : <Icon icon={RefreshIcon} size={14} />}
            {checking
              ? t(m.kitUpdateActionChecking)
              : t(m.kitUpdateActionCheck)}
          </Button>
        )}
      </div>

      {action.isError ? (
        <div className="mt-2.5">
          <FormFeedback tone="danger">
            {kitActionErrorCopy(errorCode, t)}
          </FormFeedback>
        </div>
      ) : null}
    </section>
  );
}
