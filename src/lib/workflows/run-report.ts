/**
 * The report of a finished run (#556), for the conversations it goes to. A Contact Relationship Nurture
 * run has its own text (`nurture-completion-card.ts`).
 *
 * Fixed words and Signals' own counts only: a conversation reaches more readers than the run page, so
 * no name of a contact, no error and nothing the agent wrote goes in. The name of the workflow is the
 * one text of a person here.
 */
import type { WorkflowRun } from "@/lib/db/types";
import { readWaitingRunRecord } from "@/lib/rtx/waiting-run-record";
import { readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";
import { isWatchdogReleased } from "@/lib/rtx/workflow-run-watchdog-markers";
import type { CompletionCardKind } from "@/lib/workflows/completion-card-step";
import {
  CORRECTION_NOTE,
  REPORT_NOTE,
  buildNurtureCompletionCard,
  countSharedProposals,
  isNurtureRun,
  runPageNote,
} from "@/lib/workflows/nurture-completion-card";
import { summarizeSnowballCandidates } from "@/lib/workflows/snowball-candidates";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

const MAX_NAME_LENGTH = 80;

/** One line without formatting, so that a name can't look like a part of the report. */
function workflowName(run: WorkflowRun): string {
  const { templateName } = parseTemplateConfig(run.config);
  if (typeof templateName !== "string") return "Workflow";
  const plain = templateName.replace(/[`*_~#|<>[\]\\]/g, "").replace(/[\p{C}\s]+/gu, " ").trim();
  return [...plain].slice(0, MAX_NAME_LENGTH).join("").trim() || "Workflow";
}

/** Only a pipeline's result is Signals' own; any other one is what the agent sent. */
const isPipelineRun = (run: WorkflowRun) => parseTemplateConfig(run.config).pipeline !== undefined;

/** A pipeline that gave up before all contacts were done (#183). */
const isStoppedEarly = (run: WorkflowRun, continuation: unknown) =>
  isPipelineRun(run) && typeof continuation === "object" && continuation !== null
  && "outcome" in continuation && continuation.outcome === "stopped";

function stateText(run: WorkflowRun): string {
  const result = parseTemplateConfig(run.result);
  switch (run.status) {
    case "completed":
      if (result.partial === true) return "Completed, but the result is incomplete.";
      return isStoppedEarly(run, result.continuation)
        ? "Completed, but it stopped early. The reason is on the run page."
        : "Completed.";
    case "failed":
      return isWatchdogReleased(result)
        ? "Failed: its agent didn't report back."
        : "Failed. The reason is on the run page.";
    case "cancelled":
      return readWaitingRunRecord(run.config) && !readWorkflowTerminalLifecycle(run.config)
        ? "Cancelled. No agent got it."
        : "Cancelled.";
    default:
      return "The run has not ended.";
  }
}

const people = (count: number) => (count === 1 ? "1 person waits" : `${count} people wait`);
const drafts = (count: number) => (count === 1 ? "1 draft waits" : `${count} drafts wait`);

function countLines(run: WorkflowRun): string[] {
  const { processed, remainingBacklog } = parseTemplateConfig(run.result);
  const hasCounts = isPipelineRun(run) && typeof processed === "number" && typeof remainingBacklog === "number";
  const forApproval = countSharedProposals(run.id).get("awaiting_review") ?? 0;
  const forCheck = summarizeSnowballCandidates(run.id).awaitingVerification;
  return [
    ...(hasCounts ? [`Contacts: ${processed} processed, ${remainingBacklog} left.`] : []),
    ...(forApproval > 0 ? [`${drafts(forApproval)} for approval in Signals.`] : []),
    ...(forCheck > 0 ? [`${people(forCheck)} for a check in Signals.`] : []),
  ];
}

/** `correction` when an earlier report of this run said that its agent didn't report back. */
export function buildRunReport(run: WorkflowRun, kind: CompletionCardKind = "report"): string {
  if (isNurtureRun(run)) return buildNurtureCompletionCard(run, kind);
  return [
    `**${workflowName(run)}: ${kind === "correction" ? "corrected report" : "report"}**`,
    REPORT_NOTE,
    ...(kind === "correction" ? [CORRECTION_NOTE] : []),
    "",
    `Run \`${run.id}\`: ${stateText(run)}`,
    ...countLines(run),
    "",
    runPageNote(run.id),
  ].join("\n");
}
