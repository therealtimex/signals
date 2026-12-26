/** The next step of a nurture run through the agent tools (#550): facts, record, and what keeps it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AgentToolError } from "@/lib/agent-tools/types";
import { createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { createEngagement } from "@/lib/db/queries/engagements";
import { createIdentity } from "@/lib/db/queries/identities";
import { logInteraction, type LogInteractionInput } from "@/lib/db/queries/interactions";
import {
  createWorkflowRun,
  failActiveWorkflowRunIfUnchanged,
  getWorkflowRun,
  updateWorkflowRun,
} from "@/lib/db/queries/workflows";
import { releaseTimedOutWorkflowTerminalRun } from "@/lib/rtx/workflow-run-terminal-watchdog";
import { buildContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { MAX_NURTURE_DECISIONS_PER_RUN, readNurtureDecisions } from "@/lib/workflows/nurture-decisions";
import { buildNurtureNextStepsView } from "@/lib/workflows/nurture-next-steps-view";
import type { RelationshipGoal } from "@/lib/relationship-goals";
import { resetCoreTables } from "@/test/db";

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);

type Step = { step: string; open: boolean; ruledOut?: string; surface: string | null };
type NextStep = { steps: Step[]; reply: string; connection: string; followsUs: string; platform: string | null;
  waitUntil: string | null; lastTouch: { source: string } | null; recentTouches: Array<{ interactionId: string }> };

function person(goal: RelationshipGoal = "mutual_engagement") {
  return createContact({ name: "Lee Probe", relationshipGoal: goal, relationshipGoalStatus: "in_progress" });
}

function nurtureRun(extra: Record<string, unknown> = {}, status: "running" | "completed" | "cancelled" | "failed" = "running") {
  const config = { ...buildContactNurtureTemplateConfig(), targetPlatform: "linkedin", ...extra };
  return createWorkflowRun({ workflowType: "agent", status, startedAt: now() - 60, config: JSON.stringify(config) });
}

async function nextStep(contactId: string, runId: string) {
  return (await invokeAgentTool("get_contact", { contactId, runId }) as { nextStep: NextStep }).nextStep;
}

const openSteps = (state: NextStep) => state.steps.filter((step) => step.open).map((step) => step.step);

async function refusal(input: Record<string, unknown>): Promise<AgentToolError> {
  try {
    await invokeAgentTool("record_next_step", input);
  } catch (error) {
    if (error instanceof AgentToolError) return error;
    throw error;
  }
  throw new Error("record_next_step was not refused");
}

const waitFor = (runId: string, contactId: string, extra: Record<string, unknown> = {}) =>
  invokeAgentTool("record_next_step", {
    runId, contactId, step: "wait", reason: "Nothing new to say yet.", lookAgainWhen: "They post again.", ...extra,
  });

beforeEach(() => resetCoreTables());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("which emails count", () => {
  const cases: Array<[string, Omit<LogInteractionInput, "contactId">, boolean]> = [
    ["logged as shared, from the operator", { interactionType: "email", direction: "outbound", scope: "shared", source: "agent" }, true],
    ["logged as shared, without a direction", { interactionType: "email", scope: "shared", source: "agent" }, false],
    ["logged without a scope", { interactionType: "email", direction: "outbound", source: "agent" }, false],
    // As sync-gmail-metadata.ts and himalaya-mail-scan.ts write them.
    ["found by the Gmail sync", { interactionType: "email", source: "sync:gmail", metadata: { sent30d: 1, received30d: 0 } }, false],
    ["found by the mail scan", { interactionType: "email", source: "sync:himalaya_mail_activity", metadata: { sent30d: 1, received30d: 0 } }, false],
  ];

  it.each(cases)("one %s", async (_name, entry, counts) => {
    const contact = person();
    const run = nurtureRun();
    logInteraction({ ...entry, contactId: contact.id, occurredAt: now() - DAY });
    expect(openSteps(await nextStep(contact.id, run.id)))
      .toEqual(counts ? ["wait"] : ["wait", "public_comment", "private_message"]);
  });

  it("a private one changes no byte of any answer, and only the page speaks of it", async () => {
    const contact = person();
    const run = nurtureRun();
    const read = async () => JSON.stringify(await invokeAgentTool("get_contact", { contactId: contact.id, runId: run.id }));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      const before = await read();
      await waitFor(run.id, contact.id);
      const stored = getWorkflowRun(run.id)!.result;
      expect(buildNurtureNextStepsView(getWorkflowRun(run.id)!)!.rows[0]!.privateEntry).toBeNull();

      for (const [, entry] of cases.slice(2)) {
        logInteraction({ ...entry, contactId: contact.id, occurredAt: now() - DAY });
      }
      expect(await read()).toBe(before);
      await waitFor(run.id, contact.id);
      expect(getWorkflowRun(run.id)!.result).toBe(stored);
      expect(buildNurtureNextStepsView(getWorkflowRun(run.id)!)!.rows[0]!.privateEntry)
        .toMatch(/^Your private entries show an email with this person on \d+ \w+ \d{4}\.$/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the facts", () => {
  it.each([
    ["x", "follow_back", "follow", "already_follows"],
    ["linkedin", "connect", "connection_accepted", "already_connected"],
  ] as const)("on %s know from a shared entry that the goal %s has nothing left to ask", async (platform, goal, type, code) => {
    const contact = person(goal);
    const run = nurtureRun({ targetPlatform: platform });
    logInteraction({ contactId: contact.id, interactionType: type, direction: "inbound", platform, source: "agent" });
    // The private entry itself says nothing. An accepted connection achieves the goal, as before.
    const hidden = await nextStep(contact.id, run.id);
    expect(hidden.steps[2]!.ruledOut).toBe(type === "follow" ? undefined : code);
    logInteraction({ contactId: contact.id, interactionType: type, direction: "inbound", platform, source: "agent", scope: "shared" });
    expect((await nextStep(contact.id, run.id)).steps.slice(2).map((step) => step.ruledOut)).toEqual([code, code]);
  });

  describe("about a request to connect", () => {
    const entry = (contactId: string, interactionType: LogInteractionInput["interactionType"], daysAgo: number) => logInteraction({
      contactId, interactionType, direction: interactionType === "connection_accepted" ? "inbound" : "outbound",
      platform: "linkedin", source: "agent", scope: "shared", occurredAt: now() - daysAgo * DAY,
    });
    const syncedRequest = (contactId: string, daysAgo: number) => createEngagement({
      contactId, platformAccountId: null, engagementType: "connection_request", direction: "outbound", content: null,
      templateId: null, workflowRunId: null, contentPostId: null, platform: "linkedin", platformEngagementId: null,
      threadId: null, source: "sync:linkedin", platformData: "{}",
      ...{ createdAt: now() - daysAgo * DAY }, // stored, though the input type leaves it out
    });
    const messageAfter = (runId: string, contactId: string, observed: unknown[]) =>
      ({ runId, contactId, step: "private_message", reason: "Say hello.", observed });

    it("keep the wait after an introduction to a connected contact", async () => {
      const contact = person();
      const run = nurtureRun();
      entry(contact.id, "connection_accepted", 400);
      entry(contact.id, "intro", 1);
      const state = await nextStep(contact.id, run.id);
      expect(state).toMatchObject({ connection: "connected", reply: "unknown" });
      expect(openSteps(state)).toEqual(["wait"]);
      expect(state.recentTouches[0]).not.toHaveProperty("synced");
      expect((await refusal(messageAfter(run.id, contact.id, []))).details).toMatchObject({ code: "waiting_time" });
    });

    it("end the wait when a synced request was accepted, and not before", async () => {
      const contact = person();
      const run = nurtureRun();
      syncedRequest(contact.id, 2);
      const waiting = await nextStep(contact.id, run.id);
      expect(waiting.recentTouches[0]).toMatchObject({ type: "intro" });
      expect(openSteps(waiting)).toEqual(["wait"]);
      entry(contact.id, "connection_accepted", 1);
      expect(openSteps(await nextStep(contact.id, run.id))).toContain("private_message");
    });

    it("keep the wait when the connection on record is older, until a newer one is", async () => {
      for (const request of [syncedRequest, (id: string, daysAgo: number) => entry(id, "connection_request", daysAgo)]) {
        const contact = person();
        const run = nurtureRun();
        entry(contact.id, "connection_accepted", 400);
        request(contact.id, 2);
        expect(openSteps(await nextStep(contact.id, run.id))).toEqual(["wait"]);
        entry(contact.id, "connection_accepted", 1);
        expect(openSteps(await nextStep(contact.id, run.id))).toContain("private_message");
      }
    });

    it("keep the wait when the reported connection is older", async () => {
      const contact = person();
      const run = nurtureRun();
      entry(contact.id, "connection_request", 1);
      const connected = (date?: string) => messageAfter(run.id, contact.id, [{ fact: "connected", date, basis: "Their profile." }]);
      expect((await refusal(connected("2025-01-01"))).details).toMatchObject({ code: "waiting_time" });
      await expect(invokeAgentTool("record_next_step", connected())).resolves.toMatchObject({ recorded: true });
    });
  });

  it("know an imported LinkedIn connection, unless it is private", async () => {
    const owner = createContact({ name: "Owner", isSelf: true });
    const edge = (contactId: string, scope: "shared" | "local_only") => upsertGraphEdge({
      srcType: "contact", srcId: owner.id, dstType: "contact", dstId: contactId, edgeType: "connected_to", source: "test", scope,
    });
    const run = nurtureRun();
    const [shared, hidden] = [person(), person()];
    edge(shared.id, "shared");
    edge(hidden.id, "local_only");
    expect((await nextStep(shared.id, run.id)).connection).toBe("connected");
    expect((await nextStep(hidden.id, run.id)).connection).toBe("unknown");
  });

  it("use the dispatched goal, the operator's days and the enabled surfaces", async () => {
    const contact = person("connect");
    const config = buildContactNurtureTemplateConfig({ waitDaysAfterTouch: 1 });
    (config.writingIntent as { surfaces: string[] }).surfaces = ["linkedin/comment"];
    const run = nurtureRun({ ...config, targetContactId: contact.id, relationshipGoal: "partnership" });
    logInteraction({ contactId: contact.id, interactionType: "email", direction: "outbound", scope: "shared", occurredAt: now() - 2 * DAY });
    const state = await nextStep(contact.id, run.id);
    expect(state).toMatchObject({ relationshipGoal: "partnership", waitDaysAfterTouch: 1, waitUntil: null });
    expect(state.steps.map((step) => step.ruledOut ?? step.surface)).toEqual([null, "no_conversation", "linkedin/comment", "no_surface"]);
  });

  it("take the platform from the contact when the run has none, or from the agent", async () => {
    const contact = person();
    const run = nurtureRun({ targetPlatform: undefined });
    expect((await nextStep(contact.id, run.id)).steps[2]!.ruledOut).toBe("platform_unknown");
    const recorded = await invokeAgentTool("record_next_step", {
      runId: run.id, contactId: contact.id, step: "public_comment", reason: "A new post.", platform: "facebook",
    });
    expect(recorded).toMatchObject({ surface: "facebook/comment" });
    createIdentity({ contactId: contact.id, platform: "x", platformUserId: "lee", platformHandle: "lee" });
    expect((await nextStep(contact.id, run.id)).platform).toBe("x");
  });

  it("take the run's own platform, and else the contact's main account", async () => {
    const contact = person();
    const chosen = { runId: nurtureRun().id, contactId: contact.id, step: "public_comment", reason: "A new post.", platform: "x" };
    expect(await invokeAgentTool("record_next_step", chosen)).toMatchObject({ surface: "linkedin/comment" });
    createIdentity({ contactId: contact.id, platform: "x", platformUserId: "lee", platformHandle: "lee", isPrimary: 0 });
    createIdentity({ contactId: contact.id, platform: "linkedin", platformUserId: "lee-in", platformHandle: "lee-in", isPrimary: 1 });
    expect((await nextStep(contact.id, nurtureRun({ targetPlatform: undefined }).id)).platform).toBe("linkedin");
  });

  it("leave out an entry in the future", async () => {
    const contact = person();
    const run = nurtureRun();
    logInteraction({ contactId: contact.id, interactionType: "meeting", direction: "outbound", scope: "shared", occurredAt: now() + DAY });
    expect(await nextStep(contact.id, run.id)).toMatchObject({ lastTouch: null, recentTouches: [] });
  });

  it("don't count a sent message as the prompts have it recorded: private, so only the page tells", async () => {
    const contact = person();
    await invokeAgentTool("log_interaction", {
      contactId: contact.id, interactionType: "message", direction: "outbound", platform: "linkedin",
      url: "https://www.linkedin.com/in/lee", summary: "The sent text",
    });
    const run = nurtureRun();
    expect(openSteps(await nextStep(contact.id, run.id))).toContain("private_message");
    await waitFor(run.id, contact.id);
    expect(buildNurtureNextStepsView(getWorkflowRun(run.id)!)!.rows[0]).toMatchObject({
      privateEntry: expect.stringMatching(/^Your private entries show a message with this person on /), sharedEntry: null,
    });
  });

  it("are not added for any other call", async () => {
    const contact = person();
    const other = createWorkflowRun({ workflowType: "agent", status: "running", config: "{}" });
    const plain = JSON.stringify(await invokeAgentTool("get_contact", { contactId: contact.id }));
    for (const runId of ["no-such-run", other.id, "", 7, null, { id: 1 }]) {
      expect(JSON.stringify(await invokeAgentTool("get_contact", { contactId: contact.id, runId }))).toBe(plain);
    }
  });
});

describe("record_next_step", () => {
  it("stores the step with its reason, the others, the evidence and when to look again", async () => {
    const contact = person();
    const run = nurtureRun();
    const email = logInteraction({ contactId: contact.id, interactionType: "email", direction: "outbound", scope: "shared", platform: "gmail", occurredAt: now() - DAY });
    const answer = await invokeAgentTool("record_next_step", {
      runId: run.id, contactId: contact.id, step: "wait", reason: "  I wrote yesterday.  ",
      alternatives: [{ step: "public_comment", reason: "There is a new post." }, { step: "wait", reason: "The chosen one." }],
      evidence: [{ interactionId: email.id }, { url: "https://www.linkedin.com/in/lee", note: "No new post." }],
    });
    expect(answer).toMatchObject({ recorded: true, step: "wait", surface: null, lookAgainAt: new Date((email.occurredAt + 5 * DAY) * 1000).toISOString() });

    const [decision] = readNurtureDecisions(getWorkflowRun(run.id)!.result);
    expect(decision).toMatchObject({
      contactId: contact.id, step: "wait", reason: "I wrote yesterday.",
      alternatives: [{ step: "public_comment", reason: "There is a new post." }],
      ruledOut: [
        { step: "continue_conversation", code: "waiting_time" },
        { step: "public_comment", code: "waiting_time" },
        { step: "private_message", code: "waiting_time" },
      ],
      evidence: [
        { kind: "interaction", interactionId: email.id, type: "email", direction: "outbound", platform: "gmail" },
        { kind: "url", url: "https://www.linkedin.com/in/lee", note: "No new post." },
      ],
      facts: { platform: "linkedin", goal: "mutual_engagement", waitDays: 5, reply: "unknown", lastTouch: { type: "email", source: "record" } },
      lookAgainAt: email.occurredAt + 5 * DAY, lookAgainWhen: null,
    });
  });

  it("refuses a step that is ruled out and names the open ones", async () => {
    const contact = person();
    const run = nurtureRun();
    logInteraction({ contactId: contact.id, interactionType: "email", direction: "outbound", scope: "shared", occurredAt: now() - DAY });
    const error = await refusal({ runId: run.id, contactId: contact.id, step: "private_message", reason: "Try LinkedIn instead." });
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toMatch(/^private_message is ruled out\. There is a waiting time of 5 days .* Open now: wait\.$/);
    expect(error.details).toMatchObject({ reason: "step_ruled_out", code: "waiting_time" });
    expect(readNurtureDecisions(getWorkflowRun(run.id)!.result)).toEqual([]);
  });

  it("checks the steps again with what the agent reports", async () => {
    const contact = person();
    const run = nurtureRun();
    const seen = { observed: [{ fact: "last_outbound_touch", date: new Date((now() - DAY) * 1000).toISOString(), basis: "My message in the LinkedIn inbox." }] };
    expect((await refusal({ runId: run.id, contactId: contact.id, step: "public_comment", reason: "New post.", ...seen })).message)
      .toContain("Open now: wait.");
    await invokeAgentTool("record_next_step", { runId: run.id, contactId: contact.id, step: "wait", reason: "I wrote yesterday.", ...seen });
    expect(readNurtureDecisions(getWorkflowRun(run.id)!.result)[0]).toMatchObject({
      observed: [{ fact: "last_outbound_touch", basis: "My message in the LinkedIn inbox." }],
      facts: { lastTouch: { source: "agent", type: null } },
    });
  });

  const day = (at: Date) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

  it("reads a day as the whole day, and needs the time when both wrote on it", async () => {
    const contact = person();
    const run = nurtureRun({ waitDaysAfterTouch: 1 });
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const base = { runId: run.id, contactId: contact.id, step: "private_message", reason: "Go on." };
    const sent = (date: string) => ({ ...base, observed: [{ fact: "last_outbound_touch", date, basis: "Inbox." }] });
    expect((await refusal(sent(day(yesterday)))).details).toMatchObject({ code: "waiting_time" });

    yesterday.setHours(10, 0, 0, 0);
    logInteraction({ contactId: contact.id, interactionType: "email", direction: "inbound", scope: "shared", occurredAt: yesterday.getTime() / 1000 });
    expect((await refusal(sent(day(yesterday)))).message).toContain("Who wrote last isn't clear without the time of both.");
    // Written before their email, and their email answers it.
    await expect(invokeAgentTool("record_next_step", sent(`${day(yesterday)}T09:00`))).resolves.toMatchObject({ nextStep: { reply: "yes" } });
  });

  it("refuses a merged contact and names the one that was kept", async () => {
    const [kept, merged] = [person(), person()];
    const run = nurtureRun();
    mergeContacts({ primaryContactId: kept.id, secondaryContactIds: [merged.id] });
    const error = await refusal({ runId: run.id, contactId: merged.id, step: "wait", reason: "x", lookAgainWhen: "y" });
    expect(error).toMatchObject({ code: "NOT_FOUND", details: { mergedIntoContactId: kept.id } });
    expect(error.message).toContain(`record the step for ${kept.id} instead`);
    await expect(waitFor(run.id, kept.id)).resolves.toMatchObject({ recorded: true });
  });

  it("accepts a decision for another contact than the one the run was started for", async () => {
    const run = nurtureRun({ targetContactId: person().id });
    await expect(waitFor(run.id, person().id)).resolves.toMatchObject({ recorded: true });
  });

  it("keeps the last of two decisions for one contact, and each of two contacts", async () => {
    const run = nurtureRun();
    const [first, second] = [person(), person()];
    await Promise.all([waitFor(run.id, first.id), waitFor(run.id, second.id)]);
    await invokeAgentTool("record_next_step", { runId: run.id, contactId: first.id, step: "public_comment", reason: "They just posted." });
    expect(readNurtureDecisions(getWorkflowRun(run.id)!.result).map(({ contactId, step }) => [contactId, step]))
      .toEqual([[second.id, "wait"], [first.id, "public_comment"]]);
  });

  it("says the same about an entry that is missing, private or another person's", async () => {
    const run = nurtureRun();
    const [contact, other] = [person(), person()];
    const hidden = logInteraction({ contactId: contact.id, interactionType: "email", direction: "outbound" });
    const foreign = logInteraction({ contactId: other.id, interactionType: "email", direction: "outbound", scope: "shared" });
    const messages = await Promise.all(["nothing", hidden.id, foreign.id].map(async (interactionId) =>
      (await refusal({ runId: run.id, contactId: contact.id, step: "public_comment", reason: "x", evidence: [{ interactionId }] }))
        .message.replace(interactionId, "ID")));
    expect(new Set(messages).size).toBe(1);
  });

  it("needs a run of this kind that is still open, and a contact", async () => {
    const contact = person();
    const base = { contactId: contact.id, step: "wait", reason: "x", lookAgainWhen: "y" };
    const other = createWorkflowRun({ workflowType: "agent", status: "running", config: "{}" });
    expect((await refusal({ ...base, runId: "none" })).code).toBe("NOT_FOUND");
    expect((await refusal({ ...base, runId: other.id })).code).toBe("VALIDATION_ERROR");
    for (const status of ["completed", "cancelled"] as const) {
      expect((await refusal({ ...base, runId: nurtureRun({}, status).id })).code).toBe("CONFLICT");
    }
    expect((await refusal({ ...base, contactId: "none", runId: nurtureRun().id })).code).toBe("NOT_FOUND");
    // An agent may come back after Signals gave its run up.
    await expect(waitFor(nurtureRun({}, "failed").id, contact.id)).resolves.toMatchObject({ recorded: true });
  });

  it.each([
    ["no reason", { reason: "   " }],
    ["a long reason", { reason: "x".repeat(1_001) }],
    ["too many references", { evidence: Array.from({ length: 11 }, () => ({ url: "https://example.com" })) }],
    ["a reference to nothing", { evidence: [{ note: "Somewhere." }] }],
    ["a script link", { evidence: [{ url: "javascript:alert(1)" }] }],
    ["a report without a basis", { observed: [{ fact: "reply_yes" }] }],
    ["a last message without its date", { observed: [{ fact: "last_outbound_touch", basis: "Inbox." }] }],
    ["a report from the future", { observed: [{ fact: "last_outbound_touch", date: "2999-01-01", basis: "Inbox." }] }],
    ...["2026-02-31", "2026-02-31T10:00", "Dec 24", "last Monday 3", "24/12/2026", "2999", "2999-01-01 10:00"]
      .map((lookAgainAt) => [`the date ${lookAgainAt}`, { lookAgainAt }] as [string, Record<string, unknown>]),
    ["a date in the past", { lookAgainAt: "2020-01-01" }],
    ["waiting for nothing", { lookAgainWhen: undefined }],
  ])("refuses %s", async (_name, extra) => {
    const run = nurtureRun();
    const error = await refusal({ runId: run.id, contactId: person().id, step: "wait", reason: "x", lookAgainWhen: "y", ...extra });
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(getWorkflowRun(run.id)!.result ?? "{}").not.toContain("nurtureDecisions");
  });

  it("holds a bounded number of decisions", async () => {
    const run = nurtureRun();
    await waitFor(run.id, person().id);
    const [decision] = readNurtureDecisions(getWorkflowRun(run.id)!.result);
    const full = createWorkflowRun({
      workflowType: "agent", status: "running", config: run.config,
      result: JSON.stringify({ nurtureDecisions: Array.from({ length: MAX_NURTURE_DECISIONS_PER_RUN }, (_, i) => ({ ...decision, contactId: `c${i}` })) }),
    });
    expect((await refusal({ runId: full.id, contactId: person().id, step: "wait", reason: "x", lookAgainWhen: "y" })).code).toBe("CONFLICT");
  });
});

describe("the stored decision", () => {
  const forged = [{ contactId: "forged", step: "private_message" }];
  const stored = (runId: string) => readNurtureDecisions(getWorkflowRun(runId)!.result).map((entry) => entry.step);

  it.each(["completed", "failed"] as const)("outlives complete_workflow_run with %s, twice, whatever the agent sends", async (status) => {
    const run = nurtureRun();
    await waitFor(run.id, person().id);
    for (const result of [{ nurtureDecisions: forged }, { nurtureDecisions: null, fieldsUpdated: [] }]) {
      await invokeAgentTool("complete_workflow_run", { runId: run.id, status, summary: "Done.", result });
      expect(getWorkflowRun(run.id)).toMatchObject({ status });
      expect(JSON.parse(getWorkflowRun(run.id)!.result!)).toMatchObject({ summary: "Done." });
      expect(stored(run.id)).toEqual(["wait"]);
    }
  });

  it("can't be made up in complete_workflow_run, which still accepts the call", async () => {
    const run = nurtureRun();
    await invokeAgentTool("complete_workflow_run", { runId: run.id, status: "completed", result: { nurtureDecisions: forged } });
    expect(getWorkflowRun(run.id)!.status).toBe("completed");
    expect(getWorkflowRun(run.id)!.result).not.toContain("nurtureDecisions");
  });

  it("outlives a cancelled run and a result written without it", async () => {
    const run = nurtureRun();
    await waitFor(run.id, person().id);
    updateWorkflowRun(run.id, { result: JSON.stringify({ summary: "Progress \u201cone\u201d", list: [1.5, null] }) });
    expect(JSON.parse(getWorkflowRun(run.id)!.result!)).toMatchObject({ summary: "Progress \u201cone\u201d", list: [1.5, null] });
    updateWorkflowRun(run.id, { status: "cancelled", result: null });
    expect(stored(run.id)).toEqual(["wait"]);
  });

  it("outlives the time limit of the run", async () => {
    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:39001");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "none" }, { status: 500 })));
    const run = createWorkflowRun({
      workflowType: "agent", status: "running", startedAt: now() - 8 * 3600,
      config: JSON.stringify({ ...buildContactNurtureTemplateConfig(), targetPlatform: "linkedin", rtxRuntimeSessionId: "cli-agent:gone" }),
    });
    await waitFor(run.id, person().id);
    await expect(releaseTimedOutWorkflowTerminalRun(run.id)).resolves.toMatchObject({ released: true });
    vi.unstubAllGlobals();
    expect(getWorkflowRun(run.id)!.status).toBe("failed");
    expect(JSON.parse(getWorkflowRun(run.id)!.result!)).toMatchObject({ timedOut: true });
    expect(stored(run.id)).toEqual(["wait"]);
  });

  it("outlives a timeout that read the run in the same second, just before it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      const run = nurtureRun();
      updateWorkflowRun(run.id, { processedItems: 1 });
      const read = getWorkflowRun(run.id)!;
      await waitFor(run.id, person().id);
      expect(getWorkflowRun(run.id)!.updatedAt).toBe(read.updatedAt);
      failActiveWorkflowRunIfUnchanged(run.id, read.updatedAt, { completedAt: now(), errors: "[]", result: JSON.stringify({ timedOut: true }) });
      expect(getWorkflowRun(run.id)!.status).toBe("failed");
      expect(stored(run.id)).toEqual(["wait"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves every other run's result as it was written", () => {
    const run = createWorkflowRun({ workflowType: "sync", status: "running" });
    for (const result of ['{"b":1,"a":{"x":[1.0,"é"]}}', "[]", null, '{"added":2}']) {
      updateWorkflowRun(run.id, { result });
      expect(getWorkflowRun(run.id)!.result).toBe(result);
    }
  });
});

describe("the task of a dispatch that decides to wait", () => {
  it("is done, and the goal keeps its status", async () => {
    const contact = person();
    const task = await invokeAgentTool("create_task", { title: "Nurture Lee", relatedContactId: contact.id }) as { id: string };
    const run = nurtureRun({
      targetContactId: contact.id, taskId: task.id,
      _goalTacticDispatch: { contactId: contact.id, taskId: task.id, goal: "mutual_engagement", goalSet: false },
    });
    await waitFor(run.id, contact.id);
    await invokeAgentTool("update_task", { taskId: task.id, runId: run.id, status: "done" });
    await invokeAgentTool("complete_workflow_run", { runId: run.id, status: "completed", successItems: 1, summary: "Waiting." });
    expect(getWorkflowRun(run.id)).toMatchObject({ status: "completed", successItems: 1, errorItems: 0 });
    expect(await invokeAgentTool("get_contact", { contactId: contact.id })).toMatchObject({ relationshipGoalStatus: "in_progress" });
  });
});
