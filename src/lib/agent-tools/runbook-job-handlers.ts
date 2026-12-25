import type { z } from "zod";
import type {
  completeRunbookJobSchema,
  generateContactRunbookSchema,
  getRunbookJobSchema,
} from "@/lib/agent-tools/schemas";
import type { AgentToolContext } from "@/lib/agent-tools/types";
import { getContactRunbookById } from "@/lib/db/queries/contact-runbooks";
import {
  completeRunbookJob,
  failRunbookJob,
  getRunbookJobById,
  isRunbookJobOpen,
  timeOutRunbookJob,
} from "@/lib/db/queries/runbook-jobs";
import { cappedContactFacts, UNTRUSTED_TEXT_NOTICE } from "@/lib/runbook/research-brief";
import {
  describeRunbook,
  describeRunbookJob,
  describeRunbookResearchStart,
  requestRunbookResearch,
} from "@/lib/runbook/research-job";

const ISSUE_MAX_CHARS = 300;
const ISSUES_MAX = 10;
const STOP_NOTE = "Stop working in this thread. Signals closes this terminal session.";

function jobNotFound(jobId: string) {
  return { success: false, code: "RUNBOOK_JOB_NOT_FOUND", error: `Runbook job not found: ${jobId}` };
}

/** `POST /api/contacts/{id}/runbook/generate` as a tool. */
export async function handleGenerateContactRunbook(
  input: z.infer<typeof generateContactRunbookSchema>,
  context?: AgentToolContext,
) {
  return describeRunbookResearchStart(await requestRunbookResearch({ ...input, signalsBaseUrl: context?.signalsBaseUrl }));
}

export async function handleGetRunbookJob(input: z.infer<typeof getRunbookJobSchema>) {
  timeOutRunbookJob(input.jobId);
  const job = getRunbookJobById(input.jobId);
  if (!job) return jobNotFound(input.jobId);
  const read = { ...describeRunbookJob(job), notice: UNTRUSTED_TEXT_NOTICE };
  if (isRunbookJobOpen(job.status)) return { ...read, contactFacts: cappedContactFacts(job) };
  const result = job.resultRunbookId ? getContactRunbookById(job.resultRunbookId) : null;
  if (!result) return read;
  return { ...read, private: result.private, runbook: result.runbook && describeRunbook(result.runbook) };
}

export async function handleCompleteRunbookJob(input: z.infer<typeof completeRunbookJobSchema>) {
  if (!input.success) {
    timeOutRunbookJob(input.jobId);
    const error = input.error?.trim() || "The agent could not finish the research.";
    const failed = failRunbookJob(input.jobId, { error, errorCode: "agent_failed" });
    const job = getRunbookJobById(input.jobId);
    if (!job) return jobNotFound(input.jobId);
    if (failed) return { accepted: true, jobId: job.id, status: job.status, message: STOP_NOTE };
    return {
      success: false,
      code: "RUNBOOK_JOB_NOT_ACTIVE",
      error: `Runbook job ${job.id} already ended (${job.status}); nothing changed. ${STOP_NOTE}`,
      status: job.status,
    };
  }

  const result = completeRunbookJob({ jobId: input.jobId, synthesis: input.synthesis, model: input.model });
  switch (result.outcome) {
    case "completed":
      return {
        accepted: true,
        jobId: result.job.id,
        status: result.job.status,
        runbookId: result.runbook.id,
        scope: result.runbook.scope,
        private: result.runbook.scope === "local_only",
        message: STOP_NOTE,
      };
    case "already_completed":
      return {
        accepted: true,
        idempotent: true,
        jobId: result.job.id,
        status: result.job.status,
        runbookId: result.runbookId,
        message: STOP_NOTE,
      };
    case "refused":
      if (result.reason === "not_found") return jobNotFound(input.jobId);
      return {
        success: false,
        code: "RUNBOOK_JOB_NOT_ACTIVE",
        error: result.message,
        reason: result.reason,
        status: result.job?.status,
      };
    case "invalid":
      return {
        success: false,
        code: "VALIDATION_ERROR",
        error:
          result.attemptsRemaining > 0
            ? "The runbook was not saved. Fix the issues and submit it again."
            : `The runbook was not saved, and the job failed. ${STOP_NOTE}`,
        details: {
          // An issue can repeat what was submitted, which can be page text of any length.
          issues: result.issues.slice(0, ISSUES_MAX).map((issue) => issue.slice(0, ISSUE_MAX_CHARS)),
          attemptsRemaining: result.attemptsRemaining,
        },
        status: result.job.status,
      };
  }
}
