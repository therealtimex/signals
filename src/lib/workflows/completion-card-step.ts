/**
 * The run step that records the report to a thread (#553). No database: the run page and the sender
 * read it here.
 */
import { z } from "zod";
import type { WorkflowStep } from "@/lib/db/types";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

export const COMPLETION_CARD_TOOL = "completion_card";

const inputSchema = z.object({
  /** `correction` follows a report that said the run had failed, when its agent reports after all. */
  kind: z.enum(["report", "correction"]),
  /** The thread that started the run, or the run's own. */
  thread: z.enum(["reply_thread", "run_thread"]),
  /** The report said "failed", and Signals had ended the run so: an agent may still report. */
  saidWatchdogFailed: z.boolean(),
  /** The state of the run that the report names. */
  runStatus: z.string().optional(),
  /** How often a later start of Signals tried to send it. */
  triesAfterStop: z.number().optional(),
});
const outputSchema = z.object({
  /** `refused`: certainly not delivered. `unknown`, and `sending` that stays: it may have arrived. */
  state: z.enum(["sending", "posted", "refused", "unknown"]),
});

export type CompletionCardKind = z.infer<typeof inputSchema>["kind"];
export type CompletionCardState = z.infer<typeof outputSchema>["state"];
export type CompletionCardStep = z.infer<typeof inputSchema> & z.infer<typeof outputSchema>;

/** Null for any other step. */
export function readCompletionCardStep(
  step: Pick<WorkflowStep, "tool" | "input" | "output">,
): CompletionCardStep | null {
  if (step.tool !== COMPLETION_CARD_TOOL) return null;
  const input = inputSchema.safeParse(parseTemplateConfig(step.input));
  const output = outputSchema.safeParse(parseTemplateConfig(step.output));
  return input.success && output.success ? { ...input.data, ...output.data } : null;
}
