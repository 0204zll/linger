import type { Translate } from "@/i18n/language";

import { starterAgentMessages as m } from "./starter-agent.messages";
import type { TeamHubActorRef, TeamHubTenantAgent } from "./teamhub-types";

/** Word the built-in labels at the point of display. Actors in the directory
 * still carry the names used by the composer and TeamHub. */
export function agentDisplayName(name: string, t: Translate): string {
  if (name === m.newAgentName.source) return t(m.newAgentName);
  if (name === m.researchName.source) return t(m.researchName);
  if (name === m.reviewName.source) return t(m.reviewName);
  return name;
}

export function actorDisplayName(
  actor: Pick<TeamHubActorRef, "kind" | "display_name">,
  t: Translate,
): string {
  return actor.kind === "agent"
    ? agentDisplayName(actor.display_name, t)
    : actor.display_name;
}

export function agentDisplayDescription(
  { description = "", agent_type, created_by }: TeamHubTenantAgent,
  t: Translate,
): string {
  if (description === m.researchDescription.source)
    return t(m.researchDescription);
  if (description === m.reviewDescription.source) return t(m.reviewDescription);
  if (
    agent_type === "anotherme" &&
    description === `Private delegate for ${created_by.display_name}`
  ) {
    return t(m.anotherMeDescription, { name: created_by.display_name });
  }
  return description;
}
