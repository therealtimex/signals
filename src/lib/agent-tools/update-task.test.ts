/**
 * #614: `update_task` lets a goal-tactic dispatch run close the task its dispatch created, and
 * nothing else; it never reopens or flips a task that is done or that settlement blocked (#623).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleCompleteWorkflowRun } from "@/lib/agent-tools/handlers";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact } from "@/lib/db/queries/contacts";
import { createTask, getTaskById, updateTask } from "@/lib/db/queries/tasks";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import * as workflowCompletionThread from "@/lib/rtx/workflow-completion-thread";
import * as workflowEvents from "@/lib/webhooks/workflow-events";
import {
  GOAL_TACTIC_DISPATCH_CONFIG_KEY,
  type GoalTacticDispatchRecord,
} from "@/lib/workflows/goal-tactic-dispatch-outcome";
import { resetCoreTables } from "@/test/db";

function stubRunSideEffects() {
  vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue({
    emitted: false,
    reason: "test",
  } as unknown as workflowEvents.EmitWorkflowCompletedResult);
  vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
    posted: false,
  } as Awaited<ReturnType<typeof workflowCompletionThread.postWorkflowCompletionThreadMessage>>);
  vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({ stopped: [], failed: [] });
}

/** A dispatch as `dispatchGoalTactic` leaves it: a contact, its open task, and a running run. */
function dispatch(name = "Ada Example") {
  const contact = createContact({ name });
  const task = createTask({
    title: `[Follow back] ${name}`,
    taskType: "follow_up",
    status: "todo",
    priority: "high",
    assignee: "agent",
    relatedContactId: contact.id,
  });
  const record: GoalTacticDispatchRecord = {
    contactId: contact.id,
    taskId: task.id,
    goal: "follow_back",
    goalSet: false,
    priorGoal: null,
    priorStatus: null,
    goalUpdatedAt: null,
  };
  const run = createWorkflowRun({
    workflowType: "agent",
    status: "running",
    trigger: "template",
    startedAt: Math.floor(Date.now() / 1000),
    config: JSON.stringify({ taskId: task.id, [GOAL_TACTIC_DISPATCH_CONFIG_KEY]: record }),
  });
  return { contact, task, run };
}

describe("update_task (#614)", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.restoreAllMocks();
    stubRunSideEffects();
  });

  it("completes the run's own dispatch task, and a retry is a no-op", async () => {
    const { task, run } = dispatch();
    const first = await invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "done" });
    expect(first).toMatchObject({ id: task.id, status: "done", changed: true });
    expect(getTaskById(task.id)).toMatchObject({ status: "done" });
    expect(getTaskById(task.id)?.completedAt).toEqual(expect.any(Number));

    const again = await invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "done" });
    expect(again).toMatchObject({ status: "done", changed: false });
  });

  it("moves a todo task to in_progress, then to done", async () => {
    const { task, run } = dispatch();
    await expect(
      invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "in_progress" }),
    ).resolves.toMatchObject({ status: "in_progress", changed: true });
    expect(getTaskById(task.id)?.completedAt ?? null).toBeNull();
    await expect(
      invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "done" }),
    ).resolves.toMatchObject({ status: "done", changed: true });
  });

  it("refuses a task that is not the run's dispatch task", async () => {
    const { run } = dispatch("Ada Example");
    const other = dispatch("Grace Other");
    const unrelated = createTask({ title: "Someone's task", status: "todo", assignee: "user" });

    for (const taskId of [other.task.id, unrelated.id]) {
      await expect(
        invokeAgentTool("update_task", { taskId, runId: run.id, status: "done" }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(getTaskById(other.task.id)?.status).toBe("todo");
    expect(getTaskById(unrelated.id)?.status).toBe("todo");
  });

  it("refuses a run without a dispatch record, and an unknown run", async () => {
    const task = createTask({ title: "Plain task", status: "todo", assignee: "user" });
    const run = createWorkflowRun({
      workflowType: "agent",
      status: "running",
      trigger: "template",
      config: JSON.stringify({ taskId: task.id }),
    });
    await expect(
      invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "done" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      invokeAgentTool("update_task", { taskId: task.id, runId: "missing-run", status: "done" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(getTaskById(task.id)?.status).toBe("todo");
  });

  it("never moves a done task back to in_progress", async () => {
    const { task, run } = dispatch();
    updateTask(task.id, { status: "done" });
    await expect(
      invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "in_progress" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(getTaskById(task.id)?.status).toBe("done");
  });

  it("refuses a late write after the run failed and settlement blocked the task", async () => {
    const { task, run } = dispatch();
    await handleCompleteWorkflowRun({ runId: run.id, status: "failed", errors: ["browser lost"] });
    expect(getTaskById(task.id)?.status).toBe("blocked");

    await expect(
      invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "done" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(getTaskById(task.id)).toMatchObject({ status: "blocked", completedAt: null });
  });

  it("refuses a late write after a completed run reported refused_no_draft", async () => {
    const { task, run } = dispatch();
    await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      summary: "every intent refused",
      result: { writingOutcome: "refused_no_draft" },
    });
    expect(getTaskById(task.id)?.status).toBe("blocked");

    await expect(
      invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "done" }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("has settled") });
    expect(getTaskById(task.id)).toMatchObject({ status: "blocked", completedAt: null });
  });

  it("refuses a failed run even after its blocked task was reopened by hand", async () => {
    // The task is open again, so only the run check (not the conditional update) can refuse.
    const { task, run } = dispatch();
    await handleCompleteWorkflowRun({ runId: run.id, status: "failed", errors: ["browser lost"] });
    expect(getTaskById(task.id)?.status).toBe("blocked");
    updateTask(task.id, { status: "todo" });

    await expect(
      invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "done" }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("has settled") });
    expect(getTaskById(task.id)).toMatchObject({ status: "todo", completedAt: null });
  });

  it("refuses a task moved to another contact, even at the requested status", async () => {
    const { task, run } = dispatch("Ada Example");
    const other = createContact({ name: "Grace Other" });
    updateTask(task.id, { relatedContactId: other.id, status: "done" });

    await expect(
      invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "done" }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("no longer linked") });
    expect(getTaskById(task.id)).toMatchObject({ status: "done", relatedContactId: other.id });
  });

  it("does not flip a task blocked by hand", async () => {
    const { task, run } = dispatch();
    updateTask(task.id, { status: "blocked" });
    await expect(
      invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "done" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(getTaskById(task.id)?.status).toBe("blocked");
  });

  it("rejects any other status", async () => {
    const { task, run } = dispatch();
    await expect(
      invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "todo" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      invokeAgentTool("update_task", { taskId: task.id, status: "done" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});
