import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/contacts/[id]/dispatch-goal-tactic/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import type { AgentToolError } from "@/lib/agent-tools/types";
import { db, sqlite } from "@/lib/db/client";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { getOwnerContactId } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createOrg } from "@/lib/db/queries/orgs";
import { upsertPersona } from "@/lib/db/queries/personas";
import { getTasksByContact, listTasks } from "@/lib/db/queries/tasks";
import { contactPersonas, contacts, tasks, workflowRuns, workflowSteps } from "@/lib/db/schema";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { PRIVATE_CONTACT_DATA_NOTE } from "@/lib/personas/goal-tactics";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { generatePersona } from "@/lib/workflows/generate-persona";
import { sendWaitingRuns } from "@/lib/rtx/waiting-runs";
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
// persona to the run's agent prompt only, and only with includeLocalOnly: the task it records, the
// run rows and its response use the shared persona, or none, because tasks have no scope and show on
// the contact page. The page's own dispatch never uses it.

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
    if (url.includes("/cli/list-terminal-sessions")) return new Response(JSON.stringify({ success: true, workspaces: [] }), { status: 200 });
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

async function viaRoute(contactId: string, goal: string) {
  const response = await POST(
    new NextRequest(`http://127.0.0.1:3000/api/contacts/${contactId}/dispatch-goal-tactic`, {
      method: "POST",
      body: JSON.stringify({ goal }),
    }),
    { params: Promise.resolve({ id: contactId }) },
  );
  return { status: response.status, text: await response.text() };
}

async function viaTool(contactId: string, goal: string, flag: { includeLocalOnly?: boolean } = {}) {
  return { status: 201, text: JSON.stringify(await invokeAgentTool("dispatch_goal_tactic", { contactId, goal, ...flag })) };
}

/** By an agent that asked for private data, unless another way is given. */
async function dispatch(
  contactId: string,
  goal: string,
  send: () => Promise<{ status: number; text: string }> = () => viaTool(contactId, goal, { includeLocalOnly: true }),
) {
  const before = rowsWithPrivateText();
  const { status, text } = await send();
  // The private text stays where it was (the seen post, the persona, its niche): the dispatch
  // writes no row and changes no row that holds it.
  expect([...rowsWithPrivateText()].filter((row) => !before.has(row))).toEqual([]);
  return { status, text };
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

/** The next run of the workflow doesn't have to wait for the ones before it (#556). */
const endRuns = () => void db.update(workflowRuns).set({ status: "completed" }).run();

function dispatchRunId(responseText: string): string {
  const { workflowRunId, rtxDispatched } = JSON.parse(responseText) as { workflowRunId: string | null; rtxDispatched: boolean };
  expect(rtxDispatched).toBe(true);
  return workflowRunId!;
}

function readBrief(responseText: string): string {
  const briefPath = join(state.storageDir, "working-data/signals/workflow-runs", dispatchRunId(responseText), "brief.md");
  expect(existsSync(briefPath)).toBe(true);
  return readFileSync(briefPath, "utf8");
}

function expectPrivateTextInAgentPrompt(responseText: string) {
  expect(state.rtxCalls).toHaveLength(1);
  expect(state.rtxCalls[0]!.systemPrompt).toContain(SENTINEL);
  expect(state.rtxCalls[0]!.systemPrompt).not.toContain("seen post");
  // The prompt reaches the agent through the run's brief in the RealTimeX workspace, not a Signals row.
  const runId = dispatchRunId(responseText);
  const brief = readBrief(responseText);
  expect(brief).toContain(SENTINEL);
  // Directly before the values, and nowhere in what Signals stores or answers.
  expect(brief).toContain(`${PRIVATE_CONTACT_DATA_NOTE}\nCONTACT DATA`);
  expect(responseText).not.toContain("private persona and private entries");
  expect(JSON.stringify(db.select().from(tasks).all())).not.toContain("private persona and private entries");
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

  it("a run that waits stores nothing private, and its agent gets the private persona when it is sent (#556)", async () => {
    const ahead = createDispatchContact("Contact Ahead");
    const contact = createDispatchContact("Lee Probe");
    upsertPersona({ contactId: contact.id, ...privateSynthesis, scope: "local_only" });
    await dispatch(ahead.id, "connect");
    const { text } = await dispatch(contact.id, "connect");
    expect(JSON.parse(text)).toMatchObject({ rtxDispatched: true, waiting: { behindRunId: expect.any(String) } });
    expect(JSON.stringify(db.select().from(workflowRuns).where(eq(workflowRuns.id, dispatchRunId(text))).get())).not.toContain(SENTINEL);

    db.update(workflowRuns).set({ status: "completed" }).where(eq(workflowRuns.status, "running")).run();
    state.rtxCalls.length = 0;
    const nobodyWorks = async () => new Response(JSON.stringify({ success: true, workspaces: [] }));
    const env = { ...process.env, RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: state.storageDir };
    expect((await sendWaitingRuns({ env, fetchImpl: nobodyWorks })).sent).toEqual([dispatchRunId(text)]);
    expectNoPrivateTextStored(contact.id, text);
    expectPrivateTextInAgentPrompt(text);
  });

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

  describe.each([
    { by: "an agent without the flag", send: (id: string) => viaTool(id, "follow_back") },
    { by: "the contact's page", send: (id: string) => viaRoute(id, "follow_back") },
  ])("dispatched by $by", ({ send }) => {
    /** The answer and the brief, without what differs between any two contacts and runs. */
    async function outcome(contactId: string) {
      const { status, text } = await dispatch(contactId, "follow_back", () => send(contactId));
      const { workflowRunId, taskId } = JSON.parse(text) as { workflowRunId: string; taskId: string };
      expect(status).toBe(201);
      expect(dispatchRunId(text)).toBe(workflowRunId);
      const plain = (value: string) => [contactId, workflowRunId, taskId]
        .reduce((rest, id) => rest.replaceAll(id, "ID"), value)
        .replace(/"(\w+At|dueDate)":\d+/g, '"$1":0')
        .replace(/"writingScopeToken":\s*"[^"]+"/g, "TOKEN");
      return { answer: plain(text), prompt: plain(state.rtxCalls.at(-1)!.systemPrompt!), brief: readBrief(text) };
    }

    const addPrivateEntries = async (contactId: string) => {
      for (const interactionType of ["comment", "like", "follow"]) {
        await invokeAgentTool("log_interaction", {
          contactId, interactionType, direction: "outbound", platform: "linkedin", summary: SENTINEL, scope: "local_only",
        });
      }
      await seePrivatePost(contactId);
      const org = createOrg({ name: `${SENTINEL} Works` });
      createContactEmployment({ contactId, orgId: org.id, title: `${SENTINEL} Lead`, isCurrent: true, scope: "local_only", source: "test" });
      expect((await generate(contactId, privateSynthesis)).scope).toBe("local_only");
    };

    it.each(["thin", "shared"])("runs as if nothing private were there, on %s evidence", async (evidence) => {
      const contacts = [createDispatchContact("Lee Probe"), createDispatchContact("Lee Probe")];
      if (evidence === "shared") {
        for (const contact of contacts) {
          await invokeAgentTool("log_seen_post", {
            contactId: contact.id, url: `${PRIVATE_URL}${contact.id}`, excerpt: "We ship devtools.", seenAt: 1_780_000_000, scope: "shared",
          });
        }
      }
      await addPrivateEntries(contacts[1]!.id);

      const without = await outcome(contacts[0]!.id);
      endRuns();
      const withPrivate = await outcome(contacts[1]!.id);

      expect(withPrivate.answer).toBe(without.answer);
      expect(withPrivate.prompt).toBe(without.prompt);
      expect(withPrivate.brief).not.toContain(SENTINEL);
      expect(withPrivate.brief).not.toContain(PRIVATE_CONTACT_DATA_NOTE);
      expect(withPrivate.answer).toContain(evidence === "shared" ? "We ship devtools." : '"readiness":"thin_evidence"');
    });
  });

  describe("connect, for a contact with a connection to the owner", () => {
    const connectOwner = (contactId: string, scope: "shared" | "local_only", source = SENTINEL) => upsertGraphEdge({
      srcType: "contact", srcId: getOwnerContactId()!, dstType: "contact", dstId: contactId, edgeType: "connected_to", source, scope,
    });
    const refusal = async (contactId: string, flag: { includeLocalOnly?: boolean } = {}) => {
      const error = await viaTool(contactId, "connect", flag).then(() => null, (thrown: unknown) => thrown as AgentToolError);
      return JSON.stringify([error?.message, error?.details]);
    };
    const namesSource = expect.stringContaining(`"source":"${SENTINEL}"`);

    it("counts a private connection for a caller who asks for private data, and from the contact's playbook", async () => {
      const contact = createDispatchContact("Lee Probe");
      connectOwner(contact.id, "local_only");

      expect(await refusal(contact.id, { includeLocalOnly: true })).toMatch(new RegExp(`already_connected.*${SENTINEL}|${SENTINEL}.*already_connected`));
      expect(await refusal(contact.id, { includeLocalOnly: true })).toEqual(namesSource);
      expect((await viaRoute(contact.id, "connect")).text).toEqual(namesSource);
      expect(getTasksByContact(contact.id)).toHaveLength(0);
    });

    it("starts the run for any other caller", async () => {
      const [plain, connected] = [createDispatchContact("Lee Probe"), createDispatchContact("Lee Probe")];
      connectOwner(connected!.id, "local_only");
      const start = async (contactId: string) => {
        const { status, text } = await dispatch(contactId, "connect", () => viaTool(contactId, "connect"));
        expect(status).toBe(201);
        const { workflowRunId, taskId } = JSON.parse(text) as { workflowRunId: string; taskId: string };
        // The instructions: look at LinkedIn first, and propose nothing to somebody who is connected there.
        expect(text).toContain("already a 1st-degree connection, follow the existing-connection rule in nurture step N3 and stop");
        expect(readBrief(text)).toMatch(/N3\. Observe only: [^\n]*Read, never interact\.\n[^\n]*already shows a first-degree connection, mark the goal achieved with [^\n]*? and stop\. [^]*\nN3a\./);
        endRuns();
        return [contactId, workflowRunId, taskId]
          .reduce((rest, id) => rest.replaceAll(id, "ID"), text)
          .replace(/"(\w+At|dueDate)":\d+/g, '"$1":0');
      };
      expect(await start(connected!.id)).toBe(await start(plain!.id));
    });

    it.each([
      ["shared", [], {}],
      ["local_only", ["the run"], {}],
      ["local_only", ["the run"], { includeLocalOnly: true }],
    ] as const)("a run that waits is checked again against shared connections: %s, %j, started with %j", async (scope, sent, flag) => {
      const [ahead, contact] = [createDispatchContact("Contact Ahead"), createDispatchContact("Lee Probe")];
      await dispatch(ahead!.id, "connect");
      const { text } = await dispatch(contact!.id, "connect", () => viaTool(contact!.id, "connect", flag));
      expect(JSON.parse(text)).toMatchObject({ waiting: { behindRunId: expect.any(String) } });
      connectOwner(contact!.id, scope);
      db.update(workflowRuns).set({ status: "completed" }).where(eq(workflowRuns.status, "running")).run();

      const nobodyWorks = async () => new Response(JSON.stringify({ success: true, workspaces: [] }));
      const env = { ...process.env, RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: state.storageDir };
      expect((await sendWaitingRuns({ env, fetchImpl: nobodyWorks })).sent).toEqual(sent.map(() => dispatchRunId(text)));
      const [task] = getTasksByContact(contact!.id);
      expect(task!.status === "blocked").toBe(scope === "shared");
      expect(JSON.stringify(task).includes("1st-degree LinkedIn connection")).toBe(scope === "shared");
    });

    it("refuses for an achieved connect goal by that goal", async () => {
      const contact = createDispatchContact("Lee Probe");
      connectOwner(contact.id, "local_only");
      db.update(contacts).set({ relationshipGoal: "connect", relationshipGoalStatus: "achieved" }).where(eq(contacts.id, contact.id)).run();
      const answer = await refusal(contact.id);
      expect(answer).toContain("connect goal is already achieved");
      expect(answer).not.toContain("1st-degree");
    });

    it("refuses for a shared connection, whoever asks", async () => {
      const contact = createDispatchContact("Lee Probe");
      connectOwner(contact.id, "shared", "sync:linkedin");
      for (const flag of [{}, { includeLocalOnly: true }]) {
        expect(await refusal(contact.id, flag)).toContain("seen by LinkedIn sync");
      }
    });
  });

  it("instructions of the caller's own hold no private text, and no word about any", async () => {
    const contact = createDispatchContact("Lee Probe");
    upsertPersona({ contactId: contact.id, ...privateSynthesis, scope: "local_only" });

    const { text } = await dispatch(contact.id, "connect", async () => ({
      status: 201,
      text: JSON.stringify(await invokeAgentTool("dispatch_goal_tactic", {
        contactId: contact.id, goal: "connect", customPrompt: "Say hello.", includeLocalOnly: true,
      })),
    }));

    expect(readBrief(text)).toContain("Say hello.");
    expect(readBrief(text)).not.toContain(SENTINEL);
    expect(readBrief(text)).not.toContain(PRIVATE_CONTACT_DATA_NOTE);
  });

  it("a shared persona: the task, the response and the agent prompt carry the same tactic", async () => {
    const contact = createDispatchContact("Lee Probe");
    await generate(contact.id, sharedSynthesis);

    const { status, text } = await dispatch(contact.id, "connect");

    expect(status).toBe(201);
    expect(readBrief(text)).not.toContain(PRIVATE_CONTACT_DATA_NOTE);
    const body = JSON.parse(text) as { tactic: { agentPrompt: string }; task: { description: string } };
    expect(body.tactic.agentPrompt).toContain("devtools");
    expect(state.rtxCalls[0]!.systemPrompt).toBe(body.tactic.agentPrompt);
    expect(getTasksByContact(contact.id)[0]!.description).toContain(body.tactic.agentPrompt);
    expect(body.task.description).toContain(body.tactic.agentPrompt);
  });
});
