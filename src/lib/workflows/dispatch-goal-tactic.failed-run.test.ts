/**
 * #623: a goal-tactic dispatch whose run ends failed (the agent refuses, the watchdog times it out
 * or loses it, or RealTimeX refuses the handoff) must not leave the contact's goal `in_progress`
 * and its high-priority agent task open. The task is marked blocked with the reason; the goal goes
 * back to what it was before the dispatch while its goal/status/timestamp still match. The
 * timestamp has one-second resolution: the fixed-clock case documents that ownership limitation.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { handleCompleteWorkflowRun } from "@/lib/agent-tools/handlers";
import { completeWorkflowRunSchema } from "@/lib/agent-tools/schemas";
import { getContactById, updateContact } from "@/lib/db/queries/contacts";
import { getTaskById, updateTask } from "@/lib/db/queries/tasks";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import * as workflowCompletionThread from "@/lib/rtx/workflow-completion-thread";
import { releaseTimedOutWorkflowTerminalRun } from "@/lib/rtx/workflow-run-terminal-watchdog";
import * as workflowEvents from "@/lib/webhooks/workflow-events";
import { dispatchGoalTactic } from "@/lib/workflows/dispatch-goal-tactic";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, seedDispatchFixture } from "@/test/dispatch-goal-fixture";

type RtxInput = {
  templateId: string;
  config?: Record<string, unknown>;
  goalTacticDispatch?: unknown;
};

const state = vi.hoisted(() => ({
  outcome: "accepted" as "accepted" | "refused",
}));

// Stands in for RealTimeX: it stores the run as `runTemplateViaRtx` does (the config the caller
// passed, plus the dispatch record it owns under `_goalTacticDispatch`), then accepts or refuses.
vi.mock("@/lib/agents/run-template-via-rtx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agents/run-template-via-rtx")>()),
  runTemplateViaRtx: vi.fn(async (input: RtxInput) => {
    const run = createWorkflowRun({
      templateId: input.templateId,
      workflowType: "agent",
      status: "running",
      trigger: "template",
      startedAt: Math.floor(Date.now() / 1000),
      config: JSON.stringify({
        ...(input.config ?? {}),
        ...(input.goalTacticDispatch ? { _goalTacticDispatch: input.goalTacticDispatch } : {}),
        rtxRuntimeSessionId: "cli-agent:nurture",
      }),
    });
    if (state.outcome === "refused") {
      updateWorkflowRun(run.id, {
        status: "failed",
        completedAt: Math.floor(Date.now() / 1000),
        errors: JSON.stringify(["RealTimeX refused the terminal dispatch"]),
      });
      return {
        success: false,
        error: "RealTimeX refused the terminal dispatch",
        errorCode: "rtx_dispatch_failed",
        httpStatus: 502,
        workflowRunId: run.id,
      };
    }
    return {
      success: true,
      workflowRunId: run.id,
      threadPath: "Signals/Contact Relationship Nurture",
    };
  }),
}));

let storageDir = "";
let personality: PersonalityStatusDependencies = {};

function stubRunSideEffects() {
  vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue({
    emitted: false,
    reason: "test",
  } as unknown as workflowEvents.EmitWorkflowCompletedResult);
  vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
    posted: false,
  } as Awaited<ReturnType<typeof workflowCompletionThread.postWorkflowCompletionThreadMessage>>);
  vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
    stopped: [],
    failed: [],
  });
}

async function dispatchFor(
  name: string,
  goal?: { relationshipGoal: "follow_back" | "connect" | null; relationshipGoalStatus: "not_started" | null },
) {
  const contact = createDispatchContact(name, "x");
  if (goal) updateContact(contact.id, goal);
  const before = getContactById(contact.id)!;
  const result = await dispatchGoalTactic({ contactId: contact.id }, { personality });
  return { contact, before, result };
}

describe("dispatchGoalTactic when the run ends failed (#623)", () => {
  beforeEach(async () => {
    resetCoreTables();
    resetPersonalityStore();
    resetWritingStore();
    vi.restoreAllMocks();
    stubRunSideEffects();
    state.outcome = "accepted";
    storageDir = mkdtempSync(join(tmpdir(), "signals-dispatch-failed-run-"));
    const fixture = await seedDispatchFixture(storageDir, {
      voice: "approved",
      defaultTarget: "verified",
      platform: "x",
    });
    personality = fixture.personality;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("reverts a goal it started and blocks its task when the agent reports the run failed", async () => {
    const { contact, result } = await dispatchFor("Refused Contact", {
      relationshipGoal: "follow_back",
      relationshipGoalStatus: "not_started",
    });
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("in_progress");
    expect(getTaskById(result.taskId)?.status).toBe("todo");

    await handleCompleteWorkflowRun({
      runId: result.workflowRunId!,
      status: "failed",
      errors: ["Writing gate refused: default LinkedIn target is unbound"],
    });

    const after = getContactById(contact.id)!;
    expect(after.relationshipGoal).toBe("follow_back");
    expect(after.relationshipGoalStatus).toBe("not_started");
    const task = getTaskById(result.taskId)!;
    expect(task.status).toBe("blocked");
    expect(task.description).toContain(result.workflowRunId!);
    expect(task.description).toContain("Writing gate refused: default LinkedIn target is unbound");
  });

  it("clears a goal the dispatch set on a contact that had none", async () => {
    const { contact, result } = await dispatchFor("No Goal Contact");
    expect(getContactById(contact.id)).toMatchObject({
      relationshipGoal: "follow_back",
      relationshipGoalStatus: "in_progress",
    });

    await handleCompleteWorkflowRun({ runId: result.workflowRunId!, status: "failed" });

    const after = getContactById(contact.id)!;
    expect(after.relationshipGoal).toBeNull();
    expect(after.relationshipGoalStatus).toBeNull();
    expect(getTaskById(result.taskId)?.status).toBe("blocked");
  });

  it("leaves the goal and task alone when the run completes", async () => {
    const { contact, result } = await dispatchFor("Completed Contact", {
      relationshipGoal: "follow_back",
      relationshipGoalStatus: "not_started",
    });

    await handleCompleteWorkflowRun({ runId: result.workflowRunId!, status: "completed" });

    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("in_progress");
    expect(getTaskById(result.taskId)?.status).toBe("todo");
  });

  it("keeps a goal or task the run moved itself before it failed", async () => {
    const { contact, result } = await dispatchFor("Moved Contact", {
      relationshipGoal: "follow_back",
      relationshipGoalStatus: "not_started",
    });
    // The agent marked the goal achieved and the task done, then reported the run failed.
    updateContact(contact.id, { relationshipGoalStatus: "achieved" });
    updateTask(result.taskId, { status: "done" });

    await handleCompleteWorkflowRun({ runId: result.workflowRunId!, status: "failed" });

    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("achieved");
    expect(getTaskById(result.taskId)?.status).toBe("done");
  });

  it("documents that same-second goal writes returning to the dispatched state can be reverted", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_795_000_000_100);
    const { contact, result } = await dispatchFor("Reset Contact", {
      relationshipGoal: "follow_back",
      relationshipGoalStatus: "not_started",
    });
    const dispatchStamp = getContactById(contact.id)!.relationshipGoalUpdatedAt;
    updateContact(contact.id, { relationshipGoalStatus: "achieved" });
    updateContact(contact.id, { relationshipGoalStatus: "in_progress" });
    expect(getContactById(contact.id)!.relationshipGoalUpdatedAt).toBe(dispatchStamp);

    await handleCompleteWorkflowRun({ runId: result.workflowRunId!, status: "failed" });

    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("not_started");
    expect(getTaskById(result.taskId)?.status).toBe("blocked");
  });

  it("keeps a goal moved away and back in a later second", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_795_000_000_100);
    const { contact, result } = await dispatchFor("Later Write Contact", {
      relationshipGoal: "follow_back",
      relationshipGoalStatus: "not_started",
    });
    const dispatchStamp = getContactById(contact.id)!.relationshipGoalUpdatedAt;
    clock.mockReturnValue(1_795_000_001_100);
    updateContact(contact.id, { relationshipGoalStatus: "not_started" });
    clock.mockReturnValue(1_795_000_002_100);
    updateContact(contact.id, { relationshipGoalStatus: "in_progress" });
    expect(getContactById(contact.id)!.relationshipGoalUpdatedAt).not.toBe(dispatchStamp);

    await handleCompleteWorkflowRun({ runId: result.workflowRunId!, status: "failed" });

    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("in_progress");
    expect(getTaskById(result.taskId)?.status).toBe("blocked");
  });

  it("settles a completed run explicitly reporting all writing refused and no draft", async () => {
    const { contact, result } = await dispatchFor("Completed Refusal Contact", {
      relationshipGoal: "follow_back",
      relationshipGoalStatus: "not_started",
    });
    const input = completeWorkflowRunSchema.parse({
      runId: result.workflowRunId!,
      status: "completed",
      errors: ["Writing gate refused: Personality drifted after dispatch"],
      result: { writingOutcome: "refused_no_draft" },
    });
    await handleCompleteWorkflowRun(input);

    const run = getWorkflowRun(result.workflowRunId!)!;
    expect(run.status).toBe("completed");
    expect(JSON.parse(run.result!)).toMatchObject({ writingOutcome: "refused_no_draft" });
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("not_started");
    expect(getTaskById(result.taskId)).toMatchObject({ status: "blocked" });
    expect(getTaskById(result.taskId)?.description).toContain("ended refused");
    expect(getTaskById(result.taskId)?.description).toContain("Personality drifted after dispatch");
    const description = getTaskById(result.taskId)?.description;
    await handleCompleteWorkflowRun(input);
    expect(getTaskById(result.taskId)?.description).toBe(description);
  });

  it("does not infer refusal from a completed run's prose or zero drafts", async () => {
    const { contact, result } = await dispatchFor("No Signal Contact", {
      relationshipGoal: "follow_back",
      relationshipGoalStatus: "not_started",
    });
    await handleCompleteWorkflowRun({
      runId: result.workflowRunId!,
      status: "completed",
      errors: ["Writing gate refused: Personality drifted after dispatch"],
      result: { summary: "Every writing intent refused; no proposal or draft was produced" },
    });
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("in_progress");
    expect(getTaskById(result.taskId)?.status).toBe("todo");
  });

  it("keeps an already-done task after an explicit completed refusal", async () => {
    const { result } = await dispatchFor("Done Task Refusal Contact");
    updateTask(result.taskId, { status: "done" });
    await handleCompleteWorkflowRun({
      runId: result.workflowRunId!, status: "completed",
      result: { writingOutcome: "refused_no_draft" },
    });
    expect(getTaskById(result.taskId)?.status).toBe("done");
  });

  it("accepts legacy completion payloads and rejects an ambiguous writing outcome", () => {
    expect(completeWorkflowRunSchema.safeParse({ runId: "run", status: "completed" }).success).toBe(true);
    expect(completeWorkflowRunSchema.safeParse({
      runId: "run", status: "completed", result: { writingOutcome: "refused" },
    }).success).toBe(false);
  });

  it("reverts and blocks when the watchdog fails a timed-out run", async () => {
    const { contact, result } = await dispatchFor("Timed Out Contact", {
      relationshipGoal: "follow_back",
      relationshipGoalStatus: "not_started",
    });
    updateWorkflowRun(result.workflowRunId!, {
      startedAt: Math.floor(Date.now() / 1000) - 8 * 60 * 60,
    });

    const released = await releaseTimedOutWorkflowTerminalRun(result.workflowRunId!);
    expect(released).toMatchObject({ released: true });

    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("not_started");
    const task = getTaskById(result.taskId)!;
    expect(task.status).toBe("blocked");
    expect(task.description).toContain(result.workflowRunId!);
  });

  it("keeps the restored goal when N7d arrives after launch failure", async () => {
    state.outcome = "refused";
    const { contact, result } = await dispatchFor("Late Handoff Contact");
    expect(result.rtxDispatched).toBe(false);
    expect(getWorkflowRun(result.workflowRunId!)?.status).toBe("failed");
    expect(getTaskById(result.taskId)?.status).toBe("blocked");
    const restored = { relationshipGoal: null, relationshipGoalStatus: null };
    expect(getContactById(contact.id)).toMatchObject(restored);

    // A refused write and an ignored write both preserve the restored pair.
    await Promise.allSettled([invokeAgentTool("update_contact", {
      contactId: contact.id,
      relationshipGoalStatus: "in_progress",
    })]);
    expect(getContactById(contact.id)).toMatchObject(restored);

    // A tagged goal write must be refused by settlement, even with a valid goal/status pair.
    await expect(invokeAgentTool("update_contact", {
      contactId: contact.id,
      runId: result.workflowRunId,
      relationshipGoal: "connect",
      relationshipGoalStatus: "in_progress",
    })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(getContactById(contact.id)).toMatchObject(restored);
  });

  it("rejects a settled run's writes to a restored goal and accepts other writers", async () => {
    state.outcome = "refused";
    const { contact, result } = await dispatchFor("Restored Goal", {
      relationshipGoal: "follow_back", relationshipGoalStatus: "not_started",
    });
    updateTask(result.taskId, { status: "done", description: "Reviewed" });
    await invokeAgentTool("complete_workflow_run", { runId: result.workflowRunId, status: "completed" });
    expect(getWorkflowRun(result.workflowRunId!)?.status).toBe("completed");
    expect(getTaskById(result.taskId)?.status).toBe("done");
    const input = { contactId: contact.id, relationshipGoalStatus: "in_progress" };
    await expect(invokeAgentTool("update_contact", { ...input, runId: result.workflowRunId }))
      .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("Stop this run") });
    await expect(invokeAgentTool("log_interaction", {
      contactId: contact.id, runId: result.workflowRunId, interactionType: "connection_accepted",
    })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("not_started");

    await invokeAgentTool("update_contact", input);
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("in_progress");
    state.outcome = "accepted";
    const live = await dispatchFor("Live Run");
    await invokeAgentTool("update_contact", {
      ...input, runId: live.result.workflowRunId, relationshipGoalStatus: "achieved",
    });
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("achieved");
  });

  it("reverts and blocks at once when RealTimeX refuses the handoff", async () => {
    state.outcome = "refused";
    const { contact, result } = await dispatchFor("Handoff Refused Contact", {
      relationshipGoal: "follow_back",
      relationshipGoalStatus: "not_started",
    });

    expect(result.rtxDispatched).toBe(false);
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("not_started");
    const task = getTaskById(result.taskId)!;
    expect(task.status).toBe("blocked");
    expect(task.description).toContain("RealTimeX refused the terminal dispatch");
    expect(result.task.status).toBe("blocked");
  });
});
