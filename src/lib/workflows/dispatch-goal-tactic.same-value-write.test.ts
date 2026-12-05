/**
 * #623, second fix: the customer check on 0.2.29 failed because the nurture brief's step N7d has
 * the run's agent call `update_contact` with `relationshipGoalStatus: "in_progress"`, which the
 * dispatch had already set. That same-value write moved `relationshipGoalUpdatedAt`, and the
 * settlement of the failed run then took the goal for someone else's and left it in progress.
 *
 * These tests replay that sequence through the agent tools, a second apart as in the customer's
 * run: dispatch, the N7d `update_contact`, then `complete_workflow_run` with `status: "failed"`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { getContactById } from "@/lib/db/queries/contacts";
import { getTaskById } from "@/lib/db/queries/tasks";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import * as workflowCompletionThread from "@/lib/rtx/workflow-completion-thread";
import * as workflowEvents from "@/lib/webhooks/workflow-events";
import { dispatchGoalTactic } from "@/lib/workflows/dispatch-goal-tactic";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, seedDispatchFixture } from "@/test/dispatch-goal-fixture";

type RtxInput = { templateId: string; config?: Record<string, unknown>; goalTacticDispatch?: unknown };

// Stands in for RealTimeX: stores the run as `runTemplateViaRtx` does and accepts the handoff.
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
      }),
    });
    return { success: true, workflowRunId: run.id, threadPath: "Signals/Contact Relationship Nurture" };
  }),
}));

let storageDir = "";
let personality: PersonalityStatusDependencies = {};
const DISPATCH_MS = 1_796_446_905_100;

async function seed(platform: "x" | "linkedin") {
  resetCoreTables();
  resetPersonalityStore();
  resetWritingStore();
  vi.restoreAllMocks();
  vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue({
    emitted: false,
    reason: "test",
  } as unknown as workflowEvents.EmitWorkflowCompletedResult);
  vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
    posted: false,
  } as Awaited<ReturnType<typeof workflowCompletionThread.postWorkflowCompletionThreadMessage>>);
  vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({ stopped: [], failed: [] });
  storageDir = mkdtempSync(join(tmpdir(), "signals-dispatch-same-value-"));
  const fixture = await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified", platform });
  personality = fixture.personality;
}

/** Dispatch at DISPATCH_MS and return a clock the test moves forward in whole seconds. */
async function dispatchAt(platform: "x" | "linkedin", goal?: "connect") {
  const clock = vi.spyOn(Date, "now").mockReturnValue(DISPATCH_MS);
  const contact = createDispatchContact(`Same Value ${platform}`, platform);
  expect(getContactById(contact.id)).toMatchObject({ relationshipGoal: null, relationshipGoalStatus: null });
  const result = await dispatchGoalTactic({ contactId: contact.id, ...(goal ? { goal } : {}) }, { personality });
  const dispatched = getContactById(contact.id)!;
  expect(dispatched.relationshipGoalStatus).toBe("in_progress");
  expect(dispatched.relationshipGoalUpdatedAt).toBe(Math.floor(DISPATCH_MS / 1000));
  const at = (secondsAfterDispatch: number) => clock.mockReturnValue(DISPATCH_MS + secondsAfterDispatch * 1000);
  return { contact, result, dispatched, at };
}

describe("a failed dispatch run after the agent re-wrote the same goal (#623)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("restores the prior goal after N7d's same-value update_contact (the customer's connect run)", async () => {
    await seed("linkedin");
    const { contact, result, at } = await dispatchAt("linkedin", "connect");
    expect(getContactById(contact.id)?.relationshipGoal).toBe("connect");

    at(269); // the customer's run wrote 1796447174, 269 s after the dispatch's 1796446905
    await invokeAgentTool("update_contact", { contactId: contact.id, relationshipGoalStatus: "in_progress" });
    // The cause: on 0.2.29 this same-value write moved the stamp to 1796447174.
    expect(getContactById(contact.id)?.relationshipGoalUpdatedAt).toBe(1_796_446_905);
    at(300);
    await invokeAgentTool("complete_workflow_run", {
      runId: result.workflowRunId!,
      status: "failed",
      errors: ["Writing gate refused"],
    });

    expect(getTaskById(result.taskId)?.status).toBe("blocked");
    expect(getContactById(contact.id)).toMatchObject({ relationshipGoal: null, relationshipGoalStatus: null });
  });

  it("restores the prior goal when the same goal and status are both sent again", async () => {
    await seed("x");
    const { contact, result, dispatched, at } = await dispatchAt("x");

    at(5);
    await invokeAgentTool("update_contact", {
      contactId: contact.id,
      relationshipGoal: dispatched.relationshipGoal,
      relationshipGoalStatus: "in_progress",
    });
    expect(getContactById(contact.id)?.relationshipGoalUpdatedAt).toBe(dispatched.relationshipGoalUpdatedAt);
    at(10);
    await invokeAgentTool("complete_workflow_run", { runId: result.workflowRunId!, status: "failed" });

    expect(getTaskById(result.taskId)?.status).toBe("blocked");
    expect(getContactById(contact.id)).toMatchObject({ relationshipGoal: null, relationshipGoalStatus: null });
  });

  it("keeps a different goal the run set in a later second", async () => {
    await seed("x");
    const { contact, result, at } = await dispatchAt("x");

    at(5);
    await invokeAgentTool("update_contact", {
      contactId: contact.id,
      relationshipGoal: "repost_amplification",
      relationshipGoalStatus: "in_progress",
    });
    at(10);
    await invokeAgentTool("complete_workflow_run", { runId: result.workflowRunId!, status: "failed" });

    expect(getTaskById(result.taskId)?.status).toBe("blocked");
    expect(getContactById(contact.id)).toMatchObject({ relationshipGoal: "repost_amplification", relationshipGoalStatus: "in_progress" });
  });

  it("keeps a goal the run marked achieved in a later second", async () => {
    await seed("x");
    const { contact, result, dispatched, at } = await dispatchAt("x");

    at(5);
    await invokeAgentTool("update_contact", { contactId: contact.id, relationshipGoalStatus: "achieved" });
    at(10);
    await invokeAgentTool("complete_workflow_run", { runId: result.workflowRunId!, status: "failed" });

    expect(getContactById(contact.id)).toMatchObject({
      relationshipGoal: dispatched.relationshipGoal,
      relationshipGoalStatus: "achieved",
    });
  });

  it("keeps the goal of a run that completes after the same-value write", async () => {
    await seed("x");
    const { contact, result, dispatched, at } = await dispatchAt("x");

    at(5);
    await invokeAgentTool("update_contact", { contactId: contact.id, relationshipGoalStatus: "in_progress" });
    at(10);
    await invokeAgentTool("complete_workflow_run", { runId: result.workflowRunId!, status: "completed" });

    expect(getTaskById(result.taskId)?.status).toBe("todo");
    expect(getContactById(contact.id)).toMatchObject({
      relationshipGoal: dispatched.relationshipGoal,
      relationshipGoalStatus: "in_progress",
    });
  });
});
