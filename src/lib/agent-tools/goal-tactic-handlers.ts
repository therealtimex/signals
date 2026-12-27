import { z } from "zod";
import { privateFlag } from "@/lib/agent-tools/private-data";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";
import { INVALID_REPLY_THREAD, replyThreadSchema } from "@/lib/rtx/reply-thread";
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
  replyThread: replyThreadSchema.optional().catch(INVALID_REPLY_THREAD).describe(
    "The thread you work in, if the run's report should come there. When the run ends, Signals puts one short report into it instead of the run's own thread; it starts no turn of yours. A thread that isn't in the workspace Signals is linked with, or can't be found, is ignored, and the run starts anyway: `replyThread` in the answer says where the report goes.",
  ),
});

/** `POST /api/contacts/{id}/dispatch-goal-tactic` as a tool, preflight included (#593). */
export async function handleDispatchGoalTactic(input: z.infer<typeof dispatchGoalTacticSchema>) {
  return dispatchGoalTactic({
    contactId: input.contactId,
    goal: input.goal,
    customPrompt: input.customPrompt,
    replyThread: input.replyThread,
    signalsBaseUrl: resolveSignalsBaseUrlFromEnv(),
    includeLocalOnly: input.includeLocalOnly,
  });
}
