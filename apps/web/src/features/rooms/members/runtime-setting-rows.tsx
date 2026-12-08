import { Tick02Icon } from "@hugeicons/core-free-icons";
import type { KeyboardEvent, ReactNode } from "react";
import { normalizeLocalPiModel } from "@linger/service-kit/local-pi-model";

import { Icon } from "@/components/ui/icon";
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
import type { TeamHubAgentReasoningEffort } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import type { LocalComputer } from "./agent-move-target";
import { agentRuntimeMessages } from "./agent-runtime.messages";
import type { FormattedRuntimeModel } from "./runtime-model-label";
import {
  localPiBaseName,
  localPiModelTooltip,
  reasoningEffortLabel,
} from "./use-agent-model-selection";

/* The pieces Runtime settings and Create local agent share: a row per
   setting with the product's Select or segmented control, and the structured
   model/status choices shown inside them. */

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
  popupClassName,
  value,
}: {
  "aria-label": string;
  children: ReactNode;
  disabled?: boolean;
  label: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  popupClassName?: string;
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
        popupClassName={popupClassName}
        value={value}
      >
        {children}
      </Select>
    </div>
  );
}

const SEGMENTED_TRACK_CLASS =
  "grid h-[34px] w-full min-w-0 flex-1 grid-flow-col auto-cols-[minmax(max-content,1fr)] gap-0.5 overflow-x-auto rounded-[10px] bg-muted p-[3px] shadow-[inset_0_1px_2px_hsl(var(--town-foreground)/0.045)]";

/**
 * macOS-style segmented control for an Agent model's Thinking depth. Hides the
 * row automatically when the selected model does not support thinking depth,
 * and shows a disabled muted pill when a previously saved depth is unavailable.
 */
export function ThinkingSegmentedControl({
  allowed,
  "aria-label": ariaLabel,
  disabled = false,
  label,
  onChange,
  savedUnavailableEffort,
  value,
}: {
  allowed?: readonly TeamHubAgentReasoningEffort[];
  "aria-label": string;
  disabled?: boolean;
  label: string;
  onChange: (value: TeamHubAgentReasoningEffort) => void;
  savedUnavailableEffort?: TeamHubAgentReasoningEffort;
  value?: TeamHubAgentReasoningEffort;
}) {
  const t = useT();
  if (!allowed?.length) {
    if (!savedUnavailableEffort) return null;
    const unavailableText = t(agentRuntimeMessages.unavailableOption, {
      name: reasoningEffortLabel(savedUnavailableEffort, t),
    });
    return (
      <div className="flex items-center gap-3 pt-1.5 pb-0.5">
        <span className="w-28 shrink-0 whitespace-nowrap pl-2.5 text-sm text-muted-foreground">
          {label}
        </span>
        <div
          aria-disabled="true"
          aria-label={ariaLabel}
          className={SEGMENTED_TRACK_CLASS}
          role="radiogroup"
        >
          <button
            aria-checked="true"
            className="flex w-full min-w-0 cursor-not-allowed items-center justify-center truncate rounded-[7.5px] bg-transparent px-2.5 text-[12.5px] font-[470] leading-none text-muted-foreground opacity-70"
            disabled
            role="radio"
            title={unavailableText}
            type="button"
          >
            {unavailableText}
          </button>
        </div>
      </div>
    );
  }

  const activeIndex = allowed.findIndex((effort) => effort === value);

  function handleKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (disabled || !allowed?.length) return;
    let nextIndex: number;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % allowed.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + allowed.length) % allowed.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = allowed.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    const nextValue = allowed[nextIndex];
    if (!nextValue) return;
    onChange(nextValue);
    const radios = event.currentTarget
      .closest('[role="radiogroup"]')
      ?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    radios?.[nextIndex]?.focus();
  }

  return (
    <div className="flex items-center gap-3 pt-1.5 pb-0.5">
      <span className="w-28 shrink-0 whitespace-nowrap pl-2.5 text-sm text-muted-foreground">
        {label}
      </span>
      <div
        aria-disabled={disabled || undefined}
        aria-label={ariaLabel}
        className={SEGMENTED_TRACK_CLASS}
        role="radiogroup"
      >
        {allowed.map((effort, index) => {
          const checked = effort === value;
          const focusable = checked || (activeIndex < 0 && index === 0);
          const effortLabel = reasoningEffortLabel(effort, t);
          return (
            <button
              aria-checked={checked}
              className={`flex min-w-0 cursor-pointer items-center justify-center rounded-[7.5px] px-2 text-[12.5px] leading-none whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 ease-[cubic-bezier(0.4,0,0.2,1)] focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-1 disabled:cursor-not-allowed disabled:opacity-55 motion-reduce:transition-none ${
                checked
                  ? "bg-card font-[580] text-foreground shadow-[0_1px_3px_hsl(var(--town-foreground)/0.09),0_0_0_0.5px_hsl(var(--town-foreground)/0.06)]"
                  : "bg-transparent font-[470] text-muted-foreground hover:enabled:text-foreground"
              }`}
              disabled={disabled}
              key={effort}
              onClick={() => {
                if (!disabled) onChange(effort);
              }}
              onKeyDown={(event) => handleKeyDown(event, index)}
              role="radio"
              tabIndex={focusable ? 0 : -1}
              title={effortLabel}
              type="button"
            >
              <span className="truncate">{effortLabel}</span>
            </button>
          );
        })}
      </div>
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

interface RuntimeModelChoiceProps {
  readonly formatted: FormattedRuntimeModel;
  readonly localModel: LocalModel | undefined;
  readonly showStandardEngine?: boolean;
}

function useRuntimeModelChoiceParts({
  formatted,
  localModel,
  showStandardEngine = false,
}: RuntimeModelChoiceProps) {
  const t = useT();
  if (localModel) {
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
        ? stripEngineSuffix(formatted.name, localModel)
        : formatted.name;
    const showQuant = Boolean(
      localModel.quant &&
      hasCatalogMeta &&
      !displayName.toLowerCase().includes(localModel.quant.toLowerCase()),
    );
    const isStandby = localModel.state === "idle";
    const isLoaded = localModel.state === "loaded";
    const subtitle = localModel.quant
      ? `${t(agentRuntimeMessages.localModelSource)} · ${localModel.quant}`
      : formatted.subtitle;
    return {
      accelerated,
      displayName,
      engine,
      isDefault: formatted.isDefault,
      isLoaded,
      isStandby,
      localModel,
      quantAttr: showQuant ? localModel.quant : undefined,
      quantLabel: showQuant ? localModel.quant : undefined,
      showEngine,
      subtitle,
      tooltip: localPiModelTooltip(localModel, t),
    };
  }

  return {
    accelerated: false,
    displayName: formatted.name,
    engine: undefined,
    isDefault: formatted.isDefault,
    isLoaded: false,
    isStandby: false,
    localModel: undefined,
    quantAttr: formatted.quant,
    quantLabel: formatted.quantBadge,
    showEngine: false,
    subtitle: formatted.subtitle,
    tooltip: formatted.rawId || undefined,
  };
}

function RuntimeModelBadges({
  accelerated,
  engine,
  isDefault,
  isLoaded,
  isStandby,
  localModel,
  quantAttr,
  quantLabel,
  showEngine,
}: ReturnType<typeof useRuntimeModelChoiceParts>) {
  const t = useT();
  const hasAny =
    isDefault || quantLabel || (showEngine && engine) || isLoaded || isStandby;
  if (!hasAny) return null;
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {isDefault ? (
        <span
          className="inline-flex h-[19px] shrink-0 items-center rounded-full bg-muted px-[7px] text-[11px] font-[470] leading-none text-muted-foreground"
          data-model-default=""
          data-model-pill=""
        >
          {t(agentRuntimeMessages.defaultModelBadge)}
        </span>
      ) : null}
      {quantLabel ? (
        <span
          className="inline-flex h-[19px] shrink-0 items-center rounded-full bg-muted px-[7px] font-mono text-[10px] font-[470] leading-none text-muted-foreground"
          data-model-pill=""
          data-model-quant={quantAttr ?? quantLabel}
        >
          {quantLabel}
        </span>
      ) : null}
      {showEngine && engine ? (
        <span
          className={
            accelerated
              ? "inline-flex h-5 shrink-0 items-center rounded-full border border-[var(--app-card-info-border)] bg-[var(--app-mention-surface)] px-2 text-[11px] font-medium text-app-info"
              : "inline-flex h-5 shrink-0 items-center rounded-full bg-muted/70 px-2 text-[11px] font-medium text-muted-foreground"
          }
          data-engine={localModel?.engine}
          data-model-engine={localModel?.engine ?? engine}
          title={localModel?.engine_label ?? engine}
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
  );
}

/**
 * Single-line collapsed trigger content for Model pickers: clean human name
 * (ellipsis on overflow) plus optional quiet Default/quant/engine pills.
 */
export function RuntimeModelTriggerLabel(props: RuntimeModelChoiceProps) {
  const parts = useRuntimeModelChoiceParts(props);
  return (
    <span className="flex min-w-0 items-center gap-2" title={parts.tooltip}>
      <span className="min-w-0 truncate">{parts.displayName}</span>
      <RuntimeModelBadges {...parts} />
    </span>
  );
}

/**
 * Structured two-line Model option row: clean 13px primary name + quiet
 * Default/quant pills on line 1, subtle 11px monospace identifier or local
 * summary on line 2, and a right-aligned checkmark when selected.
 */
export function RuntimeModelOption({
  selected = false,
  ...props
}: RuntimeModelChoiceProps & { readonly selected?: boolean }) {
  const parts = useRuntimeModelChoiceParts(props);
  return (
    <span
      className="flex w-full min-w-0 items-center justify-between gap-2.5"
      title={parts.tooltip}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-[7px]">
          <span className="min-w-0 truncate text-[13px] font-[580] leading-[1.35] text-foreground">
            {parts.displayName}
          </span>
          <RuntimeModelBadges {...parts} />
        </span>
        {parts.subtitle ? (
          <span className="mt-px min-w-0 truncate font-mono text-[11px] leading-[1.3] text-muted-foreground opacity-85">
            {parts.subtitle}
          </span>
        ) : null}
      </span>
      {selected ? (
        <span
          aria-hidden="true"
          className="flex shrink-0 items-center text-foreground"
        >
          <Icon icon={Tick02Icon} size={14} />
        </span>
      ) : null}
    </span>
  );
}
