import { z } from "zod";
import { teamHubIdSchema } from "../message-segments.js";

export const availableAgentSchema = z
  .object({
    actor_id: teamHubIdSchema.describe(
      "Exact Agent Actor ID accepted by create_room.",
    ),
    name: z.string().min(1).max(120).describe("Current Agent display name."),
    description: z
      .string()
      .max(1_000)
      .describe("Current Human-facing description of the Agent's capability."),
    runtime: z
      .enum(["codex", "claude", "pi", "antigravity"])
      .optional()
      .describe("Saved Runtime for a Sponsor-owned Agent when requested."),
    model: z.string().min(1).max(120).optional().describe("Saved model ID."),
    reasoning_effort: z
      .string()
      .min(1)
      .max(20)
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u)
      .optional()
      .describe("Saved reasoning effort for the selected model."),
    computer_id: teamHubIdSchema.optional().describe("Assigned Computer ID."),
    workspace_grant_id: teamHubIdSchema
      .optional()
      .describe("Assigned workspace grant ID."),
  })
  .strict()
  .describe("One active General Agent of the current Human sponsor.");

export const listAvailableAgentsInputSchema = z
  .object({
    cursor: teamHubIdSchema
      .optional()
      .describe("Continuation cursor returned by the preceding page."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(50)
      .describe("Maximum number of Agents to return."),
    include_runtime: z
      .boolean()
      .optional()
      .describe("Include saved runtime settings for the Sponsor's own Agents."),
  })
  .strict()
  .describe("Pagination for Sponsor-authorized Agent discovery.");

export const listAvailableAgentsOutputSchema = z
  .object({
    agents: z
      .array(availableAgentSchema)
      .max(100)
      .describe("Sponsor-authorized active General Agents in this page."),
    next_cursor: teamHubIdSchema
      .optional()
      .describe("Continuation cursor when more Agents remain."),
  })
  .strict()
  .describe("Active General Agents of the current Human sponsor.");
export const listAvailableAgentsSchema = {
  input: listAvailableAgentsInputSchema,
  output: listAvailableAgentsOutputSchema,
};
