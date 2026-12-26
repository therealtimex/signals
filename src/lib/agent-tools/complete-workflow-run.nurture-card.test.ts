/** What a finished nurture run tells its thread, and what a logged proposal counts as (#553). */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { logInteraction } from "@/lib/db/queries/interactions";
import { getContactRelationshipStrength } from "@/lib/db/queries/org-relationships";
import { createWorkflowRun, getWorkflowRun } from "@/lib/db/queries/workflows";
import { buildContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { readNurtureDecisions } from "@/lib/workflows/nurture-decisions";
import { resetCoreTables } from "@/test/db";

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);

/** Bodies of the messages that reached the stubbed RealTimeX. */
let posts: Array<{ url: string; message: string }>;
let storageDir = "";

beforeEach(() => {
  resetCoreTables();
  posts = [];
  storageDir = mkdtempSync(join(tmpdir(), "signals-nurture-thread-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  vi.stubEnv("RTX_APP_ID", "app-test");
  vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:9");
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url instanceof Request ? url.url : url);
    if (target.includes("/cli/send-message/")) {
      posts.push({ url: target, message: (JSON.parse(String(init?.body)) as { message: string }).message });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(storageDir, { recursive: true, force: true });
});

function nurtureRun() {
  return createWorkflowRun({
    workflowType: "agent",
    status: "running",
    startedAt: now() - 60,
    config: JSON.stringify({
      ...buildContactNurtureTemplateConfig(),
      templateName: "Contact Relationship Nurture",
      targetPlatform: "linkedin",
      rtxWorkspaceSlug: "signals",
      rtxThreadSlug: "nurture-thread",
    }),
  });
}

async function waitingRun() {
  const contact = createContact({ name: "Lee Probe", relationshipGoal: "warm_conversation" });
  const run = nurtureRun();
  logInteraction({
    contactId: contact.id, interactionType: "email", direction: "outbound", scope: "shared", occurredAt: now() - DAY,
  });
  await invokeAgentTool("record_next_step", {
    runId: run.id, contactId: contact.id, step: "wait", reason: "Lee Probe was written to yesterday.",
  });
  return { contact, run };
}

const complete = (runId: string) => invokeAgentTool("complete_workflow_run", {
  runId, status: "completed", summary: "Waited for Lee Probe, who wrote: my budget is gone.", successItems: 1,
});

describe("a nurture run that only waits", () => {
  it("posts one card, also when its end is reported twice", async () => {
    const { run } = await waitingRun();
    await complete(run.id);
    await complete(run.id);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toContain("/signals/nurture-thread");
  });

  it("says what was decided and that nothing looks again by itself, without names or the agent's text", async () => {
    const { run } = await waitingRun();
    await complete(run.id);
    const card = posts[0]!.message;
    expect(card).toContain("Wait and look again");
    expect(card).toContain("Signals sets no reminder and starts no new run for this.");
    expect(card).not.toMatch(/Lee|Probe|budget|yesterday/);
  });

  it("keeps the time zone of the next check and the rule it came from", async () => {
    const { run } = await waitingRun();
    const [decision] = readNurtureDecisions(getWorkflowRun(run.id)!.result);
    expect(decision).toMatchObject({
      review: {
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, rule: "waiting_time", mechanism: "none",
      },
    });
  });
});

describe("a logged proposal", () => {
  it("is no contact with the person", async () => {
    const contact = createContact({ name: "Lee Probe" });
    await invokeAgentTool("log_interaction", {
      contactId: contact.id, interactionType: "dm", scope: "shared", proposal: true, summary: "Proposed, not approved.",
    });
    expect(getContactById(contact.id)!.lastInteractionAt).toBeNull();
    expect(getContactRelationshipStrength(contact.id).score).toBeNull();
  });

  it("starts no waiting time and is no answer in the facts of a nurture run", async () => {
    const contact = createContact({ name: "Lee Probe", relationshipGoal: "warm_conversation" });
    const run = nurtureRun();
    const factsAfter = async (input: Record<string, unknown>) => {
      await invokeAgentTool("log_interaction", { contactId: contact.id, interactionType: "dm", scope: "shared", ...input });
      const { nextStep } = await invokeAgentTool("get_contact", { contactId: contact.id, runId: run.id }) as {
        nextStep: { lastTouch: unknown; lastInbound: unknown; recentTouches: unknown[] };
      };
      return nextStep;
    };
    for (const direction of ["outbound", "inbound"]) {
      expect(await factsAfter({ direction, proposal: true })).toMatchObject({ lastTouch: null, lastInbound: null, recentTouches: [] });
    }
    expect((await factsAfter({ direction: "outbound" })).lastTouch).not.toBeNull();
  });

  it("is marked in the list, and a wrong form of the mark refuses nothing and counts as none", async () => {
    const contact = createContact({ name: "Lee Probe" });
    const log = (proposal: unknown) => invokeAgentTool("log_interaction", {
      contactId: contact.id, interactionType: "comment", scope: "shared", summary: String(proposal), proposal,
    });
    for (const proposal of [true, false, "yes", 1]) await log(proposal);
    const { interactions } = await invokeAgentTool("list_interactions", { contactId: contact.id }) as {
      interactions: Array<{ summary: string; proposal?: true }>;
    };
    expect(Object.fromEntries(interactions.map((entry) => [entry.summary, entry.proposal])))
      .toEqual({ true: true, false: undefined, yes: undefined, 1: undefined });
  });

  it("is told from a message that was sent", async () => {
    const contact = createContact({ name: "Lee Probe" });
    await invokeAgentTool("log_interaction", {
      contactId: contact.id, interactionType: "dm", direction: "outbound", scope: "shared",
    });
    expect(getContactById(contact.id)!.lastInteractionAt).not.toBeNull();
    expect(getContactRelationshipStrength(contact.id).score).not.toBeNull();
  });
});
