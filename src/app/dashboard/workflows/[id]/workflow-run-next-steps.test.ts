// @vitest-environment happy-dom

/** What a person reads about a nurture run's next steps, and when an open page renders again (#550). */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getProgress } from "@/app/api/workflows/[id]/progress/route";
import { GET as getProposals } from "@/app/api/workflows/[id]/proposals/route";
import { GET as getRun } from "@/app/api/workflows/[id]/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { createContact, deleteContact } from "@/lib/db/queries/contacts";
import { createEngagement } from "@/lib/db/queries/engagements";
import { logInteraction } from "@/lib/db/queries/interactions";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, createWorkflowStep, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { interactions, workflowRuns } from "@/lib/db/schema";
import { seedNurtureProposalFixture } from "@/lib/db/seed-fixtures/nurture-proposals";
import type { WorkflowRunWithSteps } from "@/lib/db/types";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { setTargetRepresentation } from "@/lib/personality/use-cases";
import { buildContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { nurtureNextStepsStamp } from "@/lib/workflows/nurture-next-step";
import { buildNurtureNextStepsView } from "@/lib/workflows/nurture-next-steps-view";
import { listWorkflowRunProposals } from "@/lib/writing/workflow-run-proposals";
import { resetCoreTables } from "@/test/db";
import { dispatchFixtureCapability } from "@/test/dispatch-goal-fixture";
import { installPersonalityBinding, personalityWorkspace } from "@/test/personality-writing-fixture";
import { WorkflowRunLive } from "./workflow-run-live";
import { WorkflowRunNextSteps } from "./workflow-run-next-steps";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);

function nurtureRun(status: "running" | "completed" | "failed" = "running", extra: Record<string, unknown> = {}) {
  return createWorkflowRun({
    workflowType: "agent", status,
    config: JSON.stringify({ ...buildContactNurtureTemplateConfig(), targetPlatform: "linkedin", ...extra }),
  });
}

function markup(runId: string): string {
  return renderToStaticMarkup(createElement(WorkflowRunNextSteps, { view: buildNurtureNextStepsView(getWorkflowRun(runId)!)! }));
}

function text(runId: string): string {
  const container = document.createElement("div");
  container.innerHTML = markup(runId);
  return container.textContent!.replace(/\s+/g, " ");
}

const record = (runId: string, contactId: string, extra: Record<string, unknown>) =>
  invokeAgentTool("record_next_step", { runId, contactId, reason: "They were just written to.", ...extra });

/** As Signals stores an approved reply that it sent on X. */
const sentReply = (contactId: string, workflowRunId: string) => createEngagement({
  contactId, platformAccountId: null, engagementType: "reply", direction: "outbound", content: "Sent.",
  templateId: null, workflowRunId, contentPostId: null, platform: "x", platformEngagementId: null,
  threadId: null, source: "agent", platformData: "{}",
});

beforeEach(() => {
  resetCoreTables();
  router.refresh.mockClear();
});

describe("the next steps on the run page", () => {
  it("show a wait as it was decided, and say that nothing comes back by itself", async () => {
    const contact = createContact({ name: "Lee Probe", relationshipGoal: "connect" });
    const run = nurtureRun();
    logInteraction({ contactId: contact.id, interactionType: "email", direction: "outbound", scope: "shared", platform: "gmail", occurredAt: now() - DAY });
    await record(run.id, contact.id, {
      step: "wait", lookAgainWhen: "They answer.",
      alternatives: [{ step: "private_message", reason: "The email is a day old." }],
      evidence: [{ url: "https://www.linkedin.com/in/lee", note: "No new post." }],
    });
    updateWorkflowRun(run.id, { status: "completed" });
    const shown = text(run.id);
    expect(shown).toContain("Lee ProbeWait and look again");
    expect(shown).toContain("ReasonThey were just written to.");
    expect(shown).toMatch(/Look againFrom \d+ \w+ \d{4}, the end of the waiting time \([\w/+-]+ time\), or when this happens: They answer\. Signals sets no reminder and starts no new run for this\./);
    expect(shown).toMatch(/Last contact from youAn email on Gmail, \d+ \w+ \d{4}/);
    expect(shown).toContain("Answered sinceUnknown. No later answer was recorded as shared or reported by the agent.");
    expect(shown).toContain("ConnectedUnknown");
    expect(shown).toMatch(/Wait after your last message5 days, until \d+ \w+ \d{4}/);
    expect(shown).toContain("Private message: The email is a day old.");
    expect(shown.match(/There is a waiting time of 5 days/g)).toHaveLength(1);
    expect(shown).toMatch(/Ruled out by SignalsContinue the conversation, Public comment, Private message: There is a waiting time of 5 days/);
    expect(shown).toMatch(/Decided\d+ \w+ \d{4}, \d\d:\d\d What stands below was known then\./);
    expect(shown).toContain("Entries are private unless they are saved as shared, also the ones that the agent records after you have sent a message.");
    expect(shown).toContain("Based onhttps://www.linkedin.com/in/lee — No new post.");
    expect(shown).not.toMatch(/fail|error/i);
  });

  it("say when the time zone of a date isn't recorded", async () => {
    const contact = createContact({ name: "Lee Probe", relationshipGoal: "connect" });
    const run = nurtureRun();
    await record(run.id, contact.id, { step: "wait", lookAgainAt: "2027-01-08" });
    expect(text(run.id)).toMatch(/Look againFrom \d+ January 2027 \([\w/+-]+ time\)\. Signals sets no reminder/);
    const older = JSON.parse(getWorkflowRun(run.id)!.result!) as { nurtureDecisions: Array<{ review?: unknown }> };
    delete older.nurtureDecisions[0]!.review;
    db.update(workflowRuns).set({ result: JSON.stringify(older) }).where(eq(workflowRuns.id, run.id)).run();
    expect(text(run.id)).toMatch(/Look againFrom \d+ January 2027 \(time zone not recorded\)\. Signals sets no reminder/);
  });

  it.each([
    ["reply_thread", "posted", "report", "Signals put a short report into the thread that this run was started from."],
    ["run_thread", "posted", "correction", "Signals put a short corrected report into the thread of this run."],
    ["reply_thread", "refused", "report", "Signals couldn't put its report into the thread that this run was started from."],
    ["run_thread", "unknown", "report", "It isn't known whether the report from Signals reached the thread of this run. Signals doesn't send it again."],
  ])("say what became of the report: %s, %s", (thread, state, kind, sentence) => {
    const run = nurtureRun("completed");
    const report = (runStatus: string) => createWorkflowStep({
      workflowRunId: run.id, stepIndex: 1, stepType: "tool_call", status: "completed", tool: "completion_card",
      input: JSON.stringify({ kind, thread, saidWatchdogFailed: false, runStatus }), output: JSON.stringify({ state }), durationMs: 0,
    });
    report("completed");
    expect(text(run.id).endsWith(sentence)).toBe(true);
    report("failed");
    expect(text(run.id).endsWith(state === "refused"
      ? sentence
      : `${sentence} The state of the run has changed since then, and no other report follows.`)).toBe(true);
  });

  it("say it for both threads when the run was started from another one", () => {
    const run = nurtureRun("completed");
    for (const [thread, state] of [["run_thread", "posted"], ["reply_thread", "refused"]]) {
      createWorkflowStep({
        workflowRunId: run.id, stepIndex: 1, stepType: "tool_call", status: "completed", tool: "completion_card", durationMs: 0,
        input: JSON.stringify({ kind: "report", thread, saidWatchdogFailed: false, runStatus: "completed" }), output: JSON.stringify({ state }),
      });
    }
    expect(text(run.id)).toContain("Signals put a short report into the thread of this run. Signals couldn't put its report into the thread that this run was started from.");
  });

  it("say that there was no report, and why when Signals knows it", () => {
    const thread = { rtxWorkspaceSlug: "signals", rtxThreadSlug: "own-thread" };
    const dispatch = (state: string) => ({ ...thread, rtxTerminalLifecycle: {
      version: 1,
      dispatch: {
        generation: 1, attempt: 1, state, startedAt: 1,
        routing: { runId: "r", workspaceSlug: "signals", threadSlug: "own-thread", briefPath: "b", message: "m" },
      },
      cleanup: { requested: false, state: "not_requested", reason: "", attempt: 0 },
    } });
    const failedEarly = "Signals sent no report: the run failed before it was handed to an agent.";
    const noThread = "Signals sent no report: no thread is recorded for this run.";
    const unknown = "No report is recorded for this run.";
    const cases: Array<["running" | "completed" | "failed", Record<string, unknown>, string | null]> = [
      ["running", {}, null],
      ["completed", {}, noThread],
      ["completed", { _replyThread: { workspaceSlug: "signals", threadSlug: "t" } }, unknown],
      ["completed", thread, unknown],
      ["failed", thread, failedEarly],
      ["failed", dispatch("failed"), failedEarly],
      ["failed", dispatch("accepted"), unknown],
      ["failed", { ...thread, rtxRuntimeSessionId: "session" }, unknown],
      ["completed", dispatch("failed"), unknown],
    ];
    for (const [status, config, sentence] of cases) {
      const html = markup(nurtureRun(status, config).id);
      expect(/data-testid="run-report-state">([^<]*)</.exec(html)?.[1] ?? null, JSON.stringify([status, config])).toBe(sentence);
    }
  });

  it("show a contact that was merged since as the one that was kept, with what is on record there", async () => {
    const [merged, kept] = [createContact({ name: "Lee Probe" }), createContact({ name: "Kim Probe" })];
    const run = nurtureRun();
    await record(run.id, merged.id, { step: "public_comment" });
    mergeContacts({ primaryContactId: kept.id, secondaryContactIds: [merged.id] });
    logInteraction({ contactId: kept.id, interactionType: "email", direction: "inbound", scope: "shared", occurredAt: now() });
    logInteraction({ contactId: kept.id, interactionType: "email", direction: "inbound", scope: "local_only", occurredAt: now() });
    const view = buildNurtureNextStepsView(getWorkflowRun(run.id)!)!;
    expect(view.rows).toMatchObject([{ contactId: kept.id, name: "Kim Probe", href: `/dashboard/contacts/${kept.id}` }]);
    expect(view.rows[0]!.sharedEntry).toMatch(/^Shared entries now show an email from this person on .* The decision was made without it\.$/);
    expect(view.rows[0]!.privateEntry).toMatch(/^Your private entries show an email with this person on /);
  });

  it("show one step for two contacts that were merged since: the newest", async () => {
    const [first, second, kept] = [createContact({ name: "Lee Probe" }), createContact({ name: "Lee P." }), createContact({ name: "Kim Probe" })];
    const run = nurtureRun();
    await record(run.id, first.id, { step: "private_message" });
    await record(run.id, second.id, { step: "public_comment" });
    mergeContacts({ primaryContactId: second.id, secondaryContactIds: [first.id] });
    mergeContacts({ primaryContactId: kept.id, secondaryContactIds: [second.id] });
    expect(buildNurtureNextStepsView(getWorkflowRun(run.id)!)!.rows).toMatchObject([
      { contactId: kept.id, name: "Kim Probe", decision: { contactId: second.id, step: "public_comment" } },
    ]);
  });

  it("mark what the agent reported, and show what it wrote as plain text", async () => {
    const contact = createContact({ name: "Lee Probe", relationshipGoal: "warm_conversation" });
    const run = nurtureRun();
    await record(run.id, contact.id, {
      step: "continue_conversation", reason: "<img src=x onerror=alert(1)> [a](https://example.com)",
      observed: [
        { fact: "last_outbound_touch", date: "2026-01-02", basis: "Inbox, my message." },
        { fact: "reply_yes", date: "2026-01-03", basis: "Inbox, their answer." },
        { fact: "conversation_elsewhere", basis: "They named a call." },
      ],
    });
    const html = markup(run.id);
    expect(html).not.toContain("<img");
    expect(html).not.toContain('href="https://example.com"');
    const shown = text(run.id);
    expect(shown).toContain("Last contact from youContact, 2 January 2026 (reported by the agent)");
    expect(shown).toContain("Answered sinceYes (reported by the agent)");
    expect(shown).toContain("They answered, 3 January 2026: Inbox, their answer.");
    expect(shown).toContain("Signals can't hold a draft for this step. It is yours to do, if you agree.");
  });

  it("don't call an old or undated answer an answer to the last message", async () => {
    const contact = createContact({ name: "Lee Probe" });
    const run = nurtureRun();
    logInteraction({ contactId: contact.id, interactionType: "email", direction: "outbound", scope: "shared", occurredAt: now() - DAY });
    await record(run.id, contact.id, { step: "wait", observed: [{ fact: "reply_yes", date: "2026-01-03", basis: "An old mail." }] });
    expect(text(run.id)).toContain("Answered sinceUnknown. No later answer");
    await record(run.id, contact.id, { step: "wait", observed: [{ fact: "reply_yes", basis: "Their mail." }] });
    expect(text(run.id)).toContain("Answered sinceNot clear. An answer was reported without its date.");
  });

  it("say when no decision was recorded: none yet, none at the end, none on another kind of run", () => {
    expect(text(nurtureRun("running").id)).toBe("Next stepNo decision recorded yet.");
    expect(text(nurtureRun("completed").id)).toBe(
      "Next stepNo decision about the next step was recorded for this run.Signals sent no report: no thread is recorded for this run.",
    );
    const other = createWorkflowRun({ workflowType: "agent", status: "completed", config: "{}" });
    expect(buildNurtureNextStepsView(getWorkflowRun(other.id)!)).toBeNull();
  });

  it("stay readable when the contact is gone or a stored entry can't be read", async () => {
    const contact = createContact({ name: "Lee Probe" });
    const run = nurtureRun();
    await record(run.id, contact.id, { step: "public_comment" });
    deleteContact(contact.id);
    expect(text(run.id)).toContain("A contact that is no longer in SignalsPublic comment");
    const broken = createWorkflowRun({ workflowType: "agent", status: "completed", config: run.config, result: JSON.stringify({ nurtureDecisions: [{ step: "wait" }, 3] }) });
    expect(text(broken.id)).toContain("No decision about the next step was recorded");
  });
});

describe("a recent private entry", () => {
  const syncs = [
    { interactionType: "email", source: "sync:gmail", metadata: { sent30d: 1, received30d: 0 } },
    { interactionType: "email", source: "sync:himalaya_mail_activity", metadata: { sent30d: 1, received30d: 0 } },
  ];

  it.each(syncs)("from $source is told to the person, inside the waiting time only", async (entry) => {
    const contact = createContact({ name: "Lee Probe" });
    const run = nurtureRun();
    await record(run.id, contact.id, { step: "public_comment" });
    logInteraction({ ...entry, contactId: contact.id, occurredAt: now() - 6 * DAY });
    expect(text(run.id)).not.toContain("private entries");
    logInteraction({ ...entry, contactId: contact.id, occurredAt: now() - DAY });
    expect(text(run.id)).toMatch(/Your private entries show an email with this person on \d+ \w+ \d{4}\. The agent may not know about it: Signals leaves private entries out of what it tells the agent about the next step\./);
  });

  it("counts an agent's email or call without a direction, and none in the future", async () => {
    for (const interactionType of ["email", "call"]) {
      const contact = createContact({ name: "Lee Probe" });
      const run = nurtureRun();
      await record(run.id, contact.id, { step: "private_message" });
      logInteraction({ contactId: contact.id, interactionType, source: "agent", occurredAt: now() + DAY });
      expect(text(run.id)).not.toContain("private entries");
      await invokeAgentTool("log_interaction", { contactId: contact.id, interactionType, summary: "With Lee." });
      expect(text(run.id)).toContain(`Your private entries show ${interactionType === "email" ? "an email" : "a call"} with this person`);
    }
  });

  it("is not the run's own record of a proposal", async () => {
    const contact = createContact({ name: "Lee Probe" });
    const run = nurtureRun();
    await record(run.id, contact.id, { step: "private_message" });
    await invokeAgentTool("log_interaction", { contactId: contact.id, interactionType: "dm", summary: "Proposed." });
    expect(text(run.id)).not.toContain("private entries");
    await invokeAgentTool("log_interaction", { contactId: contact.id, interactionType: "dm", direction: "outbound" });
    expect(text(run.id)).toContain("Your private entries show a direct message with this person");
  });
});

describe("a shared entry that the decision was made without", () => {
  const entry = (contactId: string, direction: "inbound" | "outbound", at: number, scope: "shared" | "local_only" = "shared") =>
    logInteraction({ contactId, interactionType: "email", direction, scope, occurredAt: at });

  it("is told, with who wrote", async () => {
    for (const [direction, who] of [["outbound", "from you"], ["inbound", "from this person"]] as const) {
      const contact = createContact({ name: "Lee Probe" });
      const run = nurtureRun();
      await record(run.id, contact.id, { step: "private_message" });
      expect(text(run.id)).not.toContain("Shared entries now show");
      entry(contact.id, direction, now());
      expect(text(run.id)).toMatch(new RegExp(`Shared entries now show an email ${who} on \\d+ \\w+ \\d{4}\\. The decision was made without it\\.`));
    }
  });

  it("is told when it was recorded later, and not when the decision knew it or it is long past", async () => {
    const contact = createContact({ name: "Lee Probe" });
    const run = nurtureRun();
    entry(contact.id, "outbound", now() - 3 * DAY);
    await record(run.id, contact.id, { step: "wait" });
    entry(contact.id, "inbound", now() - 90 * DAY);
    expect(text(run.id)).not.toContain("Shared entries now show");
    entry(contact.id, "inbound", now() - 2 * DAY);
    expect(text(run.id)).toContain("Shared entries now show an email from this person");
  });

  it("is told for a new connection and a new follower, and not for a follow of your own", async () => {
    for (const [interactionType, said] of [
      ["connection_accepted", /Shared entries now show that you and this person connected on \d+ \w+ \d{4}\. The decision was made without it\./],
      ["follow", /Shared entries now show a follow from this person on \d+ \w+ \d{4}\. The decision was made without it\./],
    ] as const) {
      const contact = createContact({ name: "Lee Probe" });
      const run = nurtureRun();
      await record(run.id, contact.id, { step: "wait", lookAgainWhen: "They accept." });
      const later = { contactId: contact.id, interactionType, platform: "linkedin" as const, occurredAt: now() };
      logInteraction({ ...later, direction: "inbound" });
      if (interactionType === "follow") logInteraction({ ...later, direction: "outbound", scope: "shared" });
      expect(text(run.id)).not.toMatch(/Shared entries|private entries/);
      logInteraction({ ...later, direction: "inbound", scope: "shared" });
      expect(text(run.id)).toMatch(said);
    }
  });

  it("is not what the run itself sent, but what others sent and what came back", async () => {
    const contact = createContact({ name: "Lee Probe" });
    const [run, other] = [nurtureRun(), nurtureRun()];
    await record(run.id, contact.id, { step: "public_comment" });
    sentReply(contact.id, run.id);
    expect(text(run.id)).not.toContain("Shared entries now show");
    const elsewhere = sentReply(contact.id, other.id);
    expect(text(run.id)).toContain("Shared entries now show a reply from you");
    db.delete(interactions).where(eq(interactions.engagementId, elsewhere.id)).run();
    entry(contact.id, "inbound", now());
    expect(text(run.id)).toContain("Shared entries now show an email from this person");
  });
});

describe("with drafts of the same run", () => {
  let storageDir = "";
  beforeEach(() => {
    resetPersonalityStore();
    storageDir = mkdtempSync(join(tmpdir(), "signals-next-steps-"));
  });
  afterEach(() => rmSync(storageDir, { recursive: true, force: true }));

  it("tells both when the agent waits and writes anyway, and tells no route about a private entry", async () => {
    const authority = await installPersonalityBinding(personalityWorkspace(storageDir));
    const target = registerPlatformTarget({
      connectionId: ensureBrowserConnection({ sessionName: "next-steps" }).id,
      platform: "x", kind: "account", name: "Probe", handle: "@probe", capabilities: ["publish"], source: "test",
    });
    await setTargetRepresentation({
      targetId: target.id, bindingId: authority.binding.id,
      represents: { kind: "self", contactId: authority.self.id },
      evidence: { kind: "ui", route: "/settings/personality" },
    }, authority.dependencies);
    createTemplate({
      name: "Contact Relationship Nurture", templateType: "nurture", status: "active", isSystem: 1,
      config: JSON.stringify(buildContactNurtureTemplateConfig()),
    });
    const fixture = await seedNurtureProposalFixture({
      label: "next-steps", dependencies: { ...authority.dependencies, probeCapability: async () => dispatchFixtureCapability },
    });
    const stored = getWorkflowRun(fixture.workflowRunId)!;
    const run = createWorkflowRun({ id: "run-live", workflowType: "agent", status: "running", config: stored.config });
    const [waiting] = fixture.contactIds;
    await record(run.id, waiting!, { step: "wait", lookAgainWhen: "They answer." });
    updateWorkflowRun(stored.id, { processedItems: 3 });
    // The same decision on the run that holds the drafts.
    db.update(workflowRuns).set({ result: getWorkflowRun(run.id)!.result }).where(eq(workflowRuns.id, stored.id)).run();

    expect(text(stored.id)).toContain("The decision is to wait, and there is a draft for this contact under Proposals.");
    expect(text(stored.id).match(/No decision was recorded for this contact\./g)).toHaveLength(2);
    expect(listWorkflowRunProposals(stored.id).summary.pendingReview).toBe(3);

    // A draft without a decision, and a shared email inside the waiting time.
    const undecided = fixture.contactIds[1]!;
    const shared = logInteraction({ contactId: undecided, interactionType: "email", direction: "outbound", scope: "shared", occurredAt: now() - DAY });
    const view = buildNurtureNextStepsView(getWorkflowRun(stored.id)!)!;
    expect(view.sharedEntries).toEqual({
      [undecided]: expect.stringMatching(/^Shared entries now show an email from you on .*\. That is less than 5 days ago, the waiting time of this run\.$/),
    });
    expect(view.rows.find((row) => row.contactId === undecided)).toMatchObject({ decision: null, sharedEntry: view.sharedEntries[undecided] });
    db.delete(interactions).where(eq(interactions.id, shared.id)).run();

    // No waiting time runs, or the run never had one: nothing is said about it.
    const { config } = getWorkflowRun(stored.id)!;
    const sharedNow = (days: number | undefined, entries: Array<Partial<Parameters<typeof logInteraction>[0]>>) => {
      const rows = entries.map((entry) => logInteraction({
        contactId: undecided, interactionType: "email", direction: "outbound", scope: "shared", occurredAt: now() - DAY, ...entry,
      }));
      updateWorkflowRun(stored.id, { config: JSON.stringify({ ...JSON.parse(config!), waitDaysAfterTouch: days }) });
      const said = buildNurtureNextStepsView(getWorkflowRun(stored.id)!)!.sharedEntries;
      updateWorkflowRun(stored.id, { config });
      for (const row of rows) db.delete(interactions).where(eq(interactions.id, row.id)).run();
      return said;
    };
    expect(sharedNow(5, [{}])).toHaveProperty(undecided);
    expect(sharedNow(undefined, [{}])).toEqual({});
    expect(sharedNow(0, [{}])).toEqual({});
    expect(sharedNow(5, [{ direction: "inbound" }])).toEqual({});
    expect(sharedNow(5, [{ direction: null }])).toEqual({});
    // A newer entry without a direction starts no wait and doesn't hide the one that did.
    expect(sharedNow(5, [{ occurredAt: now() - 2 * DAY }, { interactionType: "call", direction: null }])[undecided])
      .toContain("Shared entries now show an email from you");
    expect(sharedNow(5, [{ occurredAt: now() - 2 * DAY }, { direction: "inbound" }])).toEqual({});
    const own = sentReply(undecided, stored.id);
    expect(sharedNow(5, [])).toEqual({});
    db.delete(interactions).where(eq(interactions.engagementId, own.id)).run();

    const params = { params: Promise.resolve({ id: stored.id }) };
    const request = () => new Request("http://127.0.0.1/api") as never;
    const answers = async () => Promise.all([getRun, getProgress, getProposals].map(async (route) =>
      (await (route as (req: never, ctx: typeof params) => Promise<Response>)(request(), params)).text()));
    const before = await answers();
    for (const contactId of fixture.contactIds) {
      logInteraction({ contactId, interactionType: "email", source: "sync:gmail", occurredAt: now() - DAY });
    }
    expect(await answers()).toEqual(before);
    expect(Object.keys(buildNurtureNextStepsView(getWorkflowRun(stored.id)!)!.privateEntries).sort()).toEqual([...fixture.contactIds].sort());

    // The person approves in the proposal's card, so it stands there, too.
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("fetch", vi.fn(async () => (await getProposals(request(), params))));
    await act(async () => root.render(createElement(WorkflowRunLive, {
      initialRun: getWorkflowRun(stored.id)!, initialAgentThread: { state: "none", threadPath: null },
      initialProposalSummary: listWorkflowRunProposals(stored.id).summary,
      privateEntries: buildNurtureNextStepsView(getWorkflowRun(stored.id)!)!.privateEntries,
    })));
    await vi.waitFor(() => expect(container.querySelectorAll('[data-testid="proposal-private-entry"]')).toHaveLength(3));
    expect(container.querySelector('[data-testid="proposal-private-entry"]')!.textContent)
      .toMatch(/^Your private entries show an email with this person on .*\. The agent may not know about it\.$/);
    expect(container.textContent).toContain("Approve & materialize");
    expect(container.querySelector('[data-testid="proposal-shared-entry"]')).toBeNull();
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
});

describe("a page that is already open", () => {
  it("renders again once for each new decision, and not for every poll", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    const run = nurtureRun();
    const contact = createContact({ name: "Lee Probe" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).endsWith("/progress")
      ? getProgress(new Request("http://127.0.0.1"), { params: Promise.resolve({ id: run.id }) })
      : Response.json({ error: "not here" }, { status: 404 })));
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      const view = buildNurtureNextStepsView(getWorkflowRun(run.id)!)!;
      await act(async () => root.render(createElement(WorkflowRunLive, {
        initialRun: getWorkflowRun(run.id) as WorkflowRunWithSteps,
        initialAgentThread: { state: "none", threadPath: null },
        nextStepsStamp: view.stamp,
      })));
      const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      await poll();
      updateWorkflowRun(run.id, { processedItems: 1 });
      await poll();
      expect(router.refresh).not.toHaveBeenCalled();

      await record(run.id, contact.id, { step: "public_comment" });
      await poll();
      await poll();
      await poll();
      expect(router.refresh).toHaveBeenCalledTimes(1);

      await record(run.id, contact.id, { step: "wait", lookAgainWhen: "They post." });
      await poll();
      await poll();
      expect(router.refresh).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("starts from the state it was rendered with", () => {
    const run = nurtureRun("completed");
    expect(buildNurtureNextStepsView(getWorkflowRun(run.id)!)!.stamp)
      .toBe(nurtureNextStepsStamp({ result: null, drafts: 0, finished: true }));
  });
});
