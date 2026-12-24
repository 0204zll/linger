import {
  findRuntimeModelMatch,
  managedPiModelSource,
} from "@linger/service-kit/local-pi-model";

import { isServerSeededAgentOpeningGreeting } from "@/features/rooms/cards/agent-opening";
import type {
  TeamHubLocalComputerPage,
  TeamHubMessage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

export interface LocalModelMetricsTarget {
  readonly computerId: string;
  readonly agentId: string;
  readonly agentActorId: string;
  readonly agentName: string;
  readonly modelId?: string;
  readonly modelLabel?: string;
}

export interface LocalModelMetricsMessageContext {
  readonly directPeerId?: string;
  readonly hasEarlierMessages?: boolean;
  readonly isEarliestInRoom?: boolean;
  readonly nextMessage?: TeamHubMessage;
  readonly roomCreatedAt?: string;
}

/**
 * Returns the on-demand single-request metrics target for an Agent reply
 * message ONLY when the author is an owned Agent running a managed local
 * library Pi model and the message is a completed conversation reply. Strictly
 * excludes human messages, cloud models, BYOK, interim progress (`continues`)
 * messages, system/card messages, and verified server-seeded Agent opening
 * welcome messages (which have no local model run).
 */
export function resolveLocalModelMetricsTarget({
  agents,
  computers,
  currentActorId,
  directPeerId,
  hasEarlierMessages,
  isEarliestInRoom,
  message,
  nextMessage,
  roomCreatedAt,
}: {
  agents: readonly TeamHubTenantAgent[] | undefined;
  computers?: readonly TeamHubLocalComputerPage["items"][number][];
  currentActorId: string | undefined;
  directPeerId?: string;
  hasEarlierMessages?: boolean;
  isEarliestInRoom?: boolean;
  message: TeamHubMessage;
  nextMessage?: TeamHubMessage;
  roomCreatedAt?: string;
}): LocalModelMetricsTarget | undefined {
  if (!currentActorId || !agents?.length) return undefined;
  if (message.author.kind !== "agent") return undefined;
  if (message.author.id === currentActorId) return undefined;
  if (
    message.message_kind !== "conversation" ||
    message.continues === true ||
    message.card !== undefined ||
    Boolean(message.card_title) ||
    Boolean(message.card_context_message_id)
  ) {
    return undefined;
  }
  if (
    isServerSeededAgentOpeningGreeting(message, {
      directPeerId,
      hasEarlierMessages,
      isEarliestInRoom,
      next: nextMessage,
      roomCreatedAt,
    })
  ) {
    return undefined;
  }

  const agent = agents.find((item) => item.actor.id === message.author.id);
  if (!agent || agent.created_by.id !== currentActorId) return undefined;

  const placement = agent.runtime.placement;
  if (
    placement?.type !== "local" ||
    placement.runtime_type !== "pi" ||
    !placement.computer_id
  ) {
    return undefined;
  }

  const configuredModel = agent.runtime.model;
  const directSource = managedPiModelSource(configuredModel);
  if (directSource === "byok") return undefined;

  const runtimeModels = computers
    ?.find((item) => item.computer_id === placement.computer_id)
    ?.runtimes.find((item) => item.type === "pi")?.models;
  const matched = configuredModel
    ? findRuntimeModelMatch(runtimeModels, "pi", configuredModel)
    : undefined;
  const effectiveModelId = matched?.id ?? configuredModel;
  const effectiveSource = managedPiModelSource(effectiveModelId);

  if (effectiveSource !== "local") {
    return undefined;
  }

  return {
    computerId: placement.computer_id,
    agentId: agent.agent_management_id,
    agentActorId: agent.actor.id,
    agentName: agent.actor.display_name,
    modelId: effectiveModelId,
    modelLabel: matched?.label,
  };
}
