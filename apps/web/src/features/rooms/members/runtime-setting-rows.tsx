import type { ReactNode } from "react";
import { normalizeLocalPiModel } from "@linger/service-kit/local-pi-model";

import { Select } from "@/components/ui/select";
import {
  engineNameCopy,
  isAcceleratedEngine,
  stripEngineSuffix,
} from "@/features/local-models/local-model-engine";
import type {
  LocalModel,
  LocalModelsView,
} from "@/features/local-models/local-models-queries";
import { useT } from "@/i18n/use-translation";

import type { LocalComputer } from "./agent-move-target";
import { agentRuntimeMessages } from "./agent-runtime.messages";
import {
  localPiBaseName,
  localPiModelTooltip,
} from "./use-agent-model-selection";

/* The pieces Runtime settings and Create local agent share: a row per
   setting with the product's Select, and the status shown beside a choice. */

export type StatusTone = "ok" | "off" | "warn";

const statusDotClass: Record<StatusTone, string> = {
  off: "bg-muted-foreground/50",
  ok: "bg-[var(--app-status-success-text)]",
  warn: "bg-[var(--app-status-warning-text)]",
};

export function StatusDot({ tone }: { tone: StatusTone }) {
  return (
    <span
      aria-hidden="true"
      className={`size-[7px] shrink-0 rounded-full ${statusDotClass[tone]}`}
    />
  );
}

/** A Computer's connection as a dot, with the words when it isn't simply
 * online or when `labelled` asks for them. */
export function ComputerStatus({
  computer,
  labelled = false,
}: {
  computer: LocalComputer;
  labelled?: boolean;
}) {
  const t = useT();
  const online = computer.status === "online";
  const tone: StatusTone = computer.upgrade_required
    ? "warn"
    : online
      ? "ok"
      : "off";
  const words = computer.upgrade_required
    ? t(
        online
          ? agentRuntimeMessages.onlineUpgrade
          : agentRuntimeMessages.offlineUpgrade,
      )
    : online
      ? t(agentRuntimeMessages.online)
      : t(agentRuntimeMessages.offline);
  return (
    <>
      <StatusDot tone={tone} />
      {labelled || tone !== "ok" ? (
        <span
          className={
            labelled
              ? undefined
              : "truncate text-xs font-normal text-muted-foreground"
          }
        >
          {words}
        </span>
      ) : (
        <span className="sr-only">{words}</span>
      )}
    </>
  );
}

/**
 * One setting as a row: its name on the left and the product's Select on
 * the right, whose choices open in the shared floating list.
 */
export function SettingSelect({
  "aria-label": ariaLabel,
  children,
  disabled = false,
  label,
  onValueChange,
  placeholder,
  value,
}: {
  "aria-label": string;
  children: ReactNode;
  disabled?: boolean;
  label: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  value: string;
}) {
  return (
    <div className="flex items-center gap-3 py-0.5">
      <span className="w-28 shrink-0 whitespace-nowrap pl-2.5 text-sm text-muted-foreground">
        {label}
      </span>
      <Select
        aria-label={ariaLabel}
        className="w-full min-w-0 flex-1"
        disabled={disabled}
        onValueChange={onValueChange}
        placeholder={placeholder}
        value={value}
      >
        {children}
      </Select>
    </div>
  );
}

/** A choice's content: an optional mark, its name, and its status after it. */
export function ChoiceLabel({
  leading,
  name,
  status,
}: {
  leading?: ReactNode;
  name: string;
  status?: ReactNode;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      {leading}
      <span className="min-w-0 truncate">{name}</span>
      {status ? (
        <span className="flex shrink-0 items-center gap-1.5 pl-1 text-xs text-muted-foreground">
          {status}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Index of installed/reported local models by normalized `pi_model`, used by
 * Pi model pickers to surface quantization, engine, and loaded/standby state.
 */
export function localPiModelMap(
  localModels: LocalModelsView | undefined,
): ReadonlyMap<string, LocalModel> {
  const byId = new Map<string, LocalModel>();
  if (!localModels?.available) return byId;
  for (const entry of localModels.models) {
    if (entry.model.pi_model) {
      byId.set(normalizeLocalPiModel(entry.model.pi_model), entry.model);
    }
  }
  return byId;
}

/** Whether a set of local Pi models spans multiple inference engines. */
export function hasMultipleLocalPiEngines(
  models: ReadonlyMap<string, LocalModel> | undefined,
): boolean {
  if (!models || models.size < 2) return false;
  const engines = new Set<string>();
  for (const model of models.values()) {
    const engine = engineNameCopy(model);
    if (engine) engines.add(engine);
  }
  return engines.size > 1;
}

/** Pill shown beside a downloaded, currently unloaded local model in Pi pickers. */
export function ModelStandbyBadge() {
  const t = useT();
  return (
    <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-muted/80 px-2 text-[11px] font-medium text-muted-foreground">
      {t(agentRuntimeMessages.modelStandby)}
    </span>
  );
}

/**
 * Rich Pi model choice content showing clean base title, compact quant and
 * engine pills (so dual-engine PolyStrata vs llama.cpp installs stay distinct),
 * and a loaded/standby status dot.
 */
export function LocalPiModelChoice({
  label,
  localModel,
  showStandardEngine = false,
}: {
  label: string;
  localModel: LocalModel | undefined;
  showStandardEngine?: boolean;
}) {
  const t = useT();
  if (!localModel) return label;
  const accelerated = isAcceleratedEngine(localModel);
  const engine = engineNameCopy(localModel);
  const showEngine = Boolean(engine && (accelerated || showStandardEngine));
  const hasCatalogMeta = Boolean(
    localModel.display_name ||
    localModel.engine ||
    localModel.engine_display_name ||
    localModel.quant_fidelity,
  );
  const displayName = localModel.display_name
    ? localPiBaseName(localModel)
    : showEngine
      ? stripEngineSuffix(label, localModel)
      : label;
  const showQuant = Boolean(
    localModel.quant &&
    hasCatalogMeta &&
    !displayName.toLowerCase().includes(localModel.quant.toLowerCase()),
  );
  const isStandby = localModel.state === "idle";
  const isLoaded = localModel.state === "loaded";
  const hasStatusMeta = showQuant || showEngine || isStandby || isLoaded;
  if (!hasStatusMeta) return displayName;
  const tooltip = localPiModelTooltip(localModel, t);
  return (
    <span className="flex min-w-0 items-center gap-2" title={tooltip}>
      <span className="min-w-0 truncate">{displayName}</span>
      <span className="flex shrink-0 items-center gap-1.5 pl-1 text-xs text-muted-foreground">
        {showQuant ? (
          <span
            className="inline-flex h-5 shrink-0 items-center rounded-full border border-border/70 bg-muted/45 px-1.5 font-mono text-[10px] text-muted-foreground"
            data-model-quant={localModel.quant}
          >
            {localModel.quant}
          </span>
        ) : null}
        {showEngine && engine ? (
          <span
            className={
              accelerated
                ? "inline-flex h-5 shrink-0 items-center rounded-full border border-[var(--app-card-info-border)] bg-[var(--app-mention-surface)] px-2 text-[11px] font-medium text-app-info"
                : "inline-flex h-5 shrink-0 items-center rounded-full bg-muted/70 px-2 text-[11px] font-medium text-muted-foreground"
            }
            data-engine={localModel.engine}
            data-model-engine={localModel.engine ?? engine}
            title={localModel.engine_label ?? engine}
          >
            {engine}
          </span>
        ) : null}
        {isLoaded ? (
          <span
            className="inline-flex items-center gap-1"
            data-model-state="loaded"
            title={t(agentRuntimeMessages.modelLoaded)}
          >
            <StatusDot tone="ok" />
          </span>
        ) : isStandby ? (
          <span
            className="inline-flex items-center gap-1.5"
            data-model-state="idle"
          >
            <StatusDot tone="off" />
            <ModelStandbyBadge />
          </span>
        ) : null}
      </span>
    </span>
  );
}
