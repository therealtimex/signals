import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as dispatchRoute } from "@/app/api/contacts/[id]/dispatch-goal-tactic/route";
import { POST as setDefaultRoute } from "@/app/api/platform-targets/[id]/default/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AgentToolError } from "@/lib/agent-tools/types";
import { listAgentToolsManifest } from "@/lib/agent-tools/registry";
import { getContactById } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { forgetPlatformTarget, resolveDefaultTarget } from "@/lib/db/queries/platform-targets";
import { listTasks } from "@/lib/db/queries/tasks";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, seedDispatchFixture, seedIncompatibleXDefaultTarget } from "@/test/dispatch-goal-fixture";

const state = vi.hoisted(() => ({
  rtxCalls: [] as Array<{ config?: Record<string, unknown> }>,
  personality: {} as Record<string, unknown>,
}));

vi.mock("@/lib/agents/run-template-via-rtx", () => ({
  runTemplateViaRtx: vi.fn(async (input: { config?: Record<string, unknown> }) => {
    state.rtxCalls.push(input);
    return { success: true, workflowRunId: "run-tool", threadPath: "Signals/Contact Relationship Nurture" };
  }),
}));

vi.mock("@/lib/personality/status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/personality/status")>();
  return {
    ...actual,
    getPersonalityBindingView: (dependencies: PersonalityStatusDependencies = {}) =>
      actual.getPersonalityBindingView({ ...dependencies, ...state.personality }),
  };
});

let storageDir = "";

async function seed(options: { voice: "approved" | "draft"; defaultTarget: "backfill" | "verified" }) {
  const fixture = await seedDispatchFixture(storageDir, options);
  state.personality = fixture.personality;
  return { contact: createDispatchContact("Tool Contact"), ...fixture };
}

async function invokeError(tool: string, input: unknown): Promise<AgentToolError> {
  try {
    await invokeAgentTool(tool, input);
  } catch (error) {
    if (error instanceof AgentToolError) return error;
    throw error;
  }
  throw new Error(`${tool} did not throw`);
}

function routeDispatch(contactId: string) {
  return dispatchRoute(
    new NextRequest(`http://127.0.0.1:3000/api/contacts/${contactId}/dispatch-goal-tactic`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
    { params: Promise.resolve({ id: contactId }) },
  );
}

describe("dispatch_goal_tactic and set_default_platform_target (#593)", () => {
  beforeEach(() => {
    resetCoreTables();
    resetPersonalityStore();
    resetWritingStore();
    state.rtxCalls.length = 0;
    storageDir = mkdtempSync(join(tmpdir(), "signals-goal-tactic-tools-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("are listed in the manifest with their inputs", () => {
    const tools = new Map(listAgentToolsManifest().tools.map((tool) => [tool.name, tool]));
    expect(tools.get("dispatch_goal_tactic")).toMatchObject({
      category: "workflows",
      parameters: { required: ["contactId"] },
    });
    expect(tools.get("set_default_platform_target")).toMatchObject({
      category: "platforms",
      parameters: { required: ["targetId"] },
    });
  });

  it("dispatch_goal_tactic refuses with the route's preflight and changes nothing", async () => {
    const { contact, backfill, verified, draft } = await seed({ voice: "draft", defaultTarget: "backfill" });

    const error = await invokeError("dispatch_goal_tactic", { contactId: contact.id });
    const routeBody = await (await routeDispatch(contact.id)).json();

    expect(error.code).toBe("CONFLICT");
    expect(error.details).toMatchObject({ reason: "dispatch_preflight_failed" });
    expect((error.details as { preflight: unknown }).preflight).toEqual(routeBody.preflight);
    expect(error.message).toBe(routeBody.error);
    expect(error.message).toContain(backfill.id);
    expect(error.message).toContain(verified.id);
    expect(error.message).toContain(draft!.profile.id);
    expect(state.rtxCalls).toHaveLength(0);
    expect(listTasks({ assignee: "agent" })).toHaveLength(0);
    expect(getContactById(contact.id)!.relationshipGoalStatus).toBeNull();
  });

  it("set_default_platform_target makes the named compatible target the default, and the dispatch then goes", async () => {
    const { contact, backfill, verified } = await seed({ voice: "approved", defaultTarget: "backfill" });
    const refusal = await invokeError("dispatch_goal_tactic", { contactId: contact.id });
    const named = (refusal.details as { preflight: Array<{ compatibleTargets: Array<{ id: string }> }> })
      .preflight[0]!.compatibleTargets[0]!.id;
    expect(named).toBe(verified.id);

    const result = await invokeAgentTool("set_default_platform_target", { targetId: named }) as {
      target: { id: string; isDefault: boolean };
    };
    expect(result.target).toMatchObject({ id: verified.id, isDefault: true });
    expect(resolveDefaultTarget("linkedin")?.id).toBe(verified.id);
    expect(resolveDefaultTarget("linkedin")?.id).not.toBe(backfill.id);

    const dispatched = await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "warm_conversation" }) as {
      success: boolean;
      taskId: string;
      workflowRunId: string | null;
      rtxDispatched: boolean;
      tactic: { goal: string };
    };
    expect(dispatched).toMatchObject({
      success: true,
      workflowRunId: "run-tool",
      rtxDispatched: true,
      tactic: { goal: "warm_conversation" },
    });
    expect(state.rtxCalls).toHaveLength(1);
    expect(state.rtxCalls[0]!.config).toMatchObject({ targetPlatform: "linkedin", taskId: dispatched.taskId });
    expect(getContactById(contact.id)).toMatchObject({
      relationshipGoal: "warm_conversation",
      relationshipGoalStatus: "in_progress",
    });
  });

  it("dispatch_goal_tactic hands on the caller's thread, and a wrong form of it stops nothing (#553)", async () => {
    const { contact } = await seed({ voice: "approved", defaultTarget: "verified" });
    for (const [replyThread, handedOn] of [
      [{ threadSlug: "mine" }, { threadSlug: "mine" }],
      ["mine", { threadSlug: "" }],
      [undefined, undefined],
    ] as const) {
      state.rtxCalls.length = 0;
      const answer = await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "warm_conversation", replyThread });
      expect(answer).toMatchObject({ success: true, rtxDispatched: true });
      expect((state.rtxCalls[0] as { replyThread?: unknown }).replyThread).toEqual(handedOn);
    }
  });

  it("keeps a formerly valid first-identity dispatch when the preferred identity's target is incompatible", async () => {
    const { contact } = await seed({ voice: "approved", defaultTarget: "verified" });
    createIdentity({
      contactId: contact.id,
      platform: "x",
      platformUserId: "tool-target-fallback-x",
      platformHandle: "tool-target-fallback-x",
      isPrimary: 1,
      lastSyncedAt: 1_800_000_000,
    });
    seedIncompatibleXDefaultTarget();

    const result = await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "follow_back" }) as {
      success: boolean;
      tactic: { agentPrompt: string };
    };
    expect(result.success).toBe(true);
    expect(result.tactic.agentPrompt).toContain("@tool-contact");
    expect(state.rtxCalls[0]!.config).toMatchObject({ targetPlatform: "linkedin", relationshipGoal: "follow_back" });

    const routeContact = createDispatchContact("Route Target Fallback");
    createIdentity({
      contactId: routeContact.id,
      platform: "x",
      platformUserId: "route-target-fallback-x",
      platformHandle: "route-target-fallback-x",
      isPrimary: 1,
      lastSyncedAt: 1_800_000_000,
    });
    const response = await routeDispatch(routeContact.id);
    expect(response.status).toBe(201);
    expect(state.rtxCalls[1]!.config).toMatchObject({ targetPlatform: "linkedin", relationshipGoal: "follow_back" });
  });

  it("set_default_platform_target answers NOT_FOUND for an unknown or forgotten target, as the route answers 404", async () => {
    const { backfill } = await seed({ voice: "approved", defaultTarget: "verified" });
    forgetPlatformTarget(backfill.id);

    for (const targetId of ["tgt_missing", backfill.id]) {
      const error = await invokeError("set_default_platform_target", { targetId });
      expect(error.code).toBe("NOT_FOUND");
      const response = await setDefaultRoute(new Request("http://127.0.0.1:3000/x", { method: "POST" }), {
        params: Promise.resolve({ id: targetId }),
      });
      expect(response.status).toBe(404);
    }
  });

  it("dispatch_goal_tactic answers NOT_FOUND for an unknown contact and VALIDATION_ERROR for an unknown goal", async () => {
    await seed({ voice: "approved", defaultTarget: "verified" });
    expect((await invokeError("dispatch_goal_tactic", { contactId: "missing" })).code).toBe("NOT_FOUND");
    expect((await invokeError("dispatch_goal_tactic", { contactId: "missing", goal: "introduce" })).code)
      .toBe("VALIDATION_ERROR");
  });

  // Neither route is behind the Dev instance guard: setting a default is local state, and a
  // dispatch starts a draft-and-propose nurture run (AGENTS.md §10). The tools match the routes.
  it("on a Dev instance both tools behave as their routes do", async () => {
    vi.stubEnv("SIGNALS_INSTANCE", "dev");
    const { contact, backfill, verified } = await seed({ voice: "approved", defaultTarget: "backfill" });

    const routeSet = await setDefaultRoute(new Request("http://127.0.0.1:3000/x", { method: "POST" }), {
      params: Promise.resolve({ id: backfill.id }),
    });
    expect(routeSet.status).toBe(200);
    const toolSet = await invokeAgentTool("set_default_platform_target", { targetId: verified.id }) as {
      target: { id: string; isDefault: boolean };
    };
    expect(toolSet.target).toMatchObject({ id: verified.id, isDefault: true });

    const routeResponse = await routeDispatch(contact.id);
    expect(routeResponse.status).toBe(201);
    const toolResult = await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id }) as { success: boolean };
    expect(toolResult.success).toBe(true);
    expect(state.rtxCalls).toHaveLength(2);
  });
});
