import {
  Alert02Icon,
  AlertCircleIcon,
  Cancel01Icon,
  InformationCircleIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { relativeTime } from "@/features/local-computer/computer-relative-time";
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
export type LocalModelsKitOrigin = Schemas["LocalModelsKitOrigin"];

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

function formatEngineHighlights(
  engines: Record<string, string> | undefined,
): string | null {
  if (!engines) return null;
  const parts: string[] = [];
  for (const [name, version] of Object.entries(engines)) {
    if (name.trim() !== "" && version.trim() !== "") {
      parts.push(`${name} ${version}`);
    }
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function kitOriginLabel(origin: LocalModelsKitOrigin, t: Translate): string {
  switch (origin) {
    case "active":
      return t(m.kitOriginActive);
    case "bundled":
      return t(m.kitOriginBundled);
    case "dev":
      return t(m.kitOriginDev);
  }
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
  language,
  status,
  t,
}: {
  isAutoRollback: boolean;
  language: string;
  status: LocalModelsKitUpdateStatus;
  t: Translate;
}) {
  const notes = selectReleaseNotes(status.release_notes, language);
  const engineSummary = formatEngineHighlights(status.available_engines);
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
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <p className="text-sm font-medium text-foreground">
              {status.available_version
                ? t(m.kitUpdateAvailableTitle, {
                    version: status.available_version,
                  })
                : t(m.kitUpdateAvailableTitleGeneric)}
            </p>
            {totalBytes > 0 ? (
              <span className="text-xs text-muted-foreground">
                {t(m.kitUpdateDownloadSize, {
                  size: formatBytes(totalBytes),
                })}
              </span>
            ) : null}
          </div>
          {engineSummary ? (
            <p className="text-xs text-muted-foreground">{engineSummary}</p>
          ) : null}
          {notes.length > 0 ? (
            <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
              {notes.slice(0, 3).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : null}
        </>
      );
    case "incompatible":
      return (
        <>
          <p className="text-sm font-medium text-foreground">
            {status.available_version
              ? t(m.kitUpdateIncompatibleTitle, {
                  version: status.available_version,
                })
              : t(m.kitUpdateIncompatibleTitleGeneric)}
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium text-foreground">
              {status.available_version
                ? t(m.kitUpdateDownloadingTitle, {
                    version: status.available_version,
                  })
                : t(m.kitUpdateDownloadingTitleGeneric)}
            </p>
            <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums text-muted-foreground">
              {totalBytes > 0 ? (
                <span>
                  {t(m.kitUpdateDownloadProgress, {
                    downloaded: formatBytes(downloadedBytes),
                    total: formatBytes(totalBytes),
                  })}
                </span>
              ) : null}
              {progressPct !== undefined ? (
                <span>{t(m.percent, { percent: String(progressPct) })}</span>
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
              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
            >
              <div
                className="h-full w-full origin-left rounded-full bg-primary transition-transform duration-300"
                style={{ transform: `scaleX(${progressPct / 100})` }}
              />
            </div>
          ) : null}
        </>
      );
    case "verifying":
      return (
        <p className="text-sm font-medium text-foreground" role="status">
          {t(m.kitUpdateVerifyingTitle)}
        </p>
      );
    case "waiting_for_jobs":
      return (
        <p className="text-sm font-medium text-foreground" role="status">
          {t(m.kitUpdateWaitingForJobsTitle)}
        </p>
      );
    case "activating":
      return (
        <p className="text-sm font-medium text-foreground" role="status">
          {t(m.kitUpdateActivatingTitle)}
        </p>
      );
    case "rolled_back":
      return isAutoRollback ? (
        <>
          <p className="text-sm font-medium text-foreground">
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
          <p className="text-sm font-medium text-foreground">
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
          <p className="text-sm font-medium text-foreground">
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

/**
 * Actionable banner shown on the Local model tab only to the Computer owner
 * when the Computer is online, supports decoupled localmodels kit updates, and
 * has an update, progress, incompatibility, rollback, or failure to report.
 */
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

  return (
    <section
      aria-label={t(m.kitUpdateBannerRegion)}
      className={cn(
        "mt-4 rounded-2xl border px-4 py-3.5",
        isFailure
          ? "border-destructive/30 bg-destructive/5"
          : isWarning
            ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]"
            : "border-border/70 bg-card shadow-sm",
      )}
      data-kit-update-banner={status.state}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <Icon
            className={cn(
              "mt-0.5 shrink-0",
              isFailure
                ? "text-destructive"
                : isWarning
                  ? "text-app-warning"
                  : "text-muted-foreground",
            )}
            icon={
              isFailure
                ? AlertCircleIcon
                : isWarning
                  ? Alert02Icon
                  : InformationCircleIcon
            }
            size={16}
          />
          <div className="min-w-0 flex-1 space-y-1.5">
            <KitUpdateBannerBody
              isAutoRollback={isAutoRollback}
              language={translation.language}
              status={status}
              t={t}
            />
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {status.state === "available" ? (
            <Button
              disabled={action.isPending}
              loading={pendingAction === "apply"}
              onClick={() => action.mutate({ action: "apply" })}
              size="compact"
              tone="primary"
            >
              {pendingAction === "apply"
                ? t(m.kitUpdateActionUpdating)
                : t(m.kitUpdateActionUpdate)}
            </Button>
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
              className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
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

function KitDetailFact({
  bordered = true,
  children,
  label,
}: {
  bordered?: boolean;
  children: ReactNode;
  label: string;
}) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-4 py-2.5 text-sm",
        bordered && "border-t border-border/50",
      )}
    >
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="flex min-w-0 items-center justify-end gap-1.5 text-right text-foreground">
        {children}
      </span>
    </div>
  );
}

/**
 * Localmodels kit version, origin, and manual update/rollback controls shown
 * inside the Computer Details dialog when the Computer supports decoupled kit
 * updates.
 */
export function LocalModelsKitDetailsSection({
  tenantId,
  view,
}: {
  tenantId: string;
  view: LocalModelsView;
}) {
  const translation = useTranslation();
  const t = translation.t;
  const { client } = useTeamHubRuntime();
  const computerId = view.computer.computer_id;
  const query = useQuery(
    localModelsKitUpdateQueryOptions(client, tenantId, computerId),
  );
  const action = useLocalModelsKitAction(tenantId, computerId);
  const [confirmingRollbackFor, setConfirmingRollbackFor] = useState<
    string | null
  >(null);

  const kitView = query.data;
  const status = kitView?.status;
  if (!kitView?.supported || !status) {
    return null;
  }

  const isBusy = BUSY_STATES.has(status.state);
  const canAct =
    kitView.viewer_is_owner && kitView.online && status.state !== "disabled";
  const canRollback = canAct && !isBusy && status.current_origin === "active";
  const showRollbackConfirm =
    canRollback && confirmingRollbackFor === computerId;
  const pendingAction = action.isPending ? action.variables?.action : undefined;
  const errorCode = action.isError
    ? action.error instanceof TeamHubError
      ? action.error.code
      : undefined
    : undefined;

  return (
    <section data-kit-details-section="">
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">
        {t(m.kitDetailsHeading)}
      </h3>
      <div className="rounded-2xl bg-muted/35 px-3.5">
        <KitDetailFact bordered={false} label={t(m.kitDetailsVersion)}>
          <span className="tabular-nums">
            {status.current_version || t(m.kitDetailsVersionUnknown)}
          </span>
          {status.current_origin ? (
            <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
              {kitOriginLabel(status.current_origin, t)}
            </span>
          ) : null}
        </KitDetailFact>
        <KitDetailFact label={t(m.kitDetailsStatus)}>
          {kitStateSummary(status, t)}
        </KitDetailFact>
        {status.checked_at ? (
          <KitDetailFact label={t(m.kitDetailsLastChecked)}>
            {relativeTime(status.checked_at, translation)}
          </KitDetailFact>
        ) : null}
        {status.last_applied_at ? (
          <KitDetailFact label={t(m.kitDetailsLastUpdated)}>
            {relativeTime(status.last_applied_at, translation)}
          </KitDetailFact>
        ) : null}
      </div>

      {canAct ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button
            disabled={isBusy || action.isPending}
            loading={pendingAction === "check" || status.state === "checking"}
            onClick={() => {
              setConfirmingRollbackFor(null);
              action.mutate({ action: "check" });
            }}
            size="compact"
            tone="subtle"
          >
            {pendingAction === "check" || status.state === "checking" ? null : (
              <Icon icon={RefreshIcon} size={14} />
            )}
            {pendingAction === "check" || status.state === "checking"
              ? t(m.kitUpdateActionChecking)
              : t(m.kitUpdateActionCheck)}
          </Button>
          {status.state === "available" ? (
            <Button
              disabled={action.isPending}
              loading={pendingAction === "apply"}
              onClick={() => {
                setConfirmingRollbackFor(null);
                action.mutate({ action: "apply" });
              }}
              size="compact"
              tone="primary"
            >
              {pendingAction === "apply"
                ? t(m.kitUpdateActionUpdating)
                : t(m.kitUpdateActionUpdate)}
            </Button>
          ) : null}
          {canRollback && !showRollbackConfirm ? (
            <Button
              disabled={action.isPending}
              onClick={() => setConfirmingRollbackFor(computerId)}
              size="compact"
              tone="ghost"
            >
              {t(m.kitUpdateActionRollback)}
            </Button>
          ) : null}
        </div>
      ) : null}

      {showRollbackConfirm ? (
        <div
          aria-label={t(m.kitRollbackConfirmTitle)}
          className="mt-2.5 rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2.5"
          role="group"
        >
          <p className="text-xs font-medium text-foreground">
            {t(m.kitRollbackConfirmTitle)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {status.current_version
              ? t(m.kitRollbackConfirmBody, {
                  version: status.current_version,
                })
              : t(m.kitRollbackConfirmBodyGeneric)}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              data-voice-risk="confirm"
              disabled={action.isPending}
              loading={pendingAction === "rollback"}
              onClick={() =>
                action.mutate(
                  { action: "rollback" },
                  {
                    onSettled: () => setConfirmingRollbackFor(null),
                  },
                )
              }
              size="compact"
              tone="danger"
            >
              {pendingAction === "rollback"
                ? t(m.kitUpdateActionRollingBack)
                : t(m.kitRollbackConfirmAction)}
            </Button>
            <Button
              disabled={action.isPending}
              onClick={() => setConfirmingRollbackFor(null)}
              size="compact"
              tone="subtle"
            >
              {t(m.kitRollbackCancelAction)}
            </Button>
          </div>
        </div>
      ) : null}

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
