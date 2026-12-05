import { normalizeLocalPiModel } from "@linger/service-kit/local-pi-model";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

type Schemas = components["schemas"];

type EngineIdentity = Pick<
  Schemas["LocalModel"],
  "engine" | "engine_display_name"
>;

/** Inference engine names read the same in every language. */
const engineBadgeLabels: Record<Schemas["LocalModelEngine"], string> = {
  "llama.cpp": "llama.cpp",
  polystrata: "PolyStrata",
  strata: "Strata",
  mlx: "MLX",
};

/** Compact engine pill label from the structured `engine` field. */
export function engineBadgeCopy(
  engine: Schemas["LocalModelEngine"] | undefined,
): string | undefined {
  if (!engine) return undefined;
  return Object.hasOwn(engineBadgeLabels, engine)
    ? engineBadgeLabels[engine]
    : undefined;
}

/**
 * The engine's display name from structured `engine`, falling back to
 * `engine_display_name` when a newer catalog reports an engine this client
 * has no fixed badge for (such as `MLX`).
 */
export function engineNameCopy(model: EngineIdentity): string | undefined {
  return engineBadgeCopy(model.engine) ?? model.engine_display_name;
}

/** Whether an inference engine or model runs on an accelerated engine (`PolyStrata` / `Strata`). */
export function isAcceleratedEngine(
  value: Schemas["LocalModelEngine"] | EngineIdentity | undefined,
): boolean {
  if (!value) return false;
  if (typeof value === "string") {
    return value === "polystrata" || value === "strata";
  }
  return (
    value.engine === "polystrata" ||
    value.engine === "strata" ||
    (!value.engine &&
      (value.engine_display_name === "PolyStrata" ||
        value.engine_display_name === "Strata"))
  );
}

/**
 * Drops the ` · <engine>` suffix localmodels 0.1.0.dev105+ appends to a
 * non-llama.cpp name that shares a name and quantization with a llama.cpp row.
 * Callers that also render an engine badge must use this so the engine is not
 * shown twice.
 */
export function stripEngineSuffix(
  name: string,
  engineOrModel: Schemas["LocalModelEngine"] | EngineIdentity | undefined,
): string {
  const engine =
    typeof engineOrModel === "string" ? engineOrModel : engineOrModel?.engine;
  const engineLabel =
    engine === "llama.cpp"
      ? undefined
      : typeof engineOrModel === "string"
        ? engineBadgeCopy(engineOrModel)
        : engineOrModel
          ? engineNameCopy(engineOrModel)
          : undefined;
  if (!engineLabel) return name;
  const suffix = ` · ${engineLabel}`;
  if (name.length > suffix.length && name.endsWith(suffix)) {
    return name.slice(0, -suffix.length).trimEnd();
  }
  return name;
}

/** Engine badge label shown when multiple engines exist or the engine is accelerated. */
export function resolveEngineBadge(
  engineOrModel: Schemas["LocalModelEngine"] | EngineIdentity | undefined,
  showEngineBadge: boolean,
): string | undefined {
  if (!engineOrModel) return undefined;
  if (!(showEngineBadge || isAcceleratedEngine(engineOrModel))) {
    return undefined;
  }
  return typeof engineOrModel === "string"
    ? engineBadgeCopy(engineOrModel)
    : engineNameCopy(engineOrModel);
}

export interface LocalModelEngineBadge {
  readonly engine?: Schemas["LocalModelEngine"];
  readonly label: string;
  readonly title: string;
}

/**
 * Engine badges keyed by normalized Pi model ID when a Computer exposes
 * multiple local inference engines or an accelerated engine such as PolyStrata.
 */
export function localModelEngineBadges(
  localModels: Schemas["LocalModelsView"] | undefined,
): ReadonlyMap<string, LocalModelEngineBadge> {
  const badges = new Map<string, LocalModelEngineBadge>();
  if (!localModels?.available) return badges;
  const engines = new Set(
    localModels.models
      .map((entry) => engineNameCopy(entry.model))
      .filter(Boolean),
  );
  const multiEngine = engines.size > 1;
  for (const entry of localModels.models) {
    const { engine, engine_label, pi_model } = entry.model;
    if (!pi_model) continue;
    const label = resolveEngineBadge(entry.model, multiEngine);
    if (!label) continue;
    badges.set(normalizeLocalPiModel(pi_model), {
      ...(engine ? { engine } : {}),
      label,
      title: engine_label ?? label,
    });
  }
  return badges;
}
