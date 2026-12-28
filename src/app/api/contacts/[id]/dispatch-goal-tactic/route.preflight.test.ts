import { mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/contacts/[id]/dispatch-goal-tactic/route";
import { db } from "@/lib/db/client";
import { workflowRuns } from "@/lib/db/schema";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { upsertPersona } from "@/lib/db/queries/personas";
import { listTasks } from "@/lib/db/queries/tasks";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, dispatchFixtureCapability, seedDispatchFixture } from "@/test/dispatch-goal-fixture";
import { personalityWorkspace } from "@/test/personality-writing-fixture";

const state = vi.hoisted(() => ({
  rtxCalls: [] as Array<{ config?: Record<string, unknown> }>,
  personality: {} as Record<string, unknown>,
}));

vi.mock("@/lib/agents/run-template-via-rtx", () => ({
  runTemplateViaRtx: vi.fn(async (input: { config?: Record<string, unknown> }) => {
    state.rtxCalls.push(input);
    return { success: true, workflowRunId: "run-preflight", threadPath: "Signals/Contact Relationship Nurture" };
  }),
}));

// The route reads the Personality binding the way get_personality_binding does. Point it at this
// test's workspace instead of a RealTimeX host.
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
  const contact = createDispatchContact("Probe Contact");
  upsertPersona({ contactId: contact.id, archetype: "Founder", tone: "Direct", summary: "Founder" });
  return { contact, ...fixture };
}

function dispatch(contactId: string) {
  return POST(
    new NextRequest(`http://127.0.0.1:3000/api/contacts/${contactId}/dispatch-goal-tactic`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
    { params: Promise.resolve({ id: contactId }) },
  );
}

function workflowRunCount() {
  return db.select({ id: workflowRuns.id }).from(workflowRuns).all().length;
}

describe("POST /api/contacts/[id]/dispatch-goal-tactic preflight (#593)", () => {
  beforeEach(() => {
    resetCoreTables();
    resetPersonalityStore();
    resetWritingStore();
    state.rtxCalls.length = 0;
    storageDir = mkdtempSync(join(tmpdir(), "signals-dispatch-preflight-"));
  });

  afterEach(() => {
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("refuses before any run when the default LinkedIn target is an incompatible backfill and no voice profile is approved, and changes nothing", async () => {
    const { contact, backfill, verified, draft } = await seed({ voice: "draft", defaultTarget: "backfill" });
    const runsBefore = workflowRunCount();

    const response = await dispatch(contact.id);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.errorCode).toBe("dispatch_preflight_failed");
    expect(body.preflight.map((reason: { code: string }) => reason.code)).toEqual([
      "default_target_incompatible",
      "no_approved_voice_profile",
    ]);
    expect(body.preflight[0]).toMatchObject({
      platform: "linkedin",
      targetId: backfill.id,
      handle: null,
      compatibleTargets: [{ id: verified.id, handle: "/in/owner" }],
    });
    expect(body.preflight[1]).toMatchObject({
      draftVoiceProfiles: [{ id: draft!.profile.id, version: draft!.profile.version }],
    });
    expect(body.error).toContain(`Default LinkedIn target ${backfill.id} has no handle`);
    expect(body.error).toContain(`${verified.id} (/in/owner) is compatible`);
    expect(body.error).toContain("set_default_platform_target");
    expect(body.error).toContain(`approve ${draft!.profile.id}`);

    expect(state.rtxCalls).toHaveLength(0);
    expect(listTasks({ assignee: "agent" })).toHaveLength(0);
    expect(workflowRunCount()).toBe(runsBefore);
    const after = getContactById(contact.id)!;
    expect(after.relationshipGoal).toBeNull();
    expect(after.relationshipGoalStatus).toBeNull();
  });

  it("names only the target when a voice profile is approved", async () => {
    const { contact, backfill } = await seed({ voice: "approved", defaultTarget: "backfill" });

    const response = await dispatch(contact.id);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.preflight).toHaveLength(1);
    expect(body.preflight[0]).toMatchObject({ code: "default_target_incompatible", targetId: backfill.id });
    expect(state.rtxCalls).toHaveLength(0);
  });

  it("names only the voice profile when the default target is compatible", async () => {
    const { contact } = await seed({ voice: "draft", defaultTarget: "verified" });

    const response = await dispatch(contact.id);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.preflight.map((reason: { code: string }) => reason.code)).toEqual(["no_approved_voice_profile"]);
    expect(listTasks({ assignee: "agent" })).toHaveLength(0);
  });

  it("dispatches when the default target is compatible and a voice profile is approved", async () => {
    const { contact } = await seed({ voice: "approved", defaultTarget: "verified" });

    const response = await dispatch(contact.id);

    expect(response.status).toBe(201);
    expect(state.rtxCalls).toHaveLength(1);
    expect(state.rtxCalls[0]!.config).toMatchObject({ targetPlatform: "linkedin" });
    expect(getContactById(contact.id)!.relationshipGoalStatus).toBe("in_progress");
  });

  // R1 (verify r31): the run's writing contract also refuses when the host doesn't grant the
  // Personality capability, or the Personality is drifted or unavailable. The preflight checks both.
  it.each(["not_granted", "unsupported", "unreachable"] as const)(
    "refuses when the host Personality capability is %s, and changes nothing",
    async (capability) => {
      const { contact } = await seed({ voice: "approved", defaultTarget: "verified" });
      state.personality = {
        ...state.personality,
        probeCapability: async () => ({ ...dispatchFixtureCapability, state: capability, reason: "probe" }),
      };

      const response = await dispatch(contact.id);
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(body.preflight).toEqual([
        expect.objectContaining({ code: "personality_not_ready", hostCapability: capability }),
      ]);
      expect(body.error).toContain(`(host capability is ${capability}, Personality status is bound)`);
      expect(state.rtxCalls).toHaveLength(0);
      expect(listTasks({ assignee: "agent" })).toHaveLength(0);
      expect(getContactById(contact.id)!.relationshipGoalStatus).toBeNull();
    },
  );

  it("refuses when the bound Personality has drifted, and changes nothing", async () => {
    const { contact } = await seed({ voice: "approved", defaultTarget: "verified" });
    const dir = personalityWorkspace(storageDir).dir;
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".md"))) unlinkSync(join(dir, file));

    const response = await dispatch(contact.id);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.preflight).toEqual([
      expect.objectContaining({ code: "personality_not_ready", personalityStatus: "drifted", hostCapability: "available" }),
    ]);
    expect(body.error).toContain("is drifted");
    expect(body.error).toContain("get_personality_binding");
    expect(state.rtxCalls).toHaveLength(0);
    expect(listTasks({ assignee: "agent" })).toHaveLength(0);
  });

  it("says that the Personality was approved for another workspace, and how to recover it (#516)", async () => {
    const { contact } = await seed({ voice: "approved", defaultTarget: "verified" });
    const workspace = personalityWorkspace(storageDir);
    state.personality = {
      ...state.personality,
      resolveWorkspace: async () => ({ ...workspace, id: "other-id", key: "other-key" }),
    };

    const response = await dispatch(contact.id);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error).toContain("approved for another RealTimeX workspace");
    expect(body.error).toContain("(Personality status is unavailable). Create a workspace recovery proposal");
    expect(state.rtxCalls).toHaveLength(0);
  });

  it("names the acting profile, not the Personality, when an unbound one leaves none to choose", async () => {
    const { contact } = await seed({ voice: "approved", defaultTarget: "verified" });
    state.personality = {
      ...state.personality,
      resolveWorkspace: async () => ({ ...personalityWorkspace(storageDir), slug: "other-ws", id: "other-id", key: "other-key" }),
    };
    const body = await (await dispatch(contact.id)).json();
    expect(body.preflight.map((reason: { code: string }) => reason.code)).toEqual(["default_target_incompatible"]);
  });

  // R4 (verify r32): the run's contract refuses an unbound Personality on every platform, and a
  // contact dispatched for a platform without acting targets (gmail) gets no target check.
  it("refuses an unbound Personality for a contact whose platform has no acting targets, and changes nothing", async () => {
    const fixture = await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified" });
    const workspace = personalityWorkspace(storageDir);
    state.personality = {
      ...fixture.personality,
      resolveWorkspace: async () => ({ ...workspace, slug: "other-ws", id: "other-id", key: "other-key" }),
    };
    const contact = createContact({ name: "Gmail Contact" });
    createIdentity({ contactId: contact.id, platform: "gmail", platformUserId: "gmail-r4", platformHandle: "r4" });

    const response = await dispatch(contact.id);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.preflight).toEqual([
      expect.objectContaining({ code: "personality_not_ready", personalityStatus: "unbound", hostCapability: "available" }),
    ]);
    expect(body.error).toContain("the workspace Personality is unbound");
    expect(body.error).toContain("Bind the workspace Personality first; get_personality_binding shows its state.");
    expect(state.rtxCalls).toHaveLength(0);
    expect(listTasks({ assignee: "agent" })).toHaveLength(0);
    expect(getContactById(contact.id)!.relationshipGoalStatus).toBeNull();
  });

  it("checks the X default for a contact with no identities, the platform the run would use", async () => {
    const { verified } = await seed({ voice: "approved", defaultTarget: "verified" });
    const contact = createContact({ name: "No Identities" });

    const response = await dispatch(contact.id);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.preflight).toEqual([
      expect.objectContaining({ code: "no_default_target", platform: "x", compatibleTargets: [] }),
    ]);
    expect(body.error).toContain("No X target");
    expect(body.error).not.toContain(verified.id);
    expect(state.rtxCalls).toHaveLength(0);
  });
});
