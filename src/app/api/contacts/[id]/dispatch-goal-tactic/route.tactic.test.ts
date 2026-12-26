import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/contacts/[id]/dispatch-goal-tactic/route";
import { createIdentity } from "@/lib/db/queries/identities";
import { upsertPersona } from "@/lib/db/queries/personas";
import { listTasks } from "@/lib/db/queries/tasks";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, seedDispatchFixture, seedIncompatibleXDefaultTarget } from "@/test/dispatch-goal-fixture";
import { createContact } from "@/lib/db/queries/contacts";

const state = vi.hoisted(() => ({
  rtxCalls: [] as Array<{ systemPrompt?: string; config?: Record<string, unknown> }>,
  personality: {} as Record<string, unknown>,
}));

vi.mock("@/lib/agents/run-template-via-rtx", () => ({
  runTemplateViaRtx: vi.fn(async (input: { systemPrompt?: string; config?: Record<string, unknown> }) => {
    state.rtxCalls.push(input);
    return { success: true, workflowRunId: "run-tactic", threadPath: "Signals/Contact Relationship Nurture" };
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

describe("dispatch-goal-tactic tactic text for a LinkedIn contact (#593)", () => {
  let storageDir = "";

  beforeEach(async () => {
    resetCoreTables();
    resetPersonalityStore();
    resetWritingStore();
    state.rtxCalls.length = 0;
    storageDir = mkdtempSync(join(tmpdir(), "signals-dispatch-tactic-"));
    const fixture = await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified" });
    state.personality = fixture.personality;
  });

  afterEach(() => {
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("gives the run the waiting time chosen for it, else the template's, and refuses no value (#550)", async () => {
    const contact = createDispatchContact("Yuri Probe");
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ waitDaysAfterTouch: 12 }, 12], [{ waitDaysAfterTouch: 0 }, 0], [{ waitDaysAfterTouch: 99 }, 30],
      [{}, 5], [{ waitDaysAfterTouch: "soon" }, 5], [{ waitDaysAfterTouch: null }, 5],
    ];
    for (const [body] of cases) {
      const response = await POST(
        new NextRequest(`http://127.0.0.1:3000/api/contacts/${contact.id}/dispatch-goal-tactic`, {
          method: "POST", body: JSON.stringify({ goal: "warm_conversation", ...body }),
        }),
        { params: Promise.resolve({ id: contact.id }) },
      );
      expect(response.status).toBe(201);
    }
    expect(state.rtxCalls.map((call) => call.config?.waitDaysAfterTouch)).toEqual(cases.map(([, days]) => days));
  });

  it("writes the LinkedIn tactic the run is for, with no placeholder and no unsupported trigger", async () => {
    const contact = createDispatchContact("Yuri Probe");
    upsertPersona({
      contactId: contact.id,
      archetype: "Unknown from available evidence",
      tone: "Unknown from available evidence",
      summary: "Imported founder",
      interests: [],
      conversionTriggers: [],
      engagementFormats: [],
      confidence: 0.35,
    });

    const response = await POST(
      new NextRequest(`http://127.0.0.1:3000/api/contacts/${contact.id}/dispatch-goal-tactic`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(state.rtxCalls[0]!.config).toMatchObject({ targetPlatform: "linkedin" });
    const task = listTasks({ assignee: "agent" })[0]!;
    for (const text of [body.tactic.agentPrompt, state.rtxCalls[0]!.systemPrompt!, task.description!]) {
      expect(text).toContain("The connection request is a later step for the operator");
      expect(text).toContain('"handle": "@yuri-probe"');
      expect(text).not.toContain("high-signal technical observation");
      expect(text).not.toContain("Unknown from available evidence");
      expect(text).not.toContain("shared technical interests");
    }
  });


  it.each([
    { order: "linkedin-first", primary: "x" },
    { order: "x-first", primary: "linkedin" },
  ] as const)("dispatches connect through the same eligible LinkedIn identity with $order and $primary primary", async ({ order, primary }) => {
    const contact = createContact({ name: "Route Two Identities" });
    const rows = [
      {
        platform: "linkedin" as const,
        platformUserId: `route-li-${order}`,
        platformHandle: "route-li",
        platformUrl: "https://www.linkedin.com/in/route-li",
        isPrimary: primary === "linkedin" ? 1 : 0,
      },
      {
        platform: "x" as const,
        platformUserId: `route-x-${order}`,
        platformHandle: "route-x",
        isPrimary: primary === "x" ? 1 : 0,
      },
    ];
    for (const row of order === "linkedin-first" ? rows : [...rows].reverse()) {
      createIdentity({ contactId: contact.id, ...row });
    }

    const response = await POST(
      new NextRequest(`http://127.0.0.1:3000/api/contacts/${contact.id}/dispatch-goal-tactic`, {
        method: "POST",
        body: JSON.stringify({ goal: "connect" }),
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.tactic.agentPrompt).toContain("@route-li");
    expect(state.rtxCalls[0]!.config).toMatchObject({ targetPlatform: "linkedin", relationshipGoal: "connect" });
  });

  it("dispatches connect through LinkedIn when the primary X row carries an older createdAt", async () => {
    // Out-of-order timestamp control (#733): LinkedIn is imported first; the primary X row is
    // inserted second with an older createdAt. The first-imported fallback is reader order, not
    // timestamp order, so this connect must still succeed through LinkedIn.
    const contact = createDispatchContact("Out Of Order Connect");
    createIdentity({
      contactId: contact.id,
      platform: "x",
      platformUserId: "out-of-order-x",
      platformHandle: "out-of-order-x",
      isPrimary: 1,
      createdAt: 1600000000,
    });

    const response = await POST(
      new NextRequest(`http://127.0.0.1:3000/api/contacts/${contact.id}/dispatch-goal-tactic`, {
        method: "POST",
        body: JSON.stringify({ goal: "connect" }),
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(state.rtxCalls[0]!.config).toMatchObject({ targetPlatform: "linkedin", relationshipGoal: "connect" });
    expect(body.tactic.agentPrompt).toContain("@out-of-order-connect");
  });

  it("keeps a formerly valid first-identity dispatch when the preferred identity's target is incompatible", async () => {
    const contact = createDispatchContact("Target Fallback");
    createIdentity({
      contactId: contact.id,
      platform: "x",
      platformUserId: "target-fallback-x",
      platformHandle: "target-fallback-x",
      isPrimary: 1,
      lastSyncedAt: 1_800_000_000,
      // Out-of-order timestamp control (#733): an older createdAt on the second row must not
      // reorder the first-imported fallback away from the first inserted identity.
      createdAt: 1600000000,
    });

    seedIncompatibleXDefaultTarget();

    const response = await POST(
      new NextRequest(`http://127.0.0.1:3000/api/contacts/${contact.id}/dispatch-goal-tactic`, {
        method: "POST",
        body: JSON.stringify({ goal: "follow_back" }),
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(state.rtxCalls[0]!.config).toMatchObject({ targetPlatform: "linkedin", relationshipGoal: "follow_back" });
    expect(body.tactic.agentPrompt).toContain("@target-fallback");
  });

});
