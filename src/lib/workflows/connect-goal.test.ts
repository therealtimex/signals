import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { eq } from "drizzle-orm";
import { AgentToolError } from "@/lib/agent-tools/types";
import { db, sqlite } from "@/lib/db/client";
import { graphEdges } from "@/lib/db/schema";
import { createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { listTasks } from "@/lib/db/queries/tasks";
import { projectOwnerConnectedTo } from "@/lib/graph/relationship-edges";
import { generateGoalTactic } from "@/lib/personas/goal-tactics";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import {
  buildContactNurtureBriefSection,
  buildContactNurtureTemplateConfig,
} from "@/lib/workflows/contact-relationship-nurture";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, seedDispatchFixture } from "@/test/dispatch-goal-fixture";

const state = vi.hoisted(() => ({
  rtxCalls: [] as Array<{ config?: Record<string, unknown>; systemPrompt?: string }>,
  personality: {} as Record<string, unknown>,
}));

vi.mock("@/lib/agents/run-template-via-rtx", () => ({
  runTemplateViaRtx: vi.fn(async (input: { config?: Record<string, unknown>; systemPrompt?: string }) => {
    state.rtxCalls.push(input);
    return { success: true, workflowRunId: "run-connect", threadPath: "Signals/Contact Relationship Nurture" };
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

async function toolError(tool: string, input: unknown): Promise<AgentToolError> {
  try {
    await invokeAgentTool(tool, input);
  } catch (error) {
    if (error instanceof AgentToolError) return error;
    throw error;
  }
  throw new Error(`${tool} did not throw`);
}

describe("the LinkedIn connect relationship goal (#593 part 2)", () => {
  let storageDir = "";

  beforeEach(() => {
    resetCoreTables();
    resetPersonalityStore();
    resetWritingStore();
    state.rtxCalls.length = 0;
    storageDir = mkdtempSync(join(tmpdir(), "signals-connect-goal-"));
  });

  afterEach(() => {
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("is a relationship goal next to follow_back that update_contact accepts", async () => {
    expect(RELATIONSHIP_GOAL_ENUM.slice(0, 2)).toEqual(["follow_back", "connect"]);
    const contact = createContact({ name: "Goal Contact" });

    await invokeAgentTool("update_contact", { contactId: contact.id, relationshipGoal: "connect" });

    expect(getContactById(contact.id)).toMatchObject({
      relationshipGoal: "connect",
      relationshipGoalStatus: "not_started",
    });
  });

  describe("achieved when the connection is logged", () => {
    it("log_interaction connection_accepted marks a connect goal achieved", async () => {
      const contact = createContact({ name: "Logged Contact", relationshipGoal: "connect" });
      updateContact(contact.id, { relationshipGoalStatus: "in_progress" });

      const logged = await invokeAgentTool("log_interaction", {
        contactId: contact.id,
        interactionType: "connection_accepted",
        summary: "Accepted the connection request",
      }) as { interactionType: string };

      expect(logged.interactionType).toBe("connection_accepted");
      const after = getContactById(contact.id)!;
      expect(after.relationshipGoalStatus).toBe("achieved");
      expect(after.relationshipGoalUpdatedAt).not.toBeNull();
    });

    it("does it in the log's transaction: a log that fails leaves the goal as it was", async () => {
      const contact = createContact({ name: "Atomic Contact", relationshipGoal: "connect" });
      updateContact(contact.id, { relationshipGoalStatus: "in_progress" });

      const error = await toolError("log_interaction", {
        contactId: contact.id,
        interactionType: "connection_accepted",
        attachmentIds: ["missing-attachment"],
      });

      expect(error).toBeInstanceOf(AgentToolError);
      expect(getContactById(contact.id)!.relationshipGoalStatus).toBe("in_progress");
    });

    it("leaves any other goal alone", async () => {
      const contact = createContact({ name: "Other Goal", relationshipGoal: "follow_back" });

      await invokeAgentTool("log_interaction", { contactId: contact.id, interactionType: "connection_accepted" });

      expect(getContactById(contact.id)).toMatchObject({
        relationshipGoal: "follow_back",
        relationshipGoalStatus: "not_started",
      });
    });
  });

  it("writes the connected_to edge and the achieved goal in one transaction", () => {
    const owner = createContact({ name: "Owner", isSelf: true });
    const contact = createContact({ name: "Atomic Edge", relationshipGoal: "connect" });
    sqlite.exec(`CREATE TEMP TRIGGER fail_goal BEFORE UPDATE OF relationship_goal_status ON contacts
      BEGIN SELECT RAISE(ABORT, 'goal write failed'); END;`);
    try {
      expect(() => projectOwnerConnectedTo(contact.id, "sync:linkedin")).toThrow("goal write failed");
    } finally {
      sqlite.exec("DROP TRIGGER IF EXISTS fail_goal");
    }

    const edges = db.select().from(graphEdges).where(eq(graphEdges.edgeType, "connected_to")).all();
    expect(edges.filter((edge) => [edge.srcId, edge.dstId].includes(owner.id))).toEqual([]);
    expect(getContactById(contact.id)!.relationshipGoalStatus).toBe("not_started");
  });

  it("is achieved when an existing signal records the 1st-degree connection (LinkedIn import or sync)", () => {
    createContact({ name: "Owner", isSelf: true });
    const contact = createContact({ name: "Imported Contact", relationshipGoal: "connect" });

    projectOwnerConnectedTo(contact.id, "import:linkedin_csv");

    expect(getContactById(contact.id)!.relationshipGoalStatus).toBe("achieved");
  });

  describe("dispatch", () => {
    async function ready() {
      const fixture = await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified" });
      state.personality = fixture.personality;
      return fixture;
    }

    it("dispatches a LinkedIn contact with a connection-request tactic", async () => {
      await ready();
      const contact = createDispatchContact("Connect Contact");
      // Out-of-order timestamp control (#733): the second row is primary and carries an older
      // createdAt than the first LinkedIn row. Base dispatch used the first imported identity, so
      // this connect must still dispatch through LinkedIn rather than refuse.
      createIdentity({ contactId: contact.id, platform: "x", platformUserId: "other", platformHandle: "other", isPrimary: 1, createdAt: 1600000000 });

      const result = await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" }) as {
        tactic: { goal: string; headline: string; agentPrompt: string };
      };

      expect(result.tactic.goal).toBe("connect");
      expect(result.tactic.agentPrompt).toContain("connection request");
      expect(result.tactic.agentPrompt).toContain("already a 1st-degree connection, follow the existing-connection rule in nurture step N3 and stop");
      expect(result.tactic.agentPrompt).toContain("accept the request, follow the acceptance rule in nurture step N3");
      expect(state.rtxCalls[0]!.config).toMatchObject({ targetPlatform: "linkedin", relationshipGoal: "connect" });
      expect(getContactById(contact.id)).toMatchObject({
        relationshipGoal: "connect",
        relationshipGoalStatus: "in_progress",
      });
    });

    it("refuses connect for a contact dispatched for X, pointing to follow_back, and changes nothing", async () => {
      await ready();
      const contact = createContact({ name: "X Contact" });

      const error = await toolError("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });

      expect(error.code).toBe("VALIDATION_ERROR");
      expect(error.message).toContain("follow_back");
      // No identity: the platform comes from the profile URL, and adding a LinkedIn identity fixes it.
      expect(error.message).toContain("dispatched for X (it has no identity, and its profile URL isn't LinkedIn)");
      expect(error.message).toContain("or add the contact's LinkedIn identity first");
      expect(state.rtxCalls).toHaveLength(0);
      expect(listTasks({ assignee: "agent" })).toHaveLength(0);
      expect(getContactById(contact.id)!.relationshipGoal).toBeNull();
    });

    it("refuses connect for a contact whose only identity is on X", async () => {
      await ready();
      const contact = createDispatchContact("Only X", "x");

      const error = await toolError("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });

      expect(error.code).toBe("VALIDATION_ERROR");
      expect(error.message).toContain("dispatched for X (it has no LinkedIn identity)");
      expect(error.details).toMatchObject({ reason: "goal_platform_unsupported", platform: "x", use: "follow_back" });
      expect(state.rtxCalls).toHaveLength(0);
    });

    it.each([
      { order: "linkedin-first", primary: "x" },
      { order: "x-first", primary: "linkedin" },
      { order: "x-first", primary: "x" },
    ] as const)("uses the eligible LinkedIn identity for connect with $order and $primary primary", async ({ order, primary }) => {
      await ready();
      const contact = createContact({ name: "Two Identities" });
      const rows = [
        {
          platform: "linkedin" as const,
          platformUserId: `li-two-${order}`,
          platformHandle: "li-two",
          platformUrl: "https://www.linkedin.com/in/two",
          isPrimary: primary === "linkedin" ? 1 : 0,
        },
        {
          platform: "x" as const,
          platformUserId: `x-two-${order}`,
          platformHandle: "two",
          isPrimary: primary === "x" ? 1 : 0,
        },
      ];
      for (const row of order === "linkedin-first" ? rows : [...rows].reverse()) {
        createIdentity({ contactId: contact.id, ...row });
      }

      const result = await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" }) as {
        tactic: { goal: string; agentPrompt: string };
      };

      expect(result.tactic.goal).toBe("connect");
      expect(result.tactic.agentPrompt).toContain("@li-two");
      expect(state.rtxCalls[0]!.config).toMatchObject({ targetPlatform: "linkedin", relationshipGoal: "connect" });
      expect(listTasks({ assignee: "agent" })).toHaveLength(1);
    });

    it("refuses connect for a contact already connected, and says to mark the goal achieved", async () => {
      createContact({ name: "Owner", isSelf: true });
      await ready();
      const contact = createDispatchContact("Connected Contact");
      projectOwnerConnectedTo(contact.id, "sync:linkedin");
      // Set after the connection was seen, so the projection didn't already mark it achieved.
      updateContact(contact.id, { relationshipGoal: "connect", relationshipGoalStatus: "in_progress" });

      const error = await toolError("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });

      expect(error.code).toBe("CONFLICT");
      expect((error.details as { preflight: Array<{ code: string }> }).preflight.map((reason) => reason.code))
        .toEqual(["already_connected"]);
      expect(error.message).toContain('update_contact { relationshipGoalStatus: "achieved" }');
      expect(state.rtxCalls).toHaveLength(0);
    });
    // #610 review: the achieved fix writes the contact's own goal status, so it is offered only when
    // that goal is connect; on another goal it would mark that goal achieved.
    describe("already connected, on a contact whose goal is not connect", () => {
      it("with another goal under way: only the set-or-clear fix, never the achieved one", async () => {
        createContact({ name: "Owner", isSelf: true });
        await ready();
        const contact = createDispatchContact("Busy Connected");
        updateContact(contact.id, { relationshipGoal: "follow_back", relationshipGoalStatus: "in_progress" });
        projectOwnerConnectedTo(contact.id, "sync:linkedin");

        const error = await toolError("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });

        const preflight = (error.details as { preflight: Array<{ code: string; message: string }> }).preflight;
        expect(preflight.map((reason) => reason.code)).toEqual(["contact_has_other_goal", "already_connected"]);
        expect(error.message).not.toContain("relationshipGoalStatus: \"achieved\"");
        expect(error.message).toContain('update_contact { relationshipGoal: "connect", relationshipGoalStatus: "not_started" }');
        expect(error.message).toContain("or clear it with update_contact { relationshipGoal: null }");
        expect(preflight[1]!.message).toBe("Busy Connected is already a 1st-degree LinkedIn connection (seen by LinkedIn sync), so the connect goal is met: dispatch another goal.");
      });

      it("with no goal: no achieved fix either", async () => {
        createContact({ name: "Owner", isSelf: true });
        await ready();
        const contact = createDispatchContact("Idle Connected");
        projectOwnerConnectedTo(contact.id, "sync:linkedin");

        const error = await toolError("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });

        expect((error.details as { preflight: Array<{ code: string }> }).preflight.map((reason) => reason.code)).toEqual(["already_connected"]);
        expect(error.message).not.toContain("relationshipGoalStatus: \"achieved\"");
        expect(error.message).toContain("so the connect goal is met: dispatch another goal.");
      });
    });

    // #610 review (-o6Hp): a dispatch never replaces a goal the user chose; the goal write skipped
    // connect for a contact with another goal under way, so connection_accepted couldn't mark it.
    describe("connect on a contact with another goal", () => {
      // core-verify r38 R2: paused is refused too, and the message says which goals it never replaces.
      it.each(["in_progress", "paused", "achieved"] as const)(
        "refuses when the other goal is %s, naming it and the fix, and changes nothing",
        async (status) => {
          await ready();
          const contact = createDispatchContact("Busy Contact");
          updateContact(contact.id, { relationshipGoal: "follow_back", relationshipGoalStatus: status });

          const error = await toolError("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });

          expect(error.code).toBe("CONFLICT");
          const preflight = (error.details as { preflight: Array<Record<string, unknown>> }).preflight;
          expect(preflight.map((reason) => reason.code)).toEqual(["contact_has_other_goal"]);
          expect(preflight[0]).toMatchObject({ contactId: contact.id, relationshipGoal: "follow_back", relationshipGoalStatus: status });
          expect(error.message).toContain(`relationship goal is Follow Back (${status})`);
          expect(error.message).toContain("never replaces a goal already started (in progress, paused or achieved)");
          expect(error.message).toContain('update_contact { relationshipGoal: "connect", relationshipGoalStatus: "not_started" }');
          expect(state.rtxCalls).toHaveLength(0);
          expect(listTasks({ assignee: "agent" })).toHaveLength(0);
          expect(getContactById(contact.id)).toMatchObject({ relationshipGoal: "follow_back", relationshipGoalStatus: status });
        },
      );

      // core-verify r38 R3 / lead call 1: the refusal offers clearing the goal too, and that works.
      it("offers clearing the goal, after which the connect dispatch records connect", async () => {
        await ready();
        const contact = createDispatchContact("Cleared Contact");
        updateContact(contact.id, { relationshipGoal: "follow_back", relationshipGoalStatus: "in_progress" });

        const error = await toolError("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });
        expect(error.message).toContain("or clear it with update_contact { relationshipGoal: null }");

        await invokeAgentTool("update_contact", { contactId: contact.id, relationshipGoal: null });
        await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });

        expect(state.rtxCalls).toHaveLength(1);
        expect(getContactById(contact.id)).toMatchObject({ relationshipGoal: "connect", relationshipGoalStatus: "in_progress" });
      });

      it("still dispatches, and records connect, when the other goal is not started", async () => {
        await ready();
        const contact = createDispatchContact("Idle Contact");
        updateContact(contact.id, { relationshipGoal: "follow_back", relationshipGoalStatus: "not_started" });

        await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });

        expect(getContactById(contact.id)).toMatchObject({ relationshipGoal: "connect", relationshipGoalStatus: "in_progress" });
      });
    });

    // #610 review (-o6Hj): a connect goal achieved by a logged connection_accepted, with no
    // connection signal, is met too.
    describe("connect already achieved", () => {
      it("refuses with already_connected and changes nothing", async () => {
        await ready();
        const contact = createDispatchContact("Achieved Contact");
        updateContact(contact.id, { relationshipGoal: "connect", relationshipGoalStatus: "achieved" });

        const error = await toolError("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });

        expect(error.code).toBe("CONFLICT");
        const preflight = (error.details as { preflight: Array<Record<string, unknown>> }).preflight;
        expect(preflight.map((reason) => reason.code)).toEqual(["already_connected"]);
        expect(preflight[0]).toMatchObject({ contactId: contact.id, source: null });
        expect(error.message).toContain("connect goal is already achieved");
        expect(state.rtxCalls).toHaveLength(0);
        expect(listTasks({ assignee: "agent" })).toHaveLength(0);
        expect(getContactById(contact.id)!.relationshipGoalStatus).toBe("achieved");
      });

      it("re-dispatches a connect goal still in progress", async () => {
        await ready();
        const contact = createDispatchContact("Pending Contact");
        updateContact(contact.id, { relationshipGoal: "connect", relationshipGoalStatus: "in_progress" });

        await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "connect" });

        expect(state.rtxCalls).toHaveLength(1);
      });
    });
  });

  describe("tactic", () => {
    const contact = { id: "c1", name: "Lee Probe", firstName: "Lee", company: "Probe Labs", platform: "linkedin", platformHandle: "lee-probe" };

    it("writes a note only when the persona gives a reason", () => {
      const withReason = generateGoalTactic(contact, { conversionTriggers: ["Early access to tooling"], interests: ["Developer tools"] }, "connect")!;
      const without = generateGoalTactic(contact, { tone: "Unknown from available evidence" }, "connect")!;

      expect(withReason.recommendedActions.join("\n")).toContain("Developer tools");
      expect(withReason.suggestedDraft.length).toBeGreaterThan(0);
      expect(withReason.suggestedDraft.length).toBeLessThanOrEqual(200);
      expect(without.recommendedActions.join("\n")).toContain("without a note");
      expect(without.suggestedDraft).toBe("");
    });

    // #733 review: the finished note was cut at 200 characters, losing the end of its sentence.
    it.each([
      { name: "a long name", firstName: "Lee ".repeat(20).trim(), greeting: "Hi Lee Lee" },
      { name: "a name that leaves no room", firstName: "Lee ".repeat(60).trim(), greeting: "Hi, I" },
    ])("shortens the evidence, not the sentence, with $name", ({ firstName, greeting }) => {
      const long = "Agents that write back to the CRM cut follow-up time ".repeat(6);
      const fromPost = generateGoalTactic({ ...contact, firstName, seenPosts: [{ excerpt: long, scope: "shared" }] }, null, "connect")!.suggestedDraft;
      const fromTopic = generateGoalTactic({ ...contact, firstName }, { interests: [long] }, "connect")!.suggestedDraft;

      for (const note of [fromPost, fromTopic]) {
        expect(note.length).toBeLessThanOrEqual(200);
        expect(note.startsWith(greeting)).toBe(true);
      }
      expect(fromPost).toMatch(/“Agents .*…” and would like to connect\.$/);
      expect(fromTopic).toMatch(/connect about Agents .*…\.$/);
    });

    it("never cuts an emoji in half", () => {
      const note = generateGoalTactic({ ...contact, seenPosts: [{ excerpt: "\u{1f680}".repeat(120), scope: "shared" }] }, null, "connect")!.suggestedDraft;

      expect(note.isWellFormed()).toBe(true);
      expect(note).toMatch(/…” and would like to connect\.$/);
    });

    it("is LinkedIn-only", () => {
      expect(generateGoalTactic({ ...contact, platform: "x" }, null, "connect")).toBeNull();
    });
  });

  it("the nurture contract proposes a LinkedIn connection note and skips connect elsewhere", () => {
    const brief = (platform: "linkedin" | "x") => buildContactNurtureBriefSection({
      workflowRunId: "run-connect",
      config: buildContactNurtureTemplateConfig({ targetId: `tgt_${platform}`, relationshipGoalFilter: "connect" }),
      signalsBaseUrl: "http://127.0.0.1:3000",
      platformTarget: { id: `tgt_${platform}`, platform, name: "Owner", handle: "owner" },
    });

    expect(brief("linkedin")).toContain("- connect (Connect), writingGoal=follows:\n      public_comment: surface=linkedin/comment");
    expect(brief("linkedin")).toContain("      private_message: surface=linkedin/direct_message");
    expect(brief("linkedin")).toContain("connection-request note");
    expect(brief("x")).toContain("- connect (Connect): LinkedIn-only");
  });

  // #610 review: the write-back logged every LinkedIn and Facebook touchpoint as comment, the
  // connection note (a direct_message surface) included.
  describe("write-back interaction type follows the touchpoint's surface", () => {
    const writeBack = (platform: string, relationshipGoalFilter: string) => {
      const brief = buildContactNurtureBriefSection({
        workflowRunId: "run-write-back",
        config: buildContactNurtureTemplateConfig({ targetId: `tgt_${platform}`, relationshipGoalFilter: relationshipGoalFilter as never }),
        signalsBaseUrl: "http://127.0.0.1:3000",
        platformTarget: { id: `tgt_${platform}`, platform, name: "Owner", handle: "owner" },
      });
      return brief.slice(brief.indexOf("b. Log the proposed touchpoint"), brief.indexOf("c. If target taskId"));
    };

    // The recorded step picks the surface (#550), so a goal can end in either.
    it.each([
      { platform: "linkedin", goal: "connect", publicType: "comment" },
      { platform: "linkedin", goal: "follow_back", publicType: "comment" },
      { platform: "facebook", goal: "partnership", publicType: "comment" },
      { platform: "x", goal: "warm_conversation", publicType: "reply" },
      { platform: "x", goal: "mutual_engagement", publicType: "reply" },
      { platform: "x", goal: "all", publicType: "reply" },
    ] as const)("$platform $goal logs a direct message as dm and the public one as $publicType", ({ platform, goal, publicType }) => {
      const text = writeBack(platform, goal);
      expect(text).toMatch(/For a direct-message touchpoint:\n.*"interactionType": "dm"/);
      expect(text).toMatch(new RegExp(`For a ${publicType} touchpoint:\\n.*"interactionType": "${publicType}"`));
      expect(text.match(/"interactionType"/g)).toHaveLength(2);
    });

    it("logs nothing for a connection request off LinkedIn", () => {
      expect(writeBack("x", "connect")).toContain("(None: this run's goals have no touchpoint on this platform.)");
    });

    // #610 review: the brief skips a platform with no such surface, yet logged a reply for it.
    it.each(["follow_back", "warm_conversation", "all"])("logs nothing on a platform with no surface (%s)", (goal) => {
      const text = writeBack("instagram", goal);
      expect(text).not.toContain('"interactionType"');
      expect(text).toContain("(None: this run's goals have no touchpoint on this platform.)");
    });

    it("names each type by platform when the run finds the platform per contact", () => {
      const text = writeBack("", "all");
      expect(text).toMatch(/For a direct-message touchpoint:\n.*"interactionType": "dm"/);
      expect(text).toMatch(/For a comment touchpoint on LinkedIn or Facebook:\n.*"interactionType": "comment"/);
      expect(text).toMatch(/For a reply touchpoint on X:\n.*"interactionType": "reply"/);
    });
  });

  it.each([
    ["linkedin", "warm_conversation", false],
    ["linkedin", "all", true],
    ["x", "all", false],
    ["", "all", true],
  ] as const)("scopes the disabled connect rule for platform %s and goal %s", (platform, goal, applies) => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-review",
      config: buildContactNurtureTemplateConfig({ relationshipGoalFilter: goal, autoAchieveOnMilestone: false }),
      signalsBaseUrl: "http://127.0.0.1:3000",
      platformTarget: platform ? { id: "target", platform, name: "Owner" } : null,
    });
    const milestone = brief.slice(brief.indexOf("N3."), brief.indexOf("N4."));
    expect(milestone).toContain("Log observed milestone in thread for operator review.");
    expect(milestone.includes("existing first-degree connection")).toBe(applies);
    if (applies) {
      expect(milestone).toContain("When the current contact’s goal is connect on LinkedIn");
      expect(milestone).toContain("continue with the next contact");
    }
    expect(brief).toContain("N4. Touchpoint proposals");
  });

  // #610 review: following or reposting is a milestone for other goals, never for connect.
  it.each([true, false])("distinguishes a connected profile from an observed acceptance with auto-achieve %s", (enabled) => {
    const brief = buildContactNurtureBriefSection({
      workflowRunId: "run-connect",
      config: buildContactNurtureTemplateConfig({ targetId: "tgt_linkedin", relationshipGoalFilter: "connect", autoAchieveOnMilestone: enabled }),
      signalsBaseUrl: "http://127.0.0.1:3000",
      platformTarget: { id: "tgt_linkedin", platform: "linkedin", name: "Owner", handle: "owner" },
    });
    const rule = brief.split("\n").find((line) => line.includes("Auto-achieve is"))!;
    if (!enabled) {
      expect(brief).toContain("existing first-degree connection or an observed request acceptance");
      expect(rule).toContain("operator review");
      expect(rule).not.toMatch(/update_contact|log_interaction/);
      const reviewRule = brief.split("\n").find((line) => line.includes("When the current contact’s goal is connect on LinkedIn"))!;
      expect(reviewRule).toContain("Leave the goal and interaction history unchanged");
      expect(reviewRule).not.toMatch(/update_contact|log_interaction/);
      return;
    }

    const [profile, acceptance] = rule.split("Only when you observe the contact accept a request");
    expect(profile).toContain('first-degree connection, mark the goal achieved with update_contact({ contactId, runId: "run-connect", relationshipGoalStatus: "achieved" })');
    expect(profile).not.toContain("log_interaction");
    expect(acceptance).toContain('log_interaction({ contactId, runId: "run-connect", interactionType: "connection_accepted" })');
    expect(rule).toContain("following or reposting is not evidence for connect");
    expect(rule.indexOf("For other goals")).toBeLessThan(rule.indexOf("following the acting profile"));
    expect(rule.indexOf("For other goals")).toBeGreaterThan(rule.indexOf("For a connect goal"));
  });
});
