/**
 * What a run records while Signals keeps it back (#556): a run that waits until the agent of its
 * template is done. No database and no RealTimeX, so that the queries and the pages can read it here.
 *
 * Only this record makes a `pending` run a waiting one. Follow-on runs and runs of the webhook
 * trigger can be `pending` without it, and nothing here may send those.
 */
import { z } from "zod";
import {
  parseWorkflowRunConfig,
  readWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";

/** Server-owned, and hidden from the brief by its underscore. */
export const WAITING_RUN_CONFIG_KEY = "_waiting";

/** A run that waited this long isn't sent any more: it would come as a surprise. */
export const WAITING_LIMIT_MS = 24 * 60 * 60 * 1000;

const startSchema = z.object({
  /** The caller's config. The template is merged in again when the run is sent. */
  config: z.record(z.string(), z.unknown()).optional(),
  /** Only a prompt that the caller wrote. */
  systemPrompt: z.string().optional(),
  /**
   * The prompt of a goal's tactic is made again when the run is sent, and never stored: it can hold
   * what is private about the contact.
   */
  goalTacticPrompt: z.object({ includeLocalOnly: z.boolean() }).optional(),
  goalTacticDispatch: z.record(z.string(), z.unknown()).optional(),
  contactRunbook: z.record(z.string(), z.unknown()).optional(),
  replyThread: z.unknown().optional(),
  /**
   * The person got the key for the guest report of an event with the answer to the start. Signals keeps
   * its hash, as for a run that starts at once, and the report is stored under it when the run is sent.
   */
  eventReportKeyHash: z.string().optional(),
});

const recordSchema = z.object({
  /** When the run began to wait, in epoch milliseconds. It stays when a send is given up. */
  since: z.number(),
  /** The run whose agent it waits for; null when nobody knows one. */
  behindRunId: z.string().nullable(),
  /** Set when Signals began to send the run. */
  claimedAt: z.number().optional(),
  /** Which start of Signals sends it. */
  claimedBy: z.string().optional(),
  /** The wait ended although RealTimeX couldn't tell whether the agent was idle. */
  sentUnsure: z.boolean().optional(),
  start: startSchema,
});
export type WaitingRunRecord = z.infer<typeof recordSchema>;
export type WaitingRunStart = WaitingRunRecord["start"];

export function readWaitingRunRecord(config: unknown): WaitingRunRecord | null {
  const record = recordSchema.safeParse(parseWorkflowRunConfig(config)[WAITING_RUN_CONFIG_KEY]);
  return record.success ? record.data : null;
}

/** A run that was handed over doesn't wait, whatever else its row says. */
export function isWaitingRun(run: { status: string; config: string | null }): boolean {
  return (
    run.status === "pending" &&
    readWaitingRunRecord(run.config) !== null &&
    readWorkflowTerminalLifecycle(run.config) === null
  );
}

/** For an answer about a run that was to start: the run ahead while it waits, or null when it doesn't. */
export function readRunAhead(
  run: { status: string; config: string | null } | undefined,
): { behindRunId: string | null } | null {
  if (!run || !isWaitingRun(run)) return null;
  return { behindRunId: readWaitingRunRecord(run.config)?.behindRunId ?? null };
}

/** What the caller sent, for the run that may continue this one (#850). Only runs that can be continued have it. */
export const RUN_START_CONFIG_KEY = "_start";
/** The run that this one continues. */
export const CONTINUES_CONFIG_KEY = "_continues";
/**
 * Which start of Signals began to hand this run to an agent. Such a run stores its hand-over before the
 * message goes out, and a record of each report. No other run has the key.
 */
export const STARTED_IN_CONFIG_KEY = "_startedIn";

/** Only Signals writes these three, and no run takes them over from another one. */
export function withoutContinuationRecords(config: Record<string, unknown>): Record<string, unknown> {
  const {
    [RUN_START_CONFIG_KEY]: _start,
    [CONTINUES_CONFIG_KEY]: _continues,
    [STARTED_IN_CONFIG_KEY]: _startedIn,
    ...rest
  } = config;
  return rest;
}

export function readRunStart(config: unknown): { config: Record<string, unknown> } | null {
  const start = z.object({ config: z.record(z.string(), z.unknown()) })
    .safeParse(parseWorkflowRunConfig(config)[RUN_START_CONFIG_KEY]);
  return start.success ? start.data : null;
}

export function readContinuedRunId(config: unknown): string | null {
  const record = z.object({ runId: z.string() }).safeParse(parseWorkflowRunConfig(config)[CONTINUES_CONFIG_KEY]);
  return record.success ? record.data.runId : null;
}

/** The run for a page or an answer: what it was started with stays in Signals. */
export function withoutWaitingStart<T extends { config: string | null }>(run: T): T {
  const hidden = [WAITING_RUN_CONFIG_KEY, RUN_START_CONFIG_KEY, STARTED_IN_CONFIG_KEY];
  if (!hidden.some((key) => run.config?.includes(key))) return run;
  const { [RUN_START_CONFIG_KEY]: ownStart, [STARTED_IN_CONFIG_KEY]: startedIn, ...config } =
    parseWorkflowRunConfig(run.config);
  const record = config[WAITING_RUN_CONFIG_KEY];
  if (!record || typeof record !== "object") {
    return ownStart === undefined && startedIn === undefined ? run : { ...run, config: JSON.stringify(config) };
  }
  const { start: _start, ...shown } = record as Record<string, unknown>;
  return { ...run, config: JSON.stringify({ ...config, [WAITING_RUN_CONFIG_KEY]: { ...shown, start: {} } }) };
}
