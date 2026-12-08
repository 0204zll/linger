/**
 * Prompt sizing tier for the Runtime's placed model context window:
 * - "minimal": up to 32K tokens, preserving identity, delivery, core teamhub signatures, and strict rules
 * - "compact": up to 128K tokens, condensing prose while keeping detail
 * - "full": above 128K tokens or unknown context window
 */
export type InstructionTier = "full" | "compact" | "minimal";

// Must stay equal to piMinimalSkillsMaxContextWindow in
// apps/computer/local-daemon/internal/provider/native/pi_skills.go so the 32K
// minimal prompt tier and minimal Pi skill index switch at the same window.
export const MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW = 32 * 1024;
export const COMPACT_INSTRUCTIONS_MAX_CONTEXT_WINDOW = 128 * 1024;

export function instructionTierForContextWindow(
  contextWindow: number | undefined,
): InstructionTier {
  if (contextWindow === undefined) return "full";
  if (contextWindow <= MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW) {
    return "minimal";
  }
  if (contextWindow <= COMPACT_INSTRUCTIONS_MAX_CONTEXT_WINDOW) {
    return "compact";
  }
  return "full";
}
