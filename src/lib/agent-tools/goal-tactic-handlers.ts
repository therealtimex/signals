import { z } from "zod";
import { privateFlag } from "@/lib/agent-tools/private-data";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";
import { resolveSignalsBaseUrlFromEnv } from "@/lib/rtx/resolve-signals-base-url";
import { dispatchGoalTactic } from "@/lib/workflows/dispatch-goal-tactic";

export const dispatchGoalTacticSchema = z.object({
  contactId: z.string().min(1),
  goal: z
    .enum(RELATIONSHIP_GOAL_ENUM)
    .optional()
    .describe("Relationship goal to pursue. Defaults to follow_back, as the dispatch route does."),
  customPrompt: z
    .string()
    .optional()
    .describe("Replaces the generated tactic's agent prompt as the run's system prompt. A fresh contact runbook still reaches the run in its own section."),
  includeLocalOnly: privateFlag(
    "Give the run's agent what is private about the contact too: persona, seen posts, exchanges and runbook. Default false: the run works with shared evidence only. The task and the returned tactic never use private evidence.",
  ),
});

/** `POST /api/contacts/{id}/dispatch-goal-tactic` as a tool, preflight included (#593). */
export async function handleDispatchGoalTactic(input: z.infer<typeof dispatchGoalTacticSchema>) {
  return dispatchGoalTactic({
    contactId: input.contactId,
    goal: input.goal,
    customPrompt: input.customPrompt,
    signalsBaseUrl: resolveSignalsBaseUrlFromEnv(),
    includeLocalOnly: input.includeLocalOnly,
  });
}
