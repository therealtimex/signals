/**
 * Sends the runs that Signals keeps back until the agent of their template is done (#556).
 *
 * The one-minute maintenance pass calls this, and the clean-up after the end of a run. RealTimeX is
 * asked only while a run waits: one question per thread, answered within five seconds or not at all.
 * No answer means that the run keeps waiting.
 */
import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { mergedIntoContactId, resolveSurvivingContactId } from "@/lib/contacts/dedupe/merge";
import { isContactArchived } from "@/lib/db/contact-archive";
import { db } from "@/lib/db/client";
import { getContactById } from "@/lib/db/queries/contacts";
import {
  cancelWaitingRow,
  claimWaitingRun,
  listWaitingRuns,
  setRunAhead,
} from "@/lib/db/queries/waiting-runs";
import { getTemplate } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import type { WorkflowRun, WorkflowTemplate } from "@/lib/db/types";
import { isBrowserInUse, needsSignedInBrowser } from "@/lib/rtx/browser-in-use";
import { getSignalsRtxWorkspaceSlug } from "@/lib/rtx/cli-provisioning";
import { isRtxEmbedded, type EnvLike } from "@/lib/rtx/env";
import type { ReplyThreadInput } from "@/lib/rtx/reply-thread";
import { resolveSignalsBaseUrlFromEnv } from "@/lib/rtx/resolve-signals-base-url";
import { createInspect, readWhatRunWaitsFor, type Inspect } from "@/lib/rtx/run-thread";
import {
  WAITING_LIMIT_MS,
  readWaitingRunRecord,
  type WaitingRunRecord,
} from "@/lib/rtx/waiting-run-record";
import { postWorkflowCompletionThreadMessage } from "@/lib/rtx/workflow-completion-thread";
import { parseWorkflowRunConfig, readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";
import type { ContactRunbookRef } from "@/lib/runbook/hand-off";
import { withFailedStart } from "@/lib/workflows/chaining";
import { readReasonNotToSend } from "@/lib/workflows/continuation";
import { renewGoalTacticStart } from "@/lib/workflows/dispatch-goal-tactic";
import {
  readGoalTacticDispatchRecord,
  settleGoalTacticDispatchFailure,
} from "@/lib/workflows/goal-tactic-dispatch-outcome";
import { mergeRunConfig } from "@/lib/workflows/template-brief";

export const CANCELLED_WHILE_WAITING = "Cancelled while the run waited. No agent got it.";
export const WAITED_TOO_LONG =
  "The run waited for more than 24 hours, so Signals cancelled it. No agent got it. You can start it again.";

/** A send goes on in the background after this time, so that it doesn't hold up the other checks. */
const PASS_WAITS_FOR_A_SEND_MS = 60_000;

export type WaitingRunsResult = { sent: string[]; failed: string[]; cancelled: string[] };

/** End a run that waits and undo what its start set. False when it doesn't wait any more. */
export function cancelWaitingRun(
  runId: string,
  reason = CANCELLED_WHILE_WAITING,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): boolean {
  // Both or neither: nothing repairs a goal later whose run was cancelled.
  const isCancelled = db.transaction(() => {
    const run = cancelWaitingRow(runId, reason);
    if (run) settleGoalOfRun(run, reason, "cancelled");
    return run !== null;
  }, { behavior: "immediate" });
  // No agent will report this end. Nobody waits for the message, and it never fails.
  if (isCancelled) void postWorkflowCompletionThreadMessage({ id: runId }, env, fetchImpl);
  return isCancelled;
}

/** Undo what the dispatch of a goal's tactic set, for a run that ended before it reported. */
export function settleGoalOfRun(
  run: WorkflowRun,
  reason: string,
  outcome: "failed" | "cancelled" | "cancelled_at_work",
): void {
  const dispatch = readGoalTacticDispatchRecord(run.config);
  if (!dispatch) return;
  // A merge moves the task to the contact that stays.
  const contactId = resolveSurvivingContactId(dispatch.contactId);
  settleGoalTacticDispatchFailure({ ...dispatch, contactId }, { runId: run.id, reason, outcome });
}

/** A run whose config names one contact makes no sense once that one is gone. A run with a list goes on. */
function describeLostContact(config: Record<string, unknown>): string | null {
  const contactId = config.targetContactId ?? config.contactId;
  if (typeof contactId !== "string") return null;
  const contact = getContactById(contactId);
  const what = !contact
    ? "deleted"
    : mergedIntoContactId(contact.metadata)
      ? "merged into another contact"
      : isContactArchived(contact.metadata)
        ? "archived"
        : null;
  return what && `The contact was ${what} while the run waited, so Signals didn't send it.`;
}

async function send(
  run: WorkflowRun,
  record: WaitingRunRecord,
  inspect: Inspect,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<"sent" | "waits" | "failed"> {
  const { start } = record;
  const config = parseWorkflowRunConfig(run.config);
  const dispatch = readGoalTacticDispatchRecord(run.config);
  const signalsBaseUrl = resolveSignalsBaseUrlFromEnv(env);
  try {
    const lostContact = describeLostContact(config);
    if (lostContact) throw new Error(lostContact);
    const renewedPrompt = dispatch
      ? await renewGoalTacticStart({
          contactId: dispatch.contactId,
          goal: dispatch.goal,
          platform: String(config.targetPlatform),
          signalsBaseUrl,
          prompt: start.goalTacticPrompt ?? null,
        })
      : null;
    const result = await runTemplateViaRtx(
      {
        templateId: run.templateId!,
        config: start.config,
        systemPrompt: renewedPrompt ?? start.systemPrompt,
        goalTacticPrompt: start.goalTacticPrompt,
        goalTacticDispatch: dispatch ?? undefined,
        contactRunbook: start.contactRunbook as ContactRunbookRef | undefined,
        replyThread: start.replyThread as ReplyThreadInput | undefined,
        signalsBaseUrl,
        existingRunId: run.id,
        waited: { since: record.since, inspect },
      },
      env as NodeJS.ProcessEnv,
      fetchImpl,
    );
    if (result.success) return result.waiting ? "waits" : "sent";
    throw new Error(result.error);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const now = getWorkflowRun(run.id);
    // The start records most of its failures itself. A hand-off that nobody confirmed stays live.
    if (now?.status === "running") {
      updateWorkflowRun(run.id, {
        status: "failed",
        completedAt: Math.floor(Date.now() / 1000),
        errors: JSON.stringify([reason]),
        errorItems: 1,
      });
    }
    // For a follow-on run: its contacts can go to another run, unless an agent may have them.
    const ended = getWorkflowRun(run.id);
    const handOver = readWorkflowTerminalLifecycle(ended?.config)?.dispatch.state ?? "failed";
    if (ended?.status === "failed" && handOver === "failed") {
      updateWorkflowRun(run.id, { config: withFailedStart(ended.config) });
    }
    try {
      settleGoalOfRun(run, reason, "failed");
    } catch (settleError) {
      console.warn(`[waiting-runs] could not undo the dispatch of run ${run.id}:`, settleError);
    }
    if (ended?.status === "failed") {
      void postWorkflowCompletionThreadMessage({ id: run.id, agentMayHaveIt: handOver !== "failed" }, env, fetchImpl);
    }
    return "failed";
  }
}

/**
 * End what has waited too long or has nothing left to continue (#850), and send the oldest run of each template if its agent is done. At most
 * one run per template: the next one waits for that one. Runs that need the signed-in browser are normally
 * sent one after the other, and only while nobody uses it (#948). With a template, RealTimeX is asked only for
 * the runs of that one.
 */
export async function sendWaitingRuns(
  options: { env?: EnvLike; fetchImpl?: typeof fetch; templateId?: string; waitForSendMs?: number } = {},
): Promise<WaitingRunsResult> {
  const { env = process.env, fetchImpl = fetch, waitForSendMs = PASS_WAITS_FOR_A_SEND_MS } = options;
  const result: WaitingRunsResult = { sent: [], failed: [], cancelled: [] };
  const lines = new Map<string, { template: WorkflowTemplate; run: WorkflowRun; record: WaitingRunRecord; last: string }>();
  for (const run of listWaitingRuns()) {
    const record = readWaitingRunRecord(run.config);
    if (!record) continue;
    const reasonToEnd = Date.now() - record.since >= WAITING_LIMIT_MS ? WAITED_TOO_LONG : readReasonNotToSend(run);
    if (reasonToEnd) {
      try {
        if (cancelWaitingRun(run.id, reasonToEnd, env, fetchImpl)) result.cancelled.push(run.id);
      } catch (error) {
        console.warn(`[waiting-runs] could not end run ${run.id}:`, error);
      }
      continue;
    }
    if (options.templateId && run.templateId !== options.templateId) continue;
    const template = run.templateId ? getTemplate(run.templateId) : undefined;
    if (!template) continue;
    const line = lines.get(template.id);
    if (!line) {
      lines.set(template.id, { template, run, record, last: run.id });
      continue;
    }
    // The run ahead of it may have been cancelled or sent.
    if (record.behindRunId !== line.last) setRunAhead(run.id, line.last);
    line.last = run.id;
  }
  if (lines.size === 0 || !isRtxEmbedded(env)) return result;

  const workspaceSlug = getSignalsRtxWorkspaceSlug(env);
  type Line = { template: WorkflowTemplate; run: WorkflowRun; record: WaitingRunRecord };
  // What its start will get. The stored config of a run that continues another one (#850) doesn't name its kind.
  const configOf = ({ template, record }: Line) => mergeRunConfig(template, record.start.config);
  const isForBrowser = (line: Line) => needsSignedInBrowser(configOf(line));
  const sendNext = async (line: Line): Promise<void> => {
    const { template, run, record } = line;
    const inspect = createInspect(workspaceSlug, env, fetchImpl);
    const reason = await readWhatRunWaitsFor(
      { template, workspaceSlug, runId: run.id, waitingSince: record.since, inspect },
      env,
    );
    if (reason) {
      if (reason.behindRunId !== record.behindRunId) setRunAhead(run.id, reason.behindRunId);
      return;
    }
    // Before the run gets a thread: that would be made and named again at every try.
    if (isForBrowser(line) && (await isBrowserInUse(run.id, configOf(line), env, fetchImpl))) {
      // Its page mustn't name a run ahead that has ended. One that hasn't can be the one in the browser.
      const ahead = record.behindRunId ? getWorkflowRun(record.behindRunId) : undefined;
      if (record.behindRunId && ahead?.status !== "running" && ahead?.status !== "pending") setRunAhead(run.id, null);
      return;
    }
    // Again: RealTimeX took a moment to answer. The next pass cancels it.
    if (readReasonNotToSend(run)) return;
    const claimed = claimWaitingRun(run.id);
    if (!claimed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      send(claimed, record, inspect, env, fetchImpl),
      new Promise<"waits">((resolve) => {
        timer = setTimeout(() => resolve("waits"), waitForSendMs);
      }),
    ]);
    clearTimeout(timer);
    if (outcome !== "waits") result[outcome].push(run.id);
  };
  const forBrowser: Line[] = [];
  const others: Line[] = [];
  for (const line of lines.values()) (isForBrowser(line) ? forBrowser : others).push(line);
  const sendThoseForBrowser = async () => {
    for (const line of forBrowser) await sendNext(line);
  };
  await Promise.all([...others.map(sendNext), sendThoseForBrowser()]);
  return result;
}
