import { GENERAL_AGENT_INSTRUCTIONS } from "@linger/service-kit/agent-defaults";
import type { Translate } from "@/i18n/language";

import { starterAgentInstructionsMessages } from "./starter-agent-instructions.messages";

export const UNSET_AGENT_INSTRUCTIONS =
  "Instructions haven't been set yet. They'll be written from the first conversation.";

export function presentAgentInstructions(instructions: string) {
  const text = instructions.trim();
  if (!text || text === GENERAL_AGENT_INSTRUCTIONS.trim()) return "";
  const wrapped = text.match(/^<identity>\s*([\s\S]*?)\s*<\/identity>$/);
  return (wrapped?.[1] ?? text).trim();
}

/** Shows built-in default instructions in the interface language while keeping
 * custom instructions unchanged. */
export function displayAgentInstructions(
  instructions: string,
  t: Translate,
): string {
  const builtIn = Object.values(starterAgentInstructionsMessages).find(
    (message) => message.source === instructions,
  );
  return builtIn ? t(builtIn) : presentAgentInstructions(instructions);
}
