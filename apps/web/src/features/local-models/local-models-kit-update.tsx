import {
  Alert02Icon,
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowUp02Icon,
  Cancel01Icon,
  Copy01Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { relativeTime } from "@/features/local-computer/computer-relative-time";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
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

type RuntimeEngineGroup = "text" | "voice";

interface RuntimeEngineMeta {
  readonly group: RuntimeEngineGroup;
  readonly label: string;
  readonly order: number;
}

interface RuntimeEngineEntry {
  readonly availableVersion?: string;
  readonly group: RuntimeEngineGroup;
  readonly key: string;
  readonly label: string;
  readonly version: string;
}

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

const ENGINE_DISPLAY_META: Readonly<Record<string, RuntimeEngineMeta>> = {
  polystrata: { group: "text", label: "PolyStrata", order: 1 },
  "llama.cpp": { group: "text", label: "llama.cpp", order: 2 },
  "llama.cpp-mix": { group: "text", label: "llama.cpp-mix", order: 3 },
  "llama.cpp-prism": { group: "text", label: "llama.cpp-prism", order: 4 },
  strata: { group: "text", label: "Strata", order: 5 },
  mlx: { group: "text", label: "MLX", order: 6 },
  "whisper.cpp": { group: "voice", label: "whisper.cpp", order: 101 },
  "speech.cpp": { group: "voice", label: "speech.cpp", order: 102 },
};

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

function engineMetaFor(rawKey: string): RuntimeEngineMeta {
  const normalized = rawKey.trim().toLowerCase();
  if (Object.hasOwn(ENGINE_DISPLAY_META, normalized)) {
    return ENGINE_DISPLAY_META[normalized]!;
  }
  return { group: "text", label: rawKey.trim(), order: 50 };
}

function buildRuntimeEngineEntries(
  engines: Record<string, string> | undefined,
  availableEngines?: Record<string, string>,
): readonly RuntimeEngineEntry[] {
  if (!engines) return [];
  const entries: (RuntimeEngineEntry & { readonly order: number })[] = [];
  for (const [rawKey, rawVersion] of Object.entries(engines)) {
    const key = rawKey.trim();
    const version = rawVersion.trim();
    if (key === "" || version === "") continue;
    const meta = engineMetaFor(key);
    const rawTarget = availableEngines?.[rawKey] ?? availableEngines?.[key];
    const targetVersion = rawTarget?.trim();
    entries.push({
      ...(targetVersion && targetVersion !== version
        ? { availableVersion: targetVersion }
        : {}),
      group: meta.group,
      key,
      label: meta.label,
      order: meta.order,
      version,
    });
  }
  entries.sort((left, right) =>
    left.order !== right.order
      ? left.order - right.order
      : left.label.localeCompare(right.label),
  );
  return entries;
}

function bannerSummaryCopy(notes: readonly string[], t: Translate): string {
  const firstNote = notes[0]?.replace(/^[\s•*-]+/u, "").trim();
  return firstNote || t(m.kitUpdateAvailableSummaryFallback);
}

function formatRuntimeEnginesDiagnosticText({
  computerName,
  entries,
  originLabel,
  version,
}: {
  computerName: string;
  entries: readonly RuntimeEngineEntry[];
  originLabel?: string;
  version?: string;
}): string {
  const lines = [`Computer: ${computerName}`];
  if (version) {
    lines.push(
      originLabel
        ? `Local models engine: ${version} (${originLabel})`
        : `Local models engine: ${version}`,
    );
  }
  lines.push("Runtime engines:");
  for (const entry of entries) {
    const versionText = entry.availableVersion
      ? `${entry.version} -> ${entry.availableVersion}`
      : entry.version;
    lines.push(`  ${entry.label}: ${versionText}`);
  }
  return lines.join("\n");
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
  detailsOpen,
  isAutoRollback,
  notes,
  status,
  t,
}: {
  detailsOpen: boolean;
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
          <p
            className={cn(
              "text-xs text-muted-foreground",
              !detailsOpen && "truncate",
            )}
          >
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

function KitUpdateDisclosurePanel({
  availableVersion,
  engines,
  extraNotes,
  panelId,
  t,
}: {
  availableVersion?: string;
  engines: readonly RuntimeEngineEntry[];
  extraNotes: readonly string[];
  panelId: string;
  t: Translate;
}) {
  return (
    <div
      className="mt-3 border-t border-border/70 pt-3"
      data-kit-update-details=""
      id={panelId}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {engines.length > 0
            ? t(m.kitUpdateIncludedComponents, { count: engines.length })
            : t(m.kitUpdateDetailsHeading)}
        </span>
        {availableVersion ? (
          <span className="rounded-md bg-card px-2 py-0.5 font-(family-name:--app-font-mono) text-[11px] tabular-nums text-muted-foreground ring-1 ring-border/70">
            {availableVersion}
          </span>
        ) : null}
      </div>

      {extraNotes.length > 0 ? (
        <ul className="mb-2.5 space-y-1 text-xs text-muted-foreground">
          {extraNotes.map((line) => (
            <li className="flex items-start gap-2" key={line}>
              <span
                aria-hidden
                className="mt-1.5 size-1 shrink-0 rounded-full bg-muted-foreground/50"
              />
              <span>{line}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {engines.length > 0 ? (
        <div className="overflow-hidden rounded-xl border border-border/60 bg-card">
          <dl className="grid grid-cols-1 divide-y divide-border/50 sm:grid-cols-2 sm:divide-y-0">
            {engines.map((entry, index) => (
              <div
                className={cn(
                  "flex min-w-0 items-center justify-between gap-3 px-3 py-2",
                  index >= 2 && "sm:border-t sm:border-border/50",
                  index % 2 === 1 && "sm:border-l sm:border-border/50",
                )}
                key={entry.key}
              >
                <dt className="shrink-0 text-xs font-medium text-foreground">
                  {entry.label}
                </dt>
                <dd
                  className="min-w-0 truncate text-right font-(family-name:--app-font-mono) text-xs tabular-nums text-muted-foreground"
                  title={entry.version}
                >
                  {entry.version}
                </dd>
              </div>
            ))}
            {engines.length % 2 === 1 ? (
              <div
                aria-hidden
                className={cn(
                  "hidden sm:block sm:border-l sm:border-border/50",
                  engines.length > 2 && "sm:border-t sm:border-border/50",
                )}
              />
            ) : null}
          </dl>
        </div>
      ) : null}
    </div>
  );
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
  const [detailsOpenFor, setDetailsOpenFor] = useState<string | null>(null);
  const detailsPanelId = useId();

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
  const availableEngines = buildRuntimeEngineEntries(status.available_engines);
  const extraNotes = notes.slice(1, 4);
  const hasDisclosure =
    status.state === "available" &&
    (Boolean(status.available_version) ||
      availableEngines.length > 0 ||
      extraNotes.length > 0);
  const detailsOpen = hasDisclosure && detailsOpenFor === computerId;

  return (
    <section
      aria-label={t(m.kitUpdateBannerRegion)}
      className={cn(
        "mt-4 rounded-2xl border px-4 py-3",
        isFailure
          ? "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)]"
          : isWarning
            ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]"
            : "border-border/80 bg-muted/50",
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
              detailsOpen={detailsOpen}
              isAutoRollback={isAutoRollback}
              notes={notes}
              status={status}
              t={t}
            />
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-1.5 sm:justify-start">
          {hasDisclosure ? (
            <button
              aria-controls={detailsPanelId}
              aria-expanded={detailsOpen}
              className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-full px-2.5 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
              onClick={() =>
                setDetailsOpenFor((current) =>
                  current === computerId ? null : computerId,
                )
              }
              type="button"
            >
              <span>{t(m.kitUpdateActionDetails)}</span>
              <Icon
                className={cn(
                  "transition-transform duration-150 motion-reduce:transition-none",
                  detailsOpen && "rotate-180",
                )}
                icon={ArrowDown01Icon}
                size={13}
              />
            </button>
          ) : null}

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

      {detailsOpen ? (
        <AutoHeight appear>
          <KitUpdateDisclosurePanel
            availableVersion={status.available_version}
            engines={availableEngines}
            extraNotes={extraNotes}
            panelId={detailsPanelId}
            t={t}
          />
        </AutoHeight>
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

function RuntimeEngineGroupRows({
  action,
  bordered,
  entries,
  heading,
}: {
  action?: ReactNode;
  bordered: boolean;
  entries: readonly RuntimeEngineEntry[];
  heading: string;
}) {
  return (
    <div className={cn(bordered && "border-t border-border/60")}>
      <div className="flex items-center justify-between gap-2 px-3 pb-1 pt-2.5">
        <span className="text-[11px] font-medium uppercase tracking-[0.04em] text-muted-foreground/80">
          {heading}
        </span>
        {action}
      </div>
      <dl className="divide-y divide-border/40">
        {entries.map((entry) => (
          <div
            className="flex min-w-0 items-center justify-between gap-3 px-3 py-1.5"
            key={entry.key}
          >
            <dt className="shrink-0 text-xs font-medium text-foreground">
              {entry.label}
            </dt>
            <dd className="flex min-w-0 items-center justify-end gap-1.5 font-(family-name:--app-font-mono) text-xs tabular-nums">
              {entry.availableVersion ? (
                <>
                  <span
                    className="truncate text-muted-foreground/80"
                    title={entry.version}
                  >
                    {entry.version}
                  </span>
                  <span
                    aria-hidden
                    className="shrink-0 text-muted-foreground/60"
                  >
                    →
                  </span>
                  <span
                    className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground ring-1 ring-border/80"
                    title={entry.availableVersion}
                  >
                    {entry.availableVersion}
                  </span>
                </>
              ) : (
                <span
                  className="truncate text-muted-foreground"
                  title={entry.version}
                >
                  {entry.version}
                </span>
              )}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function KitRuntimeEnginesDrawer({
  computerId,
  computerName,
  entries,
  originLabel,
  t,
  version,
}: {
  computerId: string;
  computerName: string;
  entries: readonly RuntimeEngineEntry[];
  originLabel?: string;
  t: Translate;
  version?: string;
}) {
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [copiedFor, setCopiedFor] = useState<string | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const panelId = useId();

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
    },
    [],
  );

  const open = openFor === computerId;
  const copied = copiedFor === computerId;
  const textEngines = entries.filter((entry) => entry.group === "text");
  const voiceEngines = entries.filter((entry) => entry.group === "voice");

  function copyVersions() {
    const diagnosticText = formatRuntimeEnginesDiagnosticText({
      computerName,
      entries,
      originLabel,
      version,
    });
    void writeClipboardText(diagnosticText).then(
      () => {
        window.clearTimeout(timerRef.current);
        setCopiedFor(computerId);
        timerRef.current = window.setTimeout(() => setCopiedFor(null), 1_500);
      },
      () => undefined,
    );
  }

  const copyButton = (
    <button
      className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={copyVersions}
      type="button"
    >
      <Icon icon={copied ? Tick02Icon : Copy01Icon} size={12} />
      <span>
        {copied ? t(m.kitDetailsCopiedVersions) : t(m.kitDetailsCopyVersions)}
      </span>
    </button>
  );

  return (
    <div className="border-t border-border/50" data-kit-runtime-engines="">
      <button
        aria-controls={panelId}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-4 py-2.5 text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() =>
          setOpenFor((current) => (current === computerId ? null : computerId))
        }
        type="button"
      >
        <div className="min-w-0">
          <p className="text-sm text-foreground">
            {t(m.kitDetailsRuntimeEngines)}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(m.kitDetailsRuntimeEnginesSublabel)}
          </p>
        </div>
        <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
          <span>
            {t(m.kitDetailsRuntimeEnginesInstalled, {
              count: entries.length,
            })}
          </span>
          <Icon
            className={cn(
              "transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-180",
            )}
            icon={ArrowDown01Icon}
            size={14}
          />
        </span>
      </button>

      {open ? (
        <AutoHeight appear>
          <div className="pb-3" id={panelId}>
            <div className="overflow-hidden rounded-xl border border-border/60 bg-card pb-1">
              {textEngines.length > 0 ? (
                <RuntimeEngineGroupRows
                  action={copyButton}
                  bordered={false}
                  entries={textEngines}
                  heading={t(m.kitDetailsEngineGroupText)}
                />
              ) : null}
              {voiceEngines.length > 0 ? (
                <RuntimeEngineGroupRows
                  action={textEngines.length === 0 ? copyButton : undefined}
                  bordered={textEngines.length > 0}
                  entries={voiceEngines}
                  heading={t(m.kitDetailsEngineGroupVoice)}
                />
              ) : null}
            </div>
          </div>
        </AutoHeight>
      ) : null}
    </div>
  );
}

/**
 * Localmodels kit version, origin, installed runtime engine versions, and
 * manual update/rollback controls shown inside the Computer Details dialog
 * when the Computer supports decoupled kit updates.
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

  const hasUpdateDiffTarget =
    status.state === "available" || Boolean(status.available_version);
  const currentEngines = buildRuntimeEngineEntries(
    status.current_engines,
    hasUpdateDiffTarget ? status.available_engines : undefined,
  );
  const originLabel = status.current_origin
    ? kitOriginLabel(status.current_origin, t)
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
          {originLabel ? (
            <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
              {originLabel}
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
        {currentEngines.length > 0 ? (
          <KitRuntimeEnginesDrawer
            computerId={computerId}
            computerName={view.computer.display_name}
            entries={currentEngines}
            originLabel={originLabel}
            t={t}
            version={status.current_version}
          />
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
