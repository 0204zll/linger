import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Alert02Icon,
  AlertCircleIcon,
  Copy01Icon,
  LinkSquare02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { normalizeLocalPiModel } from "@linger/service-kit/local-pi-model";
import { NVIDIA_DRIVER_GUIDE_URL } from "@linger/service-kit/nvidia-driver";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  type AssignableLocalModelAgent,
  isAgentUsingModel,
  primaryLocalModelAgent,
  usedByAgentNames,
} from "./local-model-agents";
import { engineNameCopy } from "./local-model-engine";
import { LocalModelEngineUpgradeSection } from "./local-model-engine-upgrade";
import {
  baselineSavingsCopy,
  capabilityCopy,
  concurrencyCopy,
  degradedDetailCopy,
  downloadOnlyDetailCopy,
  engineHintCopy,
  isMemoryLoadErrorCode,
  modelErrorCopy,
  modelNoteCopy,
  offloadModeCopy,
  pressureWarningCopy,
  quantDisplayCopy,
  quantMethodHintCopy,
  standbyMemoryShortfallCopy,
  unavailableCopy,
} from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import { LocalModelsKitDetailsSection } from "./local-models-kit-update";
import type { LocalModelPool, LocalModelsView } from "./local-models-queries";
import {
  contextLabel,
  downloadStopped,
  formatGigabytes,
  hasMemoryFitShortfall,
  isModelOnComputer,
  isStandbyNoRoomModel,
  joinList,
  memoryReclaimable,
  modelCapabilities,
  modelSourceLabel,
  parametersLabel,
  placeName,
  poolFreeBytes,
  poolLabel,
  poolOf,
  poolOtherBytes,
  poolUnaccountedBytes,
  safeModelSourceUrl,
  speedLabel,
  type ModelEntry,
} from "./local-models-rules";
import {
  AdvancedStorageFact,
  ModelStorageFact,
  selectCodeText,
} from "./model-storage-location";

/** Category colors from the Nature palette, one per model holding memory. */
const segmentColors = ["bg-rain-500", "bg-lichen-500", "bg-sun-500"] as const;
/** Foundation components hold memory too, but are not models of the list. */
const componentColor = "bg-muted-foreground/40";

function Fact({
  bordered = true,
  children,
  className,
  label,
}: {
  bordered?: boolean;
  children: ReactNode;
  className?: string;
  label: string;
}) {
  return (
    <div
      className={cn(
        "flex min-h-9 items-center gap-3 py-1.5 text-sm",
        bordered && "border-t border-border/70",
        className,
      )}
    >
      <span className="w-28 shrink-0 text-xs font-medium text-muted-foreground">
        {label}
      </span>
      <span className="min-w-0 flex-1 tabular-nums text-foreground">
        {children}
      </span>
    </div>
  );
}

function CopyEndpoint({ endpoint, name }: { endpoint: string; name: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  const codeRef = useRef<HTMLElement>(null);

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
    },
    [],
  );

  function markCopied() {
    window.clearTimeout(timerRef.current);
    setCopied(true);
    timerRef.current = window.setTimeout(() => setCopied(false), 1_500);
  }

  function copy() {
    const clipboard = navigator.clipboard;
    if (clipboard?.writeText) {
      void clipboard.writeText(endpoint).then(
        () => markCopied(),
        () => selectCodeText(codeRef.current),
      );
      return;
    }
    selectCodeText(codeRef.current);
  }

  return (
    <span className="flex items-center gap-1.5">
      <code
        className="min-w-0 truncate rounded-sm bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground"
        ref={codeRef}
      >
        {endpoint}
      </code>
      <Button
        aria-label={t(copied ? m.copiedEndpointOf : m.copyEndpointOf, { name })}
        className={copied ? "text-app-success" : undefined}
        onClick={copy}
        size="compactIcon"
        title={t(copied ? commonMessages.copied : m.copyEndpoint)}
        tone="ghost"
      >
        <Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />
      </Button>
    </span>
  );
}

function gatewayFactValue(
  entry: ModelEntry,
  view: LocalModelsView,
  computer: TeamHubLocalComputerPage["items"][number] | undefined,
  t: Translate,
): ReactNode {
  // The direct connection label when Pi details are unavailable.
  if (!computer || !entry.model.pi_model) return t(m.gatewayDirect);
  const piRuntime = computer.runtimes.find((runtime) => runtime.type === "pi");
  if (!piRuntime) {
    return (
      <span className="text-muted-foreground">
        {t(m.gatewayPiNotInstalled)}
      </span>
    );
  }
  if (piRuntime.status === "ready") {
    if (
      piRuntime.models.some(
        (item) =>
          normalizeLocalPiModel(item.id) ===
          normalizeLocalPiModel(entry.model.pi_model),
      )
    ) {
      return (
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full bg-app-success"
          />
          <span>{t(m.gatewayReady)}</span>
        </span>
      );
    }
    return (
      <span className="text-muted-foreground">{t(m.gatewayRegistering)}</span>
    );
  }
  if (piRuntime.status === "not_installed") {
    return (
      <span className="text-muted-foreground">
        {t(
          view.computer.status === "online"
            ? m.gatewaySettingUp
            : m.gatewayPiNotInstalled,
        )}
      </span>
    );
  }
  return <span className="text-app-warning">{t(m.gatewayPiUnavailable)}</span>;
}

export function SpecTile({
  gauge,
  label,
  subline,
  value,
}: {
  gauge?: {
    readonly ratio: number;
    readonly tone: "danger" | "ok" | "warning";
  };
  label: string;
  subline?: ReactNode;
  value: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <span className="block text-[11px] font-medium text-muted-foreground">
        {label}
      </span>
      <span className="mt-1 block text-[15px] font-semibold leading-snug tracking-[-0.015em] tabular-nums text-foreground">
        {value}
      </span>
      {gauge ? (
        <span
          aria-hidden
          className="mt-1.5 block h-1 max-w-28 overflow-hidden rounded-full bg-muted"
        >
          <span
            className={cn(
              "block h-full rounded-full transition-[width] duration-200",
              gauge.tone === "danger"
                ? "bg-app-danger/70"
                : gauge.tone === "warning"
                  ? "bg-app-warning/80"
                  : "bg-app-success/75",
            )}
            style={{
              width: `${Math.min(100, Math.max(6, gauge.ratio * 100))}%`,
            }}
          />
        </span>
      ) : null}
      {subline ? (
        <span className="mt-1 block text-[11px] leading-snug tabular-nums text-muted-foreground/80">
          {subline}
        </span>
      ) : null}
    </div>
  );
}

export function MetaItem({
  label,
  subline,
  value,
  wrapSubline = false,
}: {
  label: string;
  subline?: ReactNode;
  value: ReactNode;
  wrapSubline?: boolean;
}) {
  return (
    <div className="min-w-0">
      <span className="block text-[11px] text-muted-foreground/80">
        {label}
      </span>
      <span className="mt-0.5 block truncate text-xs font-medium text-foreground/90">
        {value}
      </span>
      {subline ? (
        <span
          className={cn(
            "mt-0.5 block text-[11px] text-muted-foreground/75",
            wrapSubline ? "leading-snug" : "truncate",
          )}
        >
          {subline}
        </span>
      ) : null}
    </div>
  );
}

/** Everything about one model on one Computer, shown when its row expands. */
export function ModelFacts({
  assignableAgents = [],
  assigningAgentId,
  computer,
  disabled = false,
  entry,
  hasPrimaryAssignAction = false,
  isLocalDesktop = false,
  onAssignAgent,
  onCancelEngineUpgrade,
  onForceLoad,
  onRecheck,
  onRetryLoad,
  onUpdateDriver,
  onUpgradeEngine,
  rechecking = false,
  view,
}: {
  assignableAgents?: readonly AssignableLocalModelAgent[];
  assigningAgentId?: string;
  computer?: TeamHubLocalComputerPage["items"][number];
  disabled?: boolean;
  entry: ModelEntry;
  hasPrimaryAssignAction?: boolean;
  isLocalDesktop?: boolean;
  onAssignAgent?: (agent: AssignableLocalModelAgent) => void;
  onCancelEngineUpgrade?: () => void;
  onForceLoad?: () => void;
  onRecheck?: () => void;
  onRetryLoad?: () => void;
  onUpdateDriver?: () => void;
  onUpgradeEngine?: () => void;
  rechecking?: boolean;
  view: LocalModelsView;
}) {
  const t = useT();
  const { model, status } = entry;
  // A stopped download holds only a partial file, so it reads like a model
  // not yet on the Computer.
  const stopped = downloadStopped(model);
  const onComputer = isModelOnComputer(model, status);
  const pool = poolOf(view, model.pool);
  const plannedPlace =
    status === "available" || stopped
      ? placeName(view, model.pool, t)
      : undefined;
  const capabilities = modelCapabilities(model);
  const parameters = parametersLabel(model, t);
  const engineDisplay = model.engine_label ?? engineNameCopy(model);
  const unifiedMemory = model.fit === "unified" || pool?.kind === "unified";
  const rawEngineHint = engineHintCopy(
    model.engine,
    unifiedMemory ? "unified" : model.fit,
    t,
    view.computer.host?.platform,
  );
  // Avoid repeating "Unified memory" under Engine when the Memory column already names it.
  const engineHint =
    pool?.kind === "unified" && model.engine === "llama.cpp"
      ? undefined
      : rawEngineHint;
  const concurrency = concurrencyCopy(model.concurrency, t);
  const hostRam =
    !unifiedMemory && model.host_ram_bytes && model.host_ram_bytes > 0
      ? formatGigabytes(model.host_ram_bytes, t)
      : undefined;
  const offloadMode = offloadModeCopy(model, t);
  const baselineSavings = baselineSavingsCopy(model, t);
  const quantLabel =
    model.quant_fidelity || model.bits_per_weight
      ? model.bits_per_weight
        ? t(m.quantizationBits, {
            bits: Math.round(model.bits_per_weight * 100) / 100,
            label: quantDisplayCopy(model, t),
          })
        : quantDisplayCopy(model, t)
      : undefined;
  const quantHint = quantMethodHintCopy(model, t);
  const speed =
    speedLabel(model, t) ??
    (model.estimated_tokens_per_second && model.estimated_tokens_per_second > 0
      ? t(m.estimatedSpeed, {
          speed: Math.round(model.estimated_tokens_per_second),
        })
      : undefined);
  const sourceUrl = safeModelSourceUrl(model.source_url);
  const reclaimable = memoryReclaimable(view, model);
  const computerId = view.computer.computer_id;
  const usedNames = usedByAgentNames(entry, assignableAgents, computerId);
  const standbyNoRoom = status === "idle" && isStandbyNoRoomModel(model);
  const standbyMemoryShortfall = standbyNoRoom && hasMemoryFitShortfall(model);
  const standbyUsedNote =
    status === "idle" &&
    !model.note &&
    !standbyMemoryShortfall &&
    usedNames.length > 0;
  const unassigned = assignableAgents.filter(
    (agent) => !isAgentUsingModel(entry, agent, computerId),
  );
  const primaryAgent = primaryLocalModelAgent(assignableAgents);
  const showAgentPicker =
    status === "loaded" &&
    Boolean(model.pi_model) &&
    Boolean(onAssignAgent) &&
    unassigned.length > 0 &&
    (!hasPrimaryAssignAction ||
      unassigned.some((agent) => !agent.isAnotherMe) ||
      unassigned.length > 1);
  const primaryBusy =
    status === "loaded" &&
    Boolean(model.pi_model) &&
    Boolean(onAssignAgent) &&
    primaryAgent !== undefined &&
    !isAgentUsingModel(entry, primaryAgent, computerId) &&
    primaryAgent.busy;
  const memorySize = formatGigabytes(model.memory_bytes, t);
  const memoryPoolLabel = pool ? poolLabel(view, pool, t) : plannedPlace;
  const useInlineMemoryOn = Boolean(
    (onComputer && pool) || pool?.kind === "gpu",
  );
  const memoryShortfallReason =
    (status === "unavailable" ||
      status === "download_only" ||
      standbyMemoryShortfall) &&
    model.availability.reason?.code === "MEMORY_INSUFFICIENT"
      ? model.availability.reason
      : undefined;
  const memoryCapacityBytes =
    pool?.total_bytes ?? memoryShortfallReason?.have_bytes;
  const memoryGauge =
    memoryCapacityBytes && memoryCapacityBytes > 0
      ? {
          ratio: model.memory_bytes / memoryCapacityBytes,
          tone:
            status === "download_only" || standbyMemoryShortfall
              ? ("warning" as const)
              : memoryShortfallReason ||
                  model.memory_bytes > memoryCapacityBytes
                ? ("danger" as const)
                : model.memory_bytes / memoryCapacityBytes > 0.8
                  ? ("warning" as const)
                  : ("ok" as const),
        }
      : undefined;
  const driverUpdateBlocked =
    status === "unavailable" &&
    model.availability.reason?.code === "DRIVER_UPDATE_REQUIRED";
  const engineShortName = engineNameCopy(model);
  const hasMetadata = Boolean(
    model.publisher ||
    engineDisplay ||
    quantLabel ||
    offloadMode ||
    concurrency ||
    model.license ||
    hostRam,
  );
  const hasFooterTags = Boolean(model.quant || capabilities.length);
  const hasRuntimeLinks = Boolean(
    onComputer || sourceUrl || model.endpoint || hasFooterTags,
  );
  const degradedDetail =
    status === "loaded" ? degradedDetailCopy(model, t) : undefined;
  const pressureWarning =
    status === "loaded"
      ? pressureWarningCopy(model.memory_pressure_warning, t)
      : undefined;
  const memoryLoadError =
    !stopped && isMemoryLoadErrorCode(model.error?.code)
      ? model.error
      : undefined;

  return (
    <div className="space-y-4">
      {model.error || status === "unavailable" ? (
        <div
          className={cn(
            "flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-xs leading-relaxed",
            driverUpdateBlocked && !model.error
              ? "bg-[var(--app-status-warning-surface)]/75 text-foreground"
              : "bg-[var(--app-status-danger-surface)]/70 text-app-danger",
          )}
        >
          <Icon
            className={cn(
              "mt-0.5 shrink-0",
              driverUpdateBlocked && !model.error
                ? "text-app-warning"
                : "text-app-danger",
            )}
            icon={
              driverUpdateBlocked && !model.error
                ? Alert02Icon
                : AlertCircleIcon
            }
            size={14}
          />
          <div className="min-w-0 flex-1 space-y-2">
            {model.error ? (
              <p>
                <span className="mr-1.5 font-medium">
                  {t(stopped ? m.factLastDownload : m.factLastLoad)} ·
                </span>
                <span>{modelErrorCopy(model.error, t)}</span>
              </p>
            ) : null}
            {memoryLoadError &&
            !disabled &&
            (onRecheck ||
              onRetryLoad ||
              (memoryLoadError.can_force && onForceLoad)) ? (
              <div className="flex flex-wrap items-center gap-2">
                {onRecheck ? (
                  <Button
                    loading={rechecking}
                    onClick={onRecheck}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.recheckMemory)}
                  </Button>
                ) : null}
                {onRetryLoad ? (
                  <Button onClick={onRetryLoad} size="compact" tone="secondary">
                    {t(commonMessages.retry)}
                  </Button>
                ) : null}
                {memoryLoadError.can_force === true && onForceLoad ? (
                  <Button
                    onClick={onForceLoad}
                    size="compact"
                    title={t(m.loadAnywayWarning)}
                    tone="ghost"
                  >
                    {t(m.actionLoadAnyway)}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {status === "unavailable" ? (
              <div className="space-y-2">
                <p
                  className={
                    driverUpdateBlocked ? "text-foreground" : "text-app-danger"
                  }
                >
                  {unavailableCopy(
                    model.availability.reason,
                    reclaimable,
                    t,
                    engineShortName,
                  )}
                </p>
                {driverUpdateBlocked ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {onUpdateDriver ? (
                      <Button
                        onClick={onUpdateDriver}
                        size="compact"
                        tone="primary"
                      >
                        {t(m.updateDriverAction)}
                      </Button>
                    ) : null}
                    {onRecheck && !disabled ? (
                      <Button
                        loading={rechecking}
                        onClick={onRecheck}
                        size="compact"
                        tone="subtle"
                      >
                        {t(m.driverCheckAgain)}
                      </Button>
                    ) : null}
                    <a
                      className="inline-flex items-center gap-1 text-xs font-medium text-app-link underline-offset-2 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      href={NVIDIA_DRIVER_GUIDE_URL}
                      rel="noopener noreferrer"
                      target="_blank"
                    >
                      <span>{t(m.driverGuide)}</span>
                      <Icon icon={LinkSquare02Icon} size={14} />
                    </a>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      {status === "download_only" && !model.error ? (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-[var(--app-status-warning-border)]/70 bg-[var(--app-status-warning-surface)]/75 px-3.5 py-2.5 text-xs leading-relaxed text-foreground"
          data-download-only-warning=""
          role="status"
        >
          <Icon
            className="mt-0.5 shrink-0 text-app-warning"
            icon={Alert02Icon}
            size={14}
          />
          <p className="min-w-0 flex-1">{downloadOnlyDetailCopy(model, t)}</p>
        </div>
      ) : null}
      {standbyMemoryShortfall ? (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-[var(--app-status-warning-border)]/70 bg-[var(--app-status-warning-surface)]/75 px-3.5 py-2.5 text-xs leading-relaxed text-foreground"
          data-standby-shortfall=""
          role="status"
        >
          <Icon
            className="mt-0.5 shrink-0 text-app-warning"
            icon={Alert02Icon}
            size={14}
          />
          <div className="min-w-0 flex-1 space-y-2">
            <p>{standbyMemoryShortfallCopy(model, t)}</p>
            {!disabled && (onRecheck || onRetryLoad) ? (
              <div className="flex flex-wrap items-center gap-2">
                {onRecheck ? (
                  <Button
                    loading={rechecking}
                    onClick={onRecheck}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.recheckMemory)}
                  </Button>
                ) : null}
                {onRetryLoad ? (
                  <Button onClick={onRetryLoad} size="compact" tone="secondary">
                    {t(m.actionLoad)}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : model.note ? (
        <div className="flex items-start gap-2.5 rounded-xl bg-[var(--app-status-warning-surface)]/75 px-3.5 py-2.5 text-xs leading-relaxed text-app-warning">
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <p className="min-w-0 flex-1">
            {modelNoteCopy(model.note.code, placeName(view, model.pool, t), t)}
          </p>
        </div>
      ) : null}
      {degradedDetail ? (
        <div className="my-1.5">
          <FormFeedback tone="info">{degradedDetail}</FormFeedback>
        </div>
      ) : null}
      {pressureWarning ? (
        <div className="my-1.5">
          <FormFeedback tone="warning">{pressureWarning.detail}</FormFeedback>
        </div>
      ) : null}
      {standbyUsedNote ? (
        <FormFeedback tone="info">
          {t(m.standbyAutoLoadNote, {
            count: usedNames.length,
            names: joinList(usedNames, t),
          })}
        </FormFeedback>
      ) : null}

      {model.description ? (
        <p
          className="text-xs leading-relaxed text-muted-foreground"
          data-model-description=""
        >
          {model.description}
        </p>
      ) : null}

      <div
        className={cn(
          "grid grid-cols-2 gap-x-6 gap-y-4",
          parameters ? "@lg:grid-cols-4" : "@lg:grid-cols-3",
        )}
      >
        {parameters ? (
          <SpecTile label={t(m.factParameters)} value={parameters} />
        ) : null}
        <SpecTile
          gauge={memoryGauge}
          label={t(m.factMemory)}
          subline={
            !useInlineMemoryOn && memoryPoolLabel
              ? memoryPoolLabel
              : t(m.runtimeMemory)
          }
          value={
            useInlineMemoryOn && memoryPoolLabel
              ? t(m.memoryOn, { place: memoryPoolLabel, size: memorySize })
              : memorySize
          }
        />
        <SpecTile
          label={t(onComputer ? m.factOnDisk : m.factDownload)}
          subline={baselineSavings ?? t(m.diskSpace)}
          value={formatGigabytes(
            onComputer && model.storage && model.storage.disk_bytes > 0
              ? model.storage.disk_bytes
              : model.download_bytes,
            t,
          )}
        />
        <SpecTile
          label={t(m.factContext)}
          subline={speed}
          value={contextLabel(model.context_tokens, t)}
        />
      </div>

      {hasMetadata ? (
        <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-t border-border/40 pt-3.5 @lg:grid-cols-4">
          {model.publisher ? (
            <MetaItem label={t(m.factPublisher)} value={model.publisher} />
          ) : null}
          {engineDisplay ? (
            <MetaItem
              label={t(m.factEngine)}
              subline={engineHint}
              value={engineDisplay}
            />
          ) : null}
          {quantLabel ? (
            <MetaItem
              label={t(m.factQuantization)}
              subline={quantHint}
              value={quantLabel}
              wrapSubline
            />
          ) : null}
          {offloadMode ? (
            <MetaItem label={t(m.factMemoryMode)} value={offloadMode} />
          ) : null}
          {concurrency ? (
            <MetaItem label={t(m.factConcurrency)} value={concurrency} />
          ) : null}
          {model.license ? (
            <MetaItem label={t(m.factLicense)} value={model.license} />
          ) : null}
          {hostRam ? (
            <MetaItem label={t(m.factSystemMemory)} value={hostRam} />
          ) : null}
        </div>
      ) : null}

      <LocalModelEngineUpgradeSection
        disabled={disabled}
        entry={entry}
        onCancelEngineUpgrade={onCancelEngineUpgrade}
        onUpdateDriver={onUpdateDriver}
        onUpgradeEngine={onUpgradeEngine}
        view={view}
      />

      <ModelStorageFact
        isLocalDesktop={isLocalDesktop}
        model={model}
        viewerIsOwner={view.viewer_is_owner}
      />

      {hasRuntimeLinks ? (
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-border/40 pt-3 text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2">
            {onComputer ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(m.factUsedBy)}
                </span>
                <span className="font-medium text-foreground">
                  {usedNames.length ? joinList(usedNames, t) : t(m.noAgentYet)}
                </span>
                {showAgentPicker && onAssignAgent ? (
                  <Select
                    aria-label={t(m.switchAgentTo, { name: model.name })}
                    disabled={disabled || Boolean(assigningAgentId)}
                    onValueChange={(actorId) => {
                      const target = unassigned.find(
                        (agent) => agent.actorId === actorId,
                      );
                      if (target) onAssignAgent(target);
                    }}
                    placeholder={t(
                      assigningAgentId ? m.switchingAgent : m.switchAgent,
                    )}
                    value=""
                    variant="pill"
                  >
                    {unassigned.map((agent) => (
                      <SelectItem
                        disabled={agent.busy}
                        key={agent.actorId}
                        value={agent.actorId}
                      >
                        {agent.busy
                          ? t(m.agentWorking, { name: agent.name })
                          : agent.name}
                      </SelectItem>
                    ))}
                  </Select>
                ) : primaryBusy ? (
                  <span className="text-muted-foreground">
                    {t(m.finishTurnToSwitch)}
                  </span>
                ) : null}
              </div>
            ) : null}
            {status === "loaded" && model.endpoint ? (
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(m.factGateway)}
                </span>
                <span className="font-medium text-foreground">
                  {gatewayFactValue(entry, view, computer, t)}
                </span>
              </div>
            ) : null}
            {model.endpoint ? (
              <div className="flex min-w-0 items-center gap-2">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(m.factEndpoint)}
                </span>
                <CopyEndpoint
                  endpoint={model.endpoint.base_url}
                  name={model.name}
                />
              </div>
            ) : null}
            {sourceUrl ? (
              <a
                className="inline-flex max-w-full items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                href={sourceUrl}
                rel="noopener noreferrer"
                target="_blank"
              >
                <span className="truncate">{modelSourceLabel(sourceUrl)}</span>
                <Icon className="shrink-0" icon={LinkSquare02Icon} size={12} />
              </a>
            ) : null}
          </div>
          {hasFooterTags ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {model.quant ? (
                <code className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 font-mono text-[11px] font-medium text-muted-foreground">
                  {model.quant}
                </code>
              ) : null}
              {capabilities.length ? (
                <div
                  aria-label={t(m.factCapabilities)}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {capabilities.map((capability) => (
                    <span
                      className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 text-[11px] font-medium text-muted-foreground"
                      key={capability}
                    >
                      {capabilityCopy(capability, t)}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function PoolBar({
  colorOf,
  pool,
  view,
}: {
  colorOf: (holderId: string) => string;
  pool: LocalModelPool;
  view: LocalModelsView;
}) {
  const t = useT();
  const label = poolLabel(view, pool, t);
  // used_bytes is the device's real use; on a shared card other processes
  // hold memory that no holder accounts for.
  const otherBytes = poolOtherBytes(pool);
  const unaccountedBytes = poolUnaccountedBytes(pool);
  const width = (bytes: number) =>
    `${pool.total_bytes ? Math.min(100, (bytes / pool.total_bytes) * 100) : 0}%`;
  return (
    <div className="flex min-h-10 items-center gap-3 py-2 text-sm">
      <span className="w-28 shrink-0 text-xs font-medium text-muted-foreground">
        {pool.kind === "gpu"
          ? t(m.gpuIndex, { index: String(pool.gpu_index) })
          : label}
      </span>
      <span
        aria-label={t(m.poolInUse, {
          pool: label,
          total: formatGigabytes(pool.total_bytes, t),
          used: formatGigabytes(pool.used_bytes, t),
        })}
        className="flex h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
        role="img"
      >
        {pool.holders
          .filter((holder) => holder.bytes > 0)
          .map((holder) => (
            <span
              className={cn(
                "h-full border-r-2 border-card last:border-r-0",
                colorOf(holder.id),
              )}
              key={holder.id}
              style={{ width: width(holder.bytes) }}
              title={`${holder.name} · ${formatGigabytes(holder.bytes, t)}`}
            />
          ))}
        {otherBytes ? (
          <span
            className="h-full bg-muted-foreground/30"
            style={{ width: width(otherBytes) }}
            title={t(m.otherAppsSize, {
              size: formatGigabytes(otherBytes, t),
            })}
          />
        ) : null}
        {unaccountedBytes ? (
          <span
            className="h-full bg-muted-foreground/15"
            style={{ width: width(unaccountedBytes) }}
            title={t(m.systemAndEngineSize, {
              size: formatGigabytes(unaccountedBytes, t),
            })}
          />
        ) : null}
      </span>
      <span className="w-24 shrink-0 text-right text-xs whitespace-nowrap tabular-nums text-muted-foreground">
        {t(m.memoryFree, { free: formatGigabytes(poolFreeBytes(pool), t) })}
      </span>
    </div>
  );
}

/** Memory and hardware of one Computer, for people who want the numbers. */
export function AdvancedDialog({
  isLocalDesktop = false,
  onClose,
  tenantId,
  view,
}: {
  isLocalDesktop?: boolean;
  onClose: () => void;
  tenantId?: string;
  view: LocalModelsView;
}) {
  const t = useT();
  const host = view.computer.host;
  type PoolHolder = LocalModelPool["holders"][number];
  const seenHolderIds = new Set<string>();
  const models: PoolHolder[] = [];
  const components: PoolHolder[] = [];
  let hasOtherApps = false;
  let hasUnaccounted = false;
  for (const pool of view.pools) {
    if (poolOtherBytes(pool) > 0) hasOtherApps = true;
    if (poolUnaccountedBytes(pool) > 0) hasUnaccounted = true;
    for (const holder of pool.holders) {
      if (seenHolderIds.has(holder.id)) continue;
      seenHolderIds.add(holder.id);
      if (holder.kind === "model") models.push(holder);
      else components.push(holder);
    }
  }
  const colorOf = (holderId: string) => {
    const index = models.findIndex((holder) => holder.id === holderId);
    return index < 0
      ? componentColor
      : segmentColors[index % segmentColors.length]!;
  };

  return (
    <ModalDialog
      closeOnBackdrop
      onClose={onClose}
      size="md"
      title={t(m.detailsOf, { name: view.computer.display_name })}
    >
      <div className="space-y-5 px-5 py-4">
        {view.pools.length ? (
          <section>
            <h3 className="mb-2 text-xs font-medium text-muted-foreground">
              {t(m.factMemory)}
            </h3>
            <div className="divide-y divide-border/50 rounded-2xl bg-muted/35 px-3.5">
              {view.pools.map((pool) => (
                <PoolBar
                  colorOf={colorOf}
                  key={pool.id}
                  pool={pool}
                  view={view}
                />
              ))}
            </div>
            {seenHolderIds.size > 0 || hasOtherApps || hasUnaccounted ? (
              <p className="mt-2.5 flex flex-wrap gap-x-3.5 gap-y-1 px-0.5 text-xs text-muted-foreground">
                {[...models, ...components].map((holder) => (
                  <span className="flex items-center gap-1.5" key={holder.id}>
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 rounded-full",
                        colorOf(holder.id),
                      )}
                    />
                    {holder.name}
                  </span>
                ))}
                {hasOtherApps ? (
                  <span className="flex items-center gap-1.5">
                    <span
                      aria-hidden
                      className="size-1.5 rounded-full bg-muted-foreground/30"
                    />
                    {t(m.otherApps)}
                  </span>
                ) : null}
                {hasUnaccounted ? (
                  <span className="flex items-center gap-1.5">
                    <span
                      aria-hidden
                      className="size-1.5 rounded-full bg-muted-foreground/15"
                    />
                    {t(m.systemAndEngine)}
                  </span>
                ) : null}
              </p>
            ) : null}
          </section>
        ) : null}
        {host ? (
          <section>
            <h3 className="mb-2 text-xs font-medium text-muted-foreground">
              {t(m.hardware)}
            </h3>
            <div className="rounded-2xl bg-muted/35 px-3.5">
              {host.os_label ? (
                <Fact bordered={false} label={t(m.factSystem)}>
                  {host.os_label}
                </Fact>
              ) : null}
              {host.engine_label ? (
                <Fact label={t(m.factEngine)}>{host.engine_label}</Fact>
              ) : null}
              <Fact
                bordered={Boolean(host.os_label || host.engine_label)}
                label={t(m.factMemory)}
              >
                {formatGigabytes(host.ram_total_bytes, t)}
              </Fact>
              {host.gpus.map((gpu) => (
                <Fact
                  key={gpu.index}
                  label={t(m.gpuIndex, { index: String(gpu.index) })}
                >
                  {gpu.name} · {formatGigabytes(gpu.total_bytes, t)}
                </Fact>
              ))}
              <Fact label={t(m.factFreeDisk)}>
                {formatGigabytes(host.disk_free_bytes, t)}
              </Fact>
              <AdvancedStorageFact
                host={host}
                isLocalDesktop={isLocalDesktop}
                viewerIsOwner={view.viewer_is_owner}
              />
            </div>
          </section>
        ) : null}
        {tenantId ? (
          <LocalModelsKitDetailsSection tenantId={tenantId} view={view} />
        ) : null}
      </div>
    </ModalDialog>
  );
}
