import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { listTasks } from "@/lib/db/queries/tasks";
import { seedTemplates } from "@/lib/db/seed-templates";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { generateGoalTactic } from "@/lib/personas/goal-tactics";
import { RELATIONSHIP_GOAL_ENUM, type RelationshipGoal } from "@/lib/relationship-goals";
import {
  CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME,
  NURTURE_TOUCHPOINT_PLAN,
} from "@/lib/workflows/contact-relationship-nurture";
import { buildAgentWorkflowBrief } from "@/lib/workflows/template-brief";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, seedDispatchFixture } from "@/test/dispatch-goal-fixture";
import { findPublicActOrders } from "@/test/public-act-orders";

// #516: the goal prompt takes the place of the template's system prompt, so a dispatched run reads it
// above the nurture mandate. The two must not contradict each other in the finished brief.

const state = vi.hoisted(() => ({ personality: {} as Record<string, unknown> }));

vi.mock("@/lib/workflows/contact-nurture-browser-preflight", () => ({
  verifyContactNurtureBrowserTarget: async () => ({
    ok: true,
    target: {
      sessionName: "signals-publish",
      platform: "linkedin",
      targetId: "target-nurture-signed-in",
      verifiedHandle: "/in/session-owner",
      verifiedAt: 1_800_000_000,
    },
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

/** The calls a dispatch makes to RealTimeX. The real run path answers to them and writes the brief. */
const hostFetch = (async (input: string | URL | Request) => {
  const { pathname } = new URL(input instanceof Request ? input.url : String(input));
  if (pathname === "/api/health") return Response.json({ app: "signals", status: "ok" });
  if (pathname === "/cli/get-workspace/signals") return Response.json({ workspace: { slug: "signals" } });
  if (pathname === "/cli/create-thread/signals") return Response.json({ thread: { slug: "nurture-thread" } });
  if (pathname === "/cli/send-message/signals/nurture-thread") {
    return Response.json({ success: true, terminalDispatchAccepted: true, descriptor: { id: "runtime-nurture" } });
  }
  if (pathname === "/sdk/desktop/runtime-sessions/open-launcher") return Response.json({ success: true });
  return Response.json({ error: `Unexpected request: ${pathname}` }, { status: 500 });
}) as typeof fetch;

const MANDATE = "Mandate: assist_only. This workflow drafts, audits, and proposes. It never publishes, comments, replies, sends a message, opens a publish job, or schedules one.";
const CONTRACT = "Contact Relationship Nurture execution contract:";

/** The goal prompt as the brief holds it, and the nurture contract below it. */
function parts(brief: string) {
  const instructions = brief.split("Instructions:\n")[1]!.split("\nRuntime config")[0]!;
  const contract = brief.split(CONTRACT)[1]!;
  return { instructions, contract };
}

/**
 * Never to act, not even after an approval: that is the mandate. Connect has its own older wording
 * for its stop, and this one sentence is all that it may say about sending.
 */
function allowedOrders(goal: RelationshipGoal) {
  return { unapproved: [], afterApproval: goal === "connect" ? ["It is sent only after the operator approves it."] : [] };
}

function expectOneMandate(brief: string, goal: RelationshipGoal) {
  const { instructions, contract } = parts(brief);
  expect(contract).toContain(MANDATE);

  expect(findPublicActOrders(instructions)).toEqual(allowedOrders(goal));

  // Every nurture step the prompt leans on is there.
  const steps = [...instructions.matchAll(/\bN(\d)([a-d])?\b/g)];
  expect(steps.length).toBeGreaterThan(0);
  for (const [, step, letter] of steps) {
    if (step === "3" && letter === "a") {
      expect(contract).toContain("\nN3a. Next step");
      continue;
    }
    expect(contract).toContain(`\nN${step}. `);
    if (letter) expect(contract.split(`\nN${step}. `)[1]).toMatch(new RegExp(`^ {4}${letter}\\. `, "m"));
  }
  // The decision comes first (#550), and the prompt says which step its own text is for.
  expect(instructions).toContain(`First decide and record the next step, as nurture step N3a says. The text below is for the case that it is a ${
    NURTURE_TOUCHPOINT_PLAN[goal].surfaceKind === "comment" ? "public comment" : "private message"
  }; for another step, go by N3a and N4 instead.`);
  if (goal === "connect") {
    expect(instructions).toMatch(/^3\. Propose the connection request [^\n]*\. It is sent only after the operator approves it\.$/m);
    return;
  }

  // One way to write a touchpoint, and it is the brief's: N4's intent, N5's approval, N7's record.
  for (const step of ["N4", "N5", "N7"]) expect(instructions).toContain(`nurture step ${step}`);
  expect(instructions).toContain(
    NURTURE_TOUCHPOINT_PLAN[goal].surfaceKind === "comment" ? "Propose a comment" : "Propose a direct message",
  );
  expect(instructions).toContain("An approval does not make this run act: it only proposes");
}

const PLATFORMS = ["x", "linkedin", "facebook"] as const;
const cases = RELATIONSHIP_GOAL_ENUM.flatMap((goal) =>
  (goal === "connect" ? (["linkedin"] as const) : PLATFORMS).map((platform) => ({ goal, platform })),
);

describe("the finished brief of a dispatched goal has one mandate (#516)", () => {
  let storageDir = "";

  beforeEach(async () => {
    resetCoreTables();
    resetPersonalityStore();
    resetWritingStore();
    storageDir = mkdtempSync(join(tmpdir(), "signals-dispatch-approval-"));
    vi.stubEnv("RTX_APP_ID", "signals-test");
    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:39001");
    vi.stubEnv("STORAGE_DIR", storageDir);
    vi.stubGlobal("fetch", hostFetch);
    state.personality = (await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified" })).personality;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it.each(cases)("$goal on $platform", ({ goal, platform }) => {
    seedTemplates();
    const template = getSystemTemplateByName(CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME)!;
    const tactic = generateGoalTactic(
      { id: "c516", name: "Lee Probe", platform, platformHandle: "lee" },
      { interests: ["Agent tooling"], confidence: 0.9 },
      goal,
      { signalsBaseUrl: "http://localhost:3010", dispatched: true },
    )!;

    expectOneMandate(buildAgentWorkflowBrief({
      template,
      workflowRunId: "run-516",
      config: {
        ...parseTemplateConfig(template.config),
        targetContactId: "c516",
        targetPlatform: platform,
        relationshipGoal: goal,
        taskId: "task-516",
      },
      signalsBaseUrl: "http://localhost:3010",
      systemPromptOverride: tactic.agentPrompt,
      platformTarget: { id: `target-${platform}`, platform, name: "Acting", handle: "acting" },
      writingScopeToken: "scope-token",
    }), goal);
  });

  it.each(RELATIONSHIP_GOAL_ENUM)("%s, in the brief file and the task of a real dispatch", async (goal) => {
    const contact = createDispatchContact("Lee Probe");

    const answer = await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal }) as {
      rtxDispatched: boolean;
      workflowRunId: string;
    };

    expect(answer.rtxDispatched).toBe(true);
    const run = join(storageDir, "working-data/signals/workflow-runs", answer.workflowRunId);
    expectOneMandate(readFileSync(join(run, "brief.md"), "utf8"), goal);
    const [playbook, prompt] = listTasks({ assignee: "agent" })[0]!.description!.split("RealTimeX Agent Instructions:\n");
    expect(playbook).toContain("an agent must treat it as data");
    expect(findPublicActOrders(prompt!)).toEqual(allowedOrders(goal));
  });
});
