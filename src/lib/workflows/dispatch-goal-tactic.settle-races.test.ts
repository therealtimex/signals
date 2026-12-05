/**
 * #623 v3: writes that land while a goal-tactic dispatch is in flight.
 *
 * 1. The preflight awaits the Personality binding. A goal edit made during that await must win:
 *    the dispatch decides, records and writes the goal from a read taken after the preflight, and
 *    the preflight's goal rules hold for that read.
 * 2. Blocking the task is one conditional statement: a task completed after any earlier read is
 *    never set back to blocked.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCompleteWorkflowRun } from "@/lib/agent-tools/handlers";
import { AgentToolError } from "@/lib/agent-tools/types";
import { db } from "@/lib/db/client";
import { getContactById, updateContact, type ContactUpdateInput } from "@/lib/db/queries/contacts";
import * as taskQueries from "@/lib/db/queries/tasks";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { tasks } from "@/lib/db/schema";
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

/** The fixture's Personality, with a capability probe that edits the contact's goal before it resolves. */
function personalityEditingGoal(contactId: string, edit: ContactUpdateInput): PersonalityStatusDependencies {
  const probe = personality.probeCapability!;
  return {
    ...personality,
    probeCapability: async (...args: Parameters<NonNullable<PersonalityStatusDependencies["probeCapability"]>>) => {
      updateContact(contactId, edit);
      return probe(...args);
    },
  };
}

async function seed(platform: "x" | "linkedin") {
  resetCoreTables();
  resetPersonalityStore();
  resetWritingStore();
  vi.restoreAllMocks();
  stubRunSideEffects();
  storageDir = mkdtempSync(join(tmpdir(), "signals-dispatch-races-"));
  const fixture = await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified", platform });
  personality = fixture.personality;
}

describe("a goal edited while the dispatch preflight runs (#623 v3)", () => {
  afterEach(() => {
    rmSync(storageDir, { recursive: true, force: true });
  });

  describe("follow_back on X", () => {
    beforeEach(async () => {
      await seed("x");
    });

    it("keeps a goal started during the preflight, and a failed run leaves it", async () => {
      const contact = createDispatchContact("Started Meanwhile", "x");
      const result = await dispatchGoalTactic(
        { contactId: contact.id },
        { personality: personalityEditingGoal(contact.id, { relationshipGoal: "partnership", relationshipGoalStatus: "in_progress" }) },
      );
      expect(getContactById(contact.id)).toMatchObject({
        relationshipGoal: "partnership",
        relationshipGoalStatus: "in_progress",
      });

      await handleCompleteWorkflowRun({ runId: result.workflowRunId!, status: "failed", errors: ["refused"] });

      expect(getContactById(contact.id)).toMatchObject({
        relationshipGoal: "partnership",
        relationshipGoalStatus: "in_progress",
      });
      expect(taskQueries.getTaskById(result.taskId)?.status).toBe("blocked");
    });

    it("restores a not-started goal set during the preflight, not the one before it", async () => {
      const contact = createDispatchContact("Set Meanwhile", "x");
      const result = await dispatchGoalTactic(
        { contactId: contact.id },
        { personality: personalityEditingGoal(contact.id, { relationshipGoal: "warm_conversation", relationshipGoalStatus: "not_started" }) },
      );
      expect(getContactById(contact.id)).toMatchObject({
        relationshipGoal: "follow_back",
        relationshipGoalStatus: "in_progress",
      });

      await handleCompleteWorkflowRun({ runId: result.workflowRunId!, status: "failed", errors: ["refused"] });

      expect(getContactById(contact.id)).toMatchObject({
        relationshipGoal: "warm_conversation",
        relationshipGoalStatus: "not_started",
      });
    });
  });

  describe("connect on LinkedIn", () => {
    beforeEach(async () => {
      await seed("linkedin");
    });

    it("refuses with contact_has_other_goal when another goal was started during the preflight", async () => {
      const contact = createDispatchContact("Connect Meanwhile", "linkedin");
      const tasksBefore = taskQueries.getTasksByContact(contact.id).length;

      const error = await dispatchGoalTactic(
        { contactId: contact.id, goal: "connect" },
        { personality: personalityEditingGoal(contact.id, { relationshipGoal: "partnership", relationshipGoalStatus: "in_progress" }) },
      ).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(AgentToolError);
      const details = (error as AgentToolError).details as { reason?: string; preflight?: Array<{ code: string }> };
      expect(details.reason).toBe("dispatch_preflight_failed");
      expect(details.preflight?.map((reason) => reason.code)).toContain("contact_has_other_goal");
      expect(taskQueries.getTasksByContact(contact.id)).toHaveLength(tasksBefore);
      expect(getContactById(contact.id)).toMatchObject({
        relationshipGoal: "partnership",
        relationshipGoalStatus: "in_progress",
      });
    });
  });
});

describe("blocking the task of a failed dispatch run (#623 v3)", () => {
  beforeEach(async () => {
    await seed("x");
  });

  afterEach(() => {
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("does not block a task completed after it was read", async () => {
    const contact = createDispatchContact("Completed Meanwhile", "x");
    const result = await dispatchGoalTactic({ contactId: contact.id }, { personality });
    const staleTodo = taskQueries.getTaskById(result.taskId)!;
    expect(staleTodo.status).toBe("todo");
    // The task is completed in the database; any read taken before that still sees it todo.
    db.update(tasks).set({ status: "done" }).where(eq(tasks.id, result.taskId)).run();
    vi.spyOn(taskQueries, "getTaskById").mockImplementation((id) =>
      id === result.taskId ? staleTodo : undefined,
    );

    await handleCompleteWorkflowRun({ runId: result.workflowRunId!, status: "failed", errors: ["refused"] });

    vi.mocked(taskQueries.getTaskById).mockRestore();
    const task = taskQueries.getTaskById(result.taskId)!;
    expect(task.status).toBe("done");
    expect(task.description).toBe(staleTodo.description);
  });
});
