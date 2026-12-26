/**
 * What a run records about the thread it was given (#556). No database and no RealTimeX, so
 * that the queries can read it here.
 */
import { z } from "zod";
import { parseWorkflowRunConfig } from "@/lib/rtx/workflow-terminal-lifecycle";

/** Server-owned, and hidden from the brief by its underscore. */
export const RUN_THREAD_CONFIG_KEY = "_runThread";

const recordSchema = z.object({
  /** 1 is the template's thread; 2 and up are the ones for runs while another waits for a person. */
  number: z.number().int().min(1),
  /** When the run took the thread, in epoch milliseconds. */
  claimedAt: z.number(),
});
export type RunThreadRecord = z.infer<typeof recordSchema>;

export function readRunThreadRecord(config: unknown): RunThreadRecord | null {
  const record = recordSchema.safeParse(parseWorkflowRunConfig(config)[RUN_THREAD_CONFIG_KEY]);
  return record.success ? record.data : null;
}
