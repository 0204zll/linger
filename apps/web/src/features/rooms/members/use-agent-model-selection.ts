import {
  findRuntimeModelMatch,
  normalizeLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import { useQuery } from "@tanstack/react-query";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import {
  localModelEngineBadges,
  type LocalModelEngineBadge,
  stripEngineSuffix,
} from "@/features/local-models/local-model-engine";
import { localModelsQueryOptions } from "@/features/local-models/local-models-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import { composerMessages } from "../chat/composer.messages";
import { runtimeModelLabel } from "./runtime-model-label";

export const reasoningEffortMessages: Readonly<Record<string, Message>> = {
  off: composerMessages.effortOff,
  none: composerMessages.effortNone,
  minimal: composerMessages.effortMinimal,
  low: composerMessages.effortLow,
  medium: composerMessages.effortMedium,
  high: composerMessages.effortHigh,
  xhigh: composerMessages.effortExtraHigh,
  max: composerMessages.effortMaximum,
  ultra: composerMessages.effortUltra,
};

/** The effort's name; a component passes its own `t` to follow the language. */
export function reasoningEffortLabel(
  value: TeamHubAgentReasoningEffort,
  t: Translate = translate,
) {
  const message = Object.hasOwn(reasoningEffortMessages, value)
    ? reasoningEffortMessages[value]
    : undefined;
  if (message) return t(message);
  const words = value.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : value;
}

export { normalizeLocalPiModel };

export interface ResolvedAgentModelDisplay {
  readonly engineBadge?: LocalModelEngineBadge;
  readonly label?: string;
}

/**
 * Resolves the human-readable model label and optional local engine badge for
 * an Agent's current runtime so compact triggers can shorten long model names
 * without truncating the engine suffix.
 */
export function useResolvedAgentModelDisplay(
  client: TeamHubClient,
  tenantId: string,
  runtime: TeamHubTenantAgent["runtime"] | undefined,
): ResolvedAgentModelDisplay {
  const t = useT();
  const placement = runtime?.placement;
  const computerId =
    placement?.type === "local" ? placement.computer_id : undefined;
  const computers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(computerId),
  });
  const runtimeModels = computers.data?.items
    .find((item) => item.computer_id === computerId)
    ?.runtimes.find((item) => item.type === placement?.runtime_type)?.models;
  const catalogModel =
    placement?.runtime_type && runtime?.model
      ? findRuntimeModelMatch(
          runtimeModels,
          placement.runtime_type,
          runtime.model,
        )
      : undefined;
  const catalogLabel = catalogModel && runtimeModelLabel(catalogModel, t);
  const resolvedPiModel =
    placement?.runtime_type === "pi"
      ? normalizeLocalPiModel(catalogModel?.id ?? runtime?.model)
      : undefined;
  const isLocalLibraryPiModel = Boolean(
    placement?.runtime_type === "pi" &&
    computerId &&
    resolvedPiModel &&
    (resolvedPiModel.startsWith("localmodels-lib-") ||
      resolvedPiModel.startsWith("localmodels-library/")),
  );
  const localModels = useQuery({
    ...localModelsQueryOptions(client, tenantId, computerId ?? ""),
    enabled: isLocalLibraryPiModel,
  });
  const localModelLabel = localModels.data?.available
    ? localModels.data.models.find(
        (item) =>
          normalizeLocalPiModel(item.model.pi_model) === resolvedPiModel,
      )?.model.name
    : undefined;
  const engineBadge = resolvedPiModel
    ? localModelEngineBadges(localModels.data).get(resolvedPiModel)
    : undefined;
  const rawLabel =
    catalogLabel ??
    localModelLabel ??
    (runtime?.model
      ? runtimeModelLabel({ id: runtime.model, label: runtime.model }, t)
      : undefined);
  const label =
    rawLabel && engineBadge
      ? stripEngineSuffix(rawLabel, engineBadge.engine)
      : rawLabel;
  return { engineBadge, label };
}

/**
 * Resolves the human-readable model label for an Agent's current runtime,
 * falling back to the Computer's local-models catalog for local Pi models not
 * yet reflected in the Computer runtime catalog.
 */
export function useResolvedAgentModelLabel(
  client: TeamHubClient,
  tenantId: string,
  runtime: TeamHubTenantAgent["runtime"],
): string;
export function useResolvedAgentModelLabel(
  client: TeamHubClient,
  tenantId: string,
  runtime: TeamHubTenantAgent["runtime"] | undefined,
): string | undefined;
export function useResolvedAgentModelLabel(
  client: TeamHubClient,
  tenantId: string,
  runtime: TeamHubTenantAgent["runtime"] | undefined,
): string | undefined {
  const { engineBadge, label } = useResolvedAgentModelDisplay(
    client,
    tenantId,
    runtime,
  );
  return label && engineBadge ? `${label} · ${engineBadge.label}` : label;
}
