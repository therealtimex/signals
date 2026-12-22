import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/contacts/[id]/dispatch-goal-tactic/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db, sqlite } from "@/lib/db/client";
import { upsertPersona } from "@/lib/db/queries/personas";
import { getTasksByContact, listTasks } from "@/lib/db/queries/tasks";
import { contactPersonas, tasks, workflowRuns, workflowSteps } from "@/lib/db/schema";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { generatePersona } from "@/lib/workflows/generate-persona";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, seedDispatchFixture } from "@/test/dispatch-goal-fixture";

// #645: every nurture dispatch checks the signed-in browser session first. These tests are about
// other parts of the dispatch, so the check passes as if signals-publish were signed in.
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

// A private seen post makes the persona local_only (#593 part 2). dispatch_goal_tactic gives that
// persona to the run's agent prompt only: the task it records, the run rows and its response use
// the shared persona, or none, because tasks have no scope and show on the contact page.

const state = vi.hoisted(() => ({
  rtxCalls: [] as Array<{ systemPrompt?: string }>,
  personality: {} as Record<string, unknown>,
  storageDir: "",
}));

vi.mock("@/lib/agents/run-template-via-rtx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/run-template-via-rtx")>();
  return {
    ...actual,
    // The real run path, against a stub RealTimeX host, so the workflow rows it writes are real.
    runTemplateViaRtx: vi.fn(async (input: Parameters<typeof actual.runTemplateViaRtx>[0]) => {
      state.rtxCalls.push(input);
      return actual.runTemplateViaRtx(
        input,
        { ...process.env, RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: state.storageDir },
        hostFetch(),
      );
    }),
  };
});

vi.mock("@/lib/personality/status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/personality/status")>();
  return {
    ...actual,
    getPersonalityBindingView: (dependencies: PersonalityStatusDependencies = {}) =>
      actual.getPersonalityBindingView({ ...dependencies, ...state.personality }),
  };
});

function hostFetch() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/health")) return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
    if (url.endsWith("/cli/get-workspace/signals")) return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
    if (url.endsWith("/cli/create-thread/signals")) return new Response(JSON.stringify({ thread: { slug: "nurture-thread" } }), { status: 200 });
    if (url.endsWith("/cli/send-message/signals/nurture-thread")) {
      return new Response(
        JSON.stringify({ success: true, terminalDispatchAccepted: true, descriptor: { id: "runtime-nurture" } }),
        { status: 200 },
      );
    }
    if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) return new Response(JSON.stringify({ success: true }), { status: 200 });
    return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
  }) as unknown as typeof fetch;
}

const SENTINEL = "Quokkaflux";
const PRIVATE_URL = "https://www.linkedin.com/posts/lee-probe_agents-activity-1";

const privateSynthesis = {
  archetype: `${SENTINEL} Operator`,
  tone: `${SENTINEL}-direct`,
  summary: `Builds ${SENTINEL} agents`,
  interests: [`${SENTINEL} tooling (seen post sp1)`, `${SENTINEL} evals`],
  conversionTriggers: [`${SENTINEL} follow-ups (seen post sp1)`],
  engagementFormats: ["posts"],
  confidence: 0.6,
};
const sharedSynthesis = {
  archetype: "Operator Founder",
  tone: "Direct",
  summary: "Ships devtools",
  interests: ["devtools", "observability"],
  conversionTriggers: ["case studies"],
  engagementFormats: ["posts"],
  confidence: 0.6,
};

async function generate(contactId: string, synthesis: object) {
  const fetchImpl = vi.fn(async (url: string) => {
    if (url.includes("/sdk/llm/chat")) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          response: { content: JSON.stringify(synthesis), provider: "openai", model: "gpt-4o", metrics: { prompt_tokens: 1, completion_tokens: 1 } },
        }),
      };
    }
    if (url.includes("/sdk/llm/embed")) {
      return {
        ok: true,
        json: async () => ({ success: true, embeddings: [[0.01, 0.02, 0.03, 0.04]], provider: "openai", model: "text-embedding-3-small", dimensions: 4 }),
      };
    }
    throw new Error(`unexpected fetch url: ${url}`);
  });
  const result = await generatePersona(contactId, {
    fetchImpl: fetchImpl as unknown as typeof fetch,
    env: { RTX_APP_ID: "app-1", SERVER_URL: "http://127.0.0.1:3001" },
    force: true,
  });
  if (!result.generated) throw new Error(`not generated: ${JSON.stringify(result)}`);
  return result.persona;
}

async function seePrivatePost(contactId: string) {
  await invokeAgentTool("log_seen_post", {
    contactId,
    url: PRIVATE_URL,
    excerpt: `Our ${SENTINEL} agents write back to the CRM.`,
    seenAt: 1_790_000_000,
  });
}

/** Every row in the database that holds the private text, keyed by table. */
function rowsWithPrivateText(): Set<string> {
  const found = new Set<string>();
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  for (const { name } of tables) {
    for (const row of sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()) {
      const text = JSON.stringify(row);
      if (text.includes(SENTINEL)) found.add(`${name}:${text}`);
    }
  }
  return found;
}

async function dispatch(contactId: string, goal: string) {
  const before = rowsWithPrivateText();
  const response = await POST(
    new NextRequest(`http://127.0.0.1:3000/api/contacts/${contactId}/dispatch-goal-tactic`, {
      method: "POST",
      body: JSON.stringify({ goal }),
    }),
    { params: Promise.resolve({ id: contactId }) },
  );
  const text = await response.text();
  // The private text stays where it was (the seen post, the persona, its niche): the dispatch
  // writes no row and changes no row that holds it.
  expect([...rowsWithPrivateText()].filter((row) => !before.has(row))).toEqual([]);
  return { status: response.status, text };
}

function expectNoPrivateTextStored(contactId: string, responseText: string) {
  expect(responseText).not.toContain(SENTINEL);
  expect(JSON.stringify(getTasksByContact(contactId))).not.toContain(SENTINEL);
  expect(JSON.stringify(listTasks({}))).not.toContain(SENTINEL);
  expect(JSON.stringify(db.select().from(tasks).all())).not.toContain(SENTINEL);
  // The dispatch's own run and steps (persona generation writes runs of its own).
  const runId = dispatchRunId(responseText);
  const run = db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).get();
  expect(run).toBeDefined();
  expect(JSON.stringify(run)).not.toContain(SENTINEL);
  const steps = db.select().from(workflowSteps).where(eq(workflowSteps.workflowRunId, runId)).all();
  expect(steps.length).toBeGreaterThan(0);
  expect(JSON.stringify(steps)).not.toContain(SENTINEL);
}

function dispatchRunId(responseText: string): string {
  const { workflowRunId, rtxDispatched } = JSON.parse(responseText) as { workflowRunId: string | null; rtxDispatched: boolean };
  expect(rtxDispatched).toBe(true);
  return workflowRunId!;
}

function expectPrivateTextInAgentPrompt(responseText: string) {
  expect(state.rtxCalls).toHaveLength(1);
  expect(state.rtxCalls[0]!.systemPrompt).toContain(SENTINEL);
  expect(state.rtxCalls[0]!.systemPrompt).not.toContain("seen post");
  // The prompt reaches the agent through the run's brief in the RealTimeX workspace, not a Signals row.
  const runId = dispatchRunId(responseText);
  const briefPath = join(state.storageDir, "working-data/signals/workflow-runs", runId, "brief.md");
  expect(existsSync(briefPath)).toBe(true);
  const brief = readFileSync(briefPath, "utf8");
  expect(brief).toContain(SENTINEL);
  expect(brief).toContain("Use the run-tagged update in nurture step N7d.");
  const writes = brief.match(/update_contact\s*\(?(?:\{[^}]*\})|"tool": "update_contact", "input": \{[^}]*\}|log_interaction\(\{[^}]*connection_accepted[^}]*\}|"tool": "log_interaction", "input": \{[^}]*connection_accepted[^}]*\}/g) ?? [];
  expect(writes.length).toBeGreaterThan(0);
  for (const write of writes) expect(write).toContain(JSON.stringify(runId));
}

describe("dispatch_goal_tactic keeps a private persona out of what Signals stores and returns (#593 H1)", () => {
  beforeEach(async () => {
    resetCoreTables();
    resetPersonalityStore();
    resetWritingStore();
    state.rtxCalls.length = 0;
    state.storageDir = mkdtempSync(join(tmpdir(), "signals-dispatch-private-"));
    const fixture = await seedDispatchFixture(state.storageDir, { voice: "approved", defaultTarget: "verified" });
    state.personality = fixture.personality;
  });

  afterEach(() => {
    rmSync(state.storageDir, { recursive: true, force: true });
  });

  it.each(["connect", "follow_back"])(
    "%s: a persona private because of a seen post reaches only the agent prompt",
    async (goal) => {
      const contact = createDispatchContact("Lee Probe");
      await seePrivatePost(contact.id);
      expect((await generate(contact.id, privateSynthesis)).scope).toBe("local_only");

      const { status, text } = await dispatch(contact.id, goal);

      expect(status).toBe(201);
      expectNoPrivateTextStored(contact.id, text);
      expectPrivateTextInAgentPrompt(text);
    },
  );

  it("a persona scoped local_only by hand gets the same protection", async () => {
    const contact = createDispatchContact("Lee Probe");
    upsertPersona({ contactId: contact.id, ...privateSynthesis, scope: "local_only" });

    const { status, text } = await dispatch(contact.id, "connect");

    expect(status).toBe(201);
    expectNoPrivateTextStored(contact.id, text);
    expectPrivateTextInAgentPrompt(text);
  });

  it("a superseded shared persona and an active private one: the task uses neither", async () => {
    const contact = createDispatchContact("Lee Probe");
    const shared = await generate(contact.id, sharedSynthesis);
    await seePrivatePost(contact.id);
    expect((await generate(contact.id, privateSynthesis)).scope).toBe("local_only");
    expect(
      db.select().from(contactPersonas).where(and(eq(contactPersonas.id, shared.id), eq(contactPersonas.status, "superseded"))).get(),
    ).toBeDefined();

    const { status, text } = await dispatch(contact.id, "connect");

    expect(status).toBe(201);
    expectNoPrivateTextStored(contact.id, text);
    // No active shared persona, so the stored task is the no-persona tactic: no note.
    const [task] = getTasksByContact(contact.id);
    expect(task!.description).toContain("without a note");
    expect(task!.description).not.toContain("devtools");
    expectPrivateTextInAgentPrompt(text);
  });

  it("a shared persona: the task, the response and the agent prompt carry the same tactic", async () => {
    const contact = createDispatchContact("Lee Probe");
    await generate(contact.id, sharedSynthesis);

    const { status, text } = await dispatch(contact.id, "connect");

    expect(status).toBe(201);
    const body = JSON.parse(text) as { tactic: { agentPrompt: string }; task: { description: string } };
    expect(body.tactic.agentPrompt).toContain("devtools");
    expect(state.rtxCalls[0]!.systemPrompt).toBe(body.tactic.agentPrompt);
    expect(getTasksByContact(contact.id)[0]!.description).toContain(body.tactic.agentPrompt);
    expect(body.task.description).toContain(body.tactic.agentPrompt);
  });
});
