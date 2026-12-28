/** The whole text of a nurture run's report (#553), one case each. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db, sqlite } from "@/lib/db/client";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createContentItem } from "@/lib/db/queries/content";
import { logInteraction } from "@/lib/db/queries/interactions";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { contacts, contentItems, contentPosts, interactions, launches, platformAccounts, variants, workflowRuns } from "@/lib/db/schema";
import { seedNurtureProposalFixture } from "@/lib/db/seed-fixtures/nurture-proposals";
import { projectOwnerConnectedTo } from "@/lib/graph/relationship-edges";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { setTargetRepresentation } from "@/lib/personality/use-cases";
import { buildNurtureCompletionCard } from "@/lib/workflows/nurture-completion-card";
import { buildContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { formatNurtureDate } from "@/lib/workflows/nurture-next-step";
import { buildNurtureNextStepsView } from "@/lib/workflows/nurture-next-steps-view";
import { resolveProposalDelivery } from "@/lib/writing/proposal-state";
import { listWorkflowRunProposals } from "@/lib/writing/workflow-run-proposals";
import { resetCoreTables } from "@/test/db";
import { dispatchFixtureCapability } from "@/test/dispatch-goal-fixture";
import { installPersonalityBinding, personalityWorkspace } from "@/test/personality-writing-fixture";

// No RealTimeX here: the workspace is the one of the fixture.
const personality = vi.hoisted(() => ({ workspace: undefined as unknown }));
vi.mock("@/lib/personality/workspace", async (original) => ({
  ...await original<typeof import("@/lib/personality/workspace")>(),
  resolvePersonalityWorkspace: async () => personality.workspace,
}));

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function nurtureRun(id: string) {
  return createWorkflowRun({
    id, workflowType: "agent", status: "running",
    config: JSON.stringify({ ...buildContactNurtureTemplateConfig(), targetPlatform: "linkedin" }),
  });
}
const contactNamed = (name: string) => createContact({ name, relationshipGoal: "warm_conversation" });
const record = (runId: string, contactId: string, extra: Record<string, unknown>) =>
  invokeAgentTool("record_next_step", { runId, contactId, reason: "Lee Probe told me about a budget.", ...extra });
const email = (contactId: string, daysAgo: number, extra: Partial<Parameters<typeof logInteraction>[0]> = {}) =>
  logInteraction({
    contactId, interactionType: "email", direction: "outbound", scope: "shared", occurredAt: now() - daysAgo * DAY, ...extra,
  });

function cardOf(runId: string, status: "completed" | "failed" = "completed", result: Record<string, unknown> = {}) {
  const stored = JSON.parse(getWorkflowRun(runId)!.result ?? "{}") as Record<string, unknown>;
  updateWorkflowRun(runId, { status, result: JSON.stringify({ ...stored, ...result }) });
  return buildNurtureCompletionCard(getWorkflowRun(runId)!);
}
const reopen = (runId: string) =>
  db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, runId)).run();
const lineOf = (card: string, start: string) => card.split("\n").filter((line) => line.startsWith(start));

beforeEach(() => resetCoreTables());

describe("the report of a nurture run", () => {
  it("reads as one text when the run only waits", async () => {
    const contact = contactNamed("Lee Probe");
    const run = nurtureRun("run-wait");
    const touch = email(contact.id, 1);
    await record(run.id, contact.id, { step: "wait", lookAgainWhen: "Lee Probe answers." });
    expect(cardOf(run.id)).toBe([
      "**Contact Relationship Nurture: report**",
      "This is a report from Signals. It asks for nothing.",
      "",
      "Run `run-wait`: **completed**. That is the state of the run. It doesn't mean that a message was sent.",
      "",
      "Next steps, one per contact: 1",
      `- Wait and look again. Based on: an email from your side, ${formatNurtureDate(touch.occurredAt)}. Look again from ${formatNurtureDate(touch.occurredAt + 5 * DAY)}, the end of the waiting time (${zone} time), or after an event that the run page names.`,
      "Signals sets no reminder and starts no new run for this.",
      "",
      "Proposals: none.",
      "",
      "Details are in Signals under `/dashboard/workflows/run-wait`. This report never says anything about private entries, whether there are any or not.",
    ].join("\n"));
  });

  it("is the same with and without a private entry", async () => {
    const cards: string[] = [];
    for (const withPrivate of [false, true]) {
      resetCoreTables();
      const contact = contactNamed("Lee Probe");
      const run = nurtureRun("run-same");
      if (withPrivate) email(contact.id, 1, { scope: "local_only" });
      await record(run.id, contact.id, { step: "private_message" });
      cards.push(cardOf(run.id));
    }
    expect(cards[1]).toBe(cards[0]);
    expect(cards[0]).toContain("- Private message. Based on: see the run page.");
  });

  // Each of these also writes to a second place: the goal, the last contact, the relationship, or a connection.
  const PRIVATE_RECORDS: Record<string, (contactId: string) => unknown> = {
    "an accepted connection": (contactId) => email(contactId, 0, { interactionType: "connection_accepted", direction: "inbound", scope: "local_only" }),
    "a connection seen by a sync": (contactId) => projectOwnerConnectedTo(contactId, "sync:linkedin", "local_only"),
    "a reply": (contactId) => email(contactId, 0, { interactionType: "reply", direction: "inbound", scope: "local_only", isMeaningful: true }),
    "a message from the person": (contactId) => email(contactId, 0, { interactionType: "dm", direction: "inbound", scope: "local_only", isMeaningful: true }),
    "a message to the person": (contactId) => email(contactId, 0, { interactionType: "dm", scope: "local_only", isMeaningful: true }),
    "a meeting": (contactId) => email(contactId, 0, { interactionType: "meeting", direction: "mutual", scope: "local_only", isMeaningful: true }),
    "a new follow": (contactId) => email(contactId, 0, { interactionType: "follow", direction: "inbound", scope: "local_only", platform: "linkedin" }),
    "a connection request": (contactId) => email(contactId, 0, { interactionType: "connection_request", scope: "local_only", platform: "linkedin" }),
  };
  it.each(Object.entries(PRIVATE_RECORDS).flatMap(([name, log]) =>
    (["connect", "follow_back"] as const).map((goal) => [name, goal, log] as const)))(
    "and what the agent is told are the same with and without %s on record as private, goal %s", async (_name, goal, log) => {
      const at = now() - DAY;
      const told: string[] = [];
      for (const withPrivate of [false, true]) {
        resetCoreTables();
        updateContact(createContact({ name: "Olga Owner" }).id, { isSelf: true });
        const contact = createContact({ name: "Lee Probe", relationshipGoal: goal, relationshipGoalStatus: "in_progress" });
        const run = nurtureRun("run-pair");
        logInteraction({
          contactId: contact.id, interactionType: "connection_request", direction: "outbound", scope: "shared",
          platform: "linkedin", occurredAt: at,
        });
        if (withPrivate) log(contact.id);
        const { nextStep } = await invokeAgentTool("get_contact", { contactId: contact.id, runId: run.id }) as { nextStep: Record<string, unknown> };
        await record(run.id, contact.id, { step: "wait", lookAgainWhen: "Lee Probe answers." });
        if (withPrivate) log(contact.id);
        told.push(`${JSON.stringify(nextStep).replace(/"interactionId":"[^"]+"/g, "")}\n${cardOf(run.id)}`);
      }
      expect(told[1]).toBe(told[0]);
      expect(told[0]).toContain(`Look again from ${formatNurtureDate(at + 5 * DAY)}, the end of the waiting time`);
    });

  it("counts a connection that a shared entry or connection shows, or that was marked by hand", async () => {
    const connectionOf = async (prove: (contactId: string) => unknown) => {
      resetCoreTables();
      updateContact(createContact({ name: "Olga Owner" }).id, { isSelf: true });
      const contact = createContact({ name: "Lee Probe", relationshipGoal: "connect", relationshipGoalStatus: "in_progress" });
      const run = nurtureRun("run-proof");
      await prove(contact.id);
      const { nextStep } = await invokeAgentTool("get_contact", { contactId: contact.id, runId: run.id }) as { nextStep: { connection: string } };
      return nextStep.connection;
    };
    const mark = (contactId: string) => updateContact(contactId, { relationshipGoalStatus: "achieved" });
    const accepted = (contactId: string, scope: "shared" | "local_only") =>
      email(contactId, 0, { interactionType: "connection_accepted", direction: "inbound", scope });
    const markedAt = (contactId: string, at: number) =>
      db.update(contacts).set({ relationshipGoalUpdatedAt: at }).where(eq(contacts.id, contactId)).run();
    expect(await connectionOf(() => undefined)).toBe("unknown");
    expect(await connectionOf(mark)).toBe("connected");
    expect(await connectionOf((id) => accepted(id, "shared"))).toBe("connected");
    expect(await connectionOf((id) => projectOwnerConnectedTo(id, "sync:linkedin"))).toBe("connected");
    expect(await connectionOf((id) => { accepted(id, "local_only"); accepted(id, "shared"); })).toBe("connected");
    // Marked by hand before a private record came, or after it.
    for (const at of [now() - DAY, now() + DAY]) {
      expect(await connectionOf((id) => { mark(id); accepted(id, "local_only"); markedAt(id, at); })).toBe("connected");
      expect(await connectionOf((id) => { projectOwnerConnectedTo(id, "sync:linkedin", "local_only"); markedAt(id, at); })).toBe("connected");
    }
    // A private record of the same second, or of the one before it, may have achieved the goal. A later one or a proposal can't.
    const recordedAt = (contactId: string, at: number, proposal = false) => {
      mark(contactId);
      const entry = email(contactId, 0, { interactionType: "connection_accepted", direction: "inbound", scope: "local_only", proposal });
      db.update(interactions).set({ createdAt: at }).where(eq(interactions.id, entry.id)).run();
      markedAt(contactId, 1_900_000_000);
    };
    for (const [offset, expected] of [[-2, "connected"], [-1, "unknown"], [0, "unknown"], [1, "connected"]] as const) {
      expect(await connectionOf((id) => recordedAt(id, 1_900_000_000 + offset)), `entry at ${offset}`).toBe(expected);
    }
    expect(await connectionOf((id) => recordedAt(id, 1_900_000_000, true))).toBe("connected");
    const byHand = createContact({ name: "Kim Probe", relationshipGoal: "connect", relationshipGoalStatus: "achieved" });
    accepted(byHand.id, "local_only");
    const { nextStep } = await invokeAgentTool("get_contact", { contactId: byHand.id, runId: "run-proof" }) as { nextStep: { connection: string } };
    expect(nextStep.connection).toBe("connected");
  });

  it("doesn't count a private accepted connection that had to wait for another writer", async () => {
    updateContact(createContact({ name: "Olga Owner" }).id, { isSelf: true });
    const contact = createContact({ name: "Lee Probe", relationshipGoal: "connect", relationshipGoalStatus: "in_progress" });
    const run = nurtureRun("run-lock");
    const writer = spawn(process.execPath, ["-e", `
      const other = new (require("better-sqlite3"))(process.argv[1]);
      other.exec("BEGIN IMMEDIATE");
      process.stdout.write("locked");
      setTimeout(() => { other.exec("COMMIT"); other.close(); }, 2500);
    `, sqlite.name], { stdio: ["ignore", "pipe", "inherit"] });
    const closed = once(writer, "close");
    await once(writer.stdout, "data");
    const start = Date.now();
    const entry = email(contact.id, 0, { interactionType: "connection_accepted", direction: "inbound", scope: "local_only" });
    expect(Date.now() - start).toBeGreaterThan(2000);
    expect((await closed)[0]).toBe(0);
    // The entry has the time at which it was stored, not the one before the wait.
    expect(entry.createdAt * 1000).toBeGreaterThan(start + 1000);
    expect(getContactById(contact.id)).toMatchObject({ relationshipGoalStatus: "achieved", relationshipGoalUpdatedAt: entry.createdAt });
    const { nextStep } = await invokeAgentTool("get_contact", { contactId: contact.id, runId: run.id }) as { nextStep: { connection: string } };
    expect(nextStep.connection).toBe("unknown");
  });

  it("names no date that was counted from a day only the agent reported", async () => {
    const contact = contactNamed("Lee Probe");
    const run = nurtureRun("run-reported");
    const observed = [{ fact: "last_outbound_touch", date: new Date((now() - DAY) * 1000).toISOString(), basis: "Inbox." }];
    const hidden = "- Wait and look again. Based on: see the run page. Look again on the date that the run page names.";
    await record(run.id, contact.id, { step: "wait", observed });
    expect(cardOf(run.id)).toContain(hidden);
    reopen(run.id);
    email(contact.id, 3);
    await record(run.id, contact.id, { step: "wait", observed });
    expect(cardOf(run.id)).toContain(hidden);
    reopen(run.id);
    await record(run.id, contact.id, { step: "wait", observed, lookAgainAt: "2099-01-08" });
    expect(cardOf(run.id)).toContain(`Look again from 8 January 2099 (${zone} time).`);
    const older = JSON.parse(getWorkflowRun(run.id)!.result!) as { nurtureDecisions: Array<{ review?: unknown }> };
    delete older.nurtureDecisions[0]!.review;
    db.update(workflowRuns).set({ result: JSON.stringify(older) }).where(eq(workflowRuns.id, run.id)).run();
    expect(buildNurtureCompletionCard(getWorkflowRun(run.id)!)).toContain(hidden);
  });

  it("says that a decision is out of date when the entry is on the contact that was kept after a merge", async () => {
    const [merged, kept] = [contactNamed("Lee Probe"), contactNamed("Kim Probe")];
    const run = nurtureRun("run-merged");
    await record(run.id, merged.id, { step: "private_message" });
    mergeContacts({ primaryContactId: kept.id, secondaryContactIds: [merged.id] });
    expect(cardOf(run.id)).not.toContain("Out of date");
    email(kept.id, 0, { direction: "inbound" });
    expect(cardOf(run.id)).toContain("\nOut of date: 1. ");
  });

  it("counts the newest decision when two contacts with a decision each are merged since", async () => {
    const [first, second, kept] = [contactNamed("Lee Probe"), contactNamed("Lee P."), contactNamed("Kim Probe")];
    const run = nurtureRun("run-both");
    await record(run.id, first.id, { step: "private_message" });
    await record(run.id, second.id, { step: "public_comment" });
    mergeContacts({ primaryContactId: second.id, secondaryContactIds: [first.id] });
    mergeContacts({ primaryContactId: kept.id, secondaryContactIds: [second.id] });
    email(kept.id, 0, { direction: "inbound" });
    const stepsOf = () => lineOf(cardOf(run.id), "Next steps").concat(lineOf(cardOf(run.id), "- "), lineOf(cardOf(run.id), "Out of date"));
    expect(stepsOf()).toEqual([
      "Next steps, one per contact: 1",
      "- Public comment. Based on: see the run page.",
      "Out of date: 1. A newer shared entry exists that the decision was made without.",
    ]);
    // By the time of the decision, not by its place in the list.
    const stored = JSON.parse(getWorkflowRun(run.id)!.result!) as { nurtureDecisions: Array<{ recordedAt: number }> };
    stored.nurtureDecisions[0]!.recordedAt += 60;
    db.update(workflowRuns).set({ result: JSON.stringify(stored) }).where(eq(workflowRuns.id, run.id)).run();
    expect(stepsOf()[1]).toBe("- Private message. Based on: see the run page.");
  });

  it("names no day of an entry that was made private after the decision", async () => {
    const contact = contactNamed("Lee Probe");
    const run = nurtureRun("run-hidden");
    const touch = email(contact.id, 1);
    await record(run.id, contact.id, { step: "wait" });
    db.update(interactions).set({ scope: "local_only" }).where(eq(interactions.id, touch.id)).run();
    const card = cardOf(run.id);
    expect(card).toContain("- Wait and look again. Based on: see the run page. Look again on the date that the run page names.");
    expect(card).not.toMatch(/\d{4}/);
  });

  it("names the contact's own message when that came last", async () => {
    const contact = contactNamed("Lee Probe");
    const run = nurtureRun("run-answer");
    email(contact.id, 3);
    const answer = email(contact.id, 1, { direction: "inbound" });
    await record(run.id, contact.id, { step: "continue_conversation" });
    expect(cardOf(run.id)).toContain(
      `- Continue the conversation. Based on: an email from the contact, ${formatNurtureDate(answer.occurredAt)}.`,
    );
  });

  it("says that a decision is out of date, for a shared entry only", async () => {
    const [first, second] = [contactNamed("Lee Probe"), contactNamed("Kim Probe")];
    const run = nurtureRun("run-news");
    await record(run.id, first.id, { step: "private_message" });
    await record(run.id, second.id, { step: "private_message" });
    email(second.id, 0, { direction: "inbound", scope: "local_only" });
    expect(cardOf(run.id)).not.toContain("Out of date");
    email(first.id, 0, { direction: "inbound" });
    expect(cardOf(run.id)).toContain("\nOut of date: 1. A newer shared entry exists that the decision was made without.\n");
  });

  it("lists ten steps and counts the others", async () => {
    const run = nurtureRun("run-many");
    for (let index = 0; index < 12; index += 1) {
      await record(run.id, contactNamed(`Probe ${index}`).id, { step: "private_message" });
    }
    const card = cardOf(run.id);
    expect(card).toContain("Next steps, one per contact: 12\n");
    expect(lineOf(card, "- Private message.")).toHaveLength(10);
    expect(card).toContain("\n- 2 more on the run page.\n");
    expect(card).not.toContain("Signals sets no reminder");
  });

  it("tells an incomplete result, refused drafts and a failed run", () => {
    const run = nurtureRun("run-refused");
    const card = cardOf(run.id, "failed", { partial: true, writingOutcome: "refused_no_draft", summary: "Lee Probe" });
    expect(card).toContain("Run `run-refused`: **failed**. That is the state of the run.");
    expect(card).toContain("\nThe run reports that its result is incomplete.\nNo draft was written: every one was refused.\n");
    expect(card).toContain("\nNext steps: none recorded.\n");
    expect(card).not.toContain("Lee Probe");
  });

  it.each([
    ["the agent never reported", { errorCode: "dispatch_lost", dispatchLost: true }, true],
    ["the time ran out", { timedOut: true }, true],
    ["the agent reported a failure", { errorCode: "browser_blocked" }, false],
  ])("says why a run failed only when nobody reported back: %s", (_name, result, isSaid) => {
    const run = nurtureRun("run-lost");
    expect(cardOf(run.id, "failed", result).split("\n").slice(3, 5)).toEqual([
      "Run `run-lost`: **failed**. That is the state of the run. It doesn't mean that a message was sent.",
      isSaid ? "Its agent didn't report back." : "",
    ]);
  });

  it("says that it corrects an earlier message", () => {
    const run = nurtureRun("run-corrected");
    updateWorkflowRun(run.id, { status: "completed" });
    const card = buildNurtureCompletionCard(getWorkflowRun(run.id)!, "correction");
    expect(card.split("\n").slice(0, 3)).toEqual([
      "**Contact Relationship Nurture: corrected report**",
      "This is a report from Signals. It asks for nothing.",
      "An earlier message about this run said that it had failed because its agent didn't report back. The agent has reported since, and this report replaces that message.",
    ]);
  });
});

describe("how far sending got", () => {
  it("is proven only by a post that the platform gave an id", () => {
    expect(["draft", "approved", "archived", undefined].map((status) => resolveProposalDelivery(status, false)))
      .toEqual(["none", "none", "none", "none"]);
    expect(["scheduled", "queued", "publishing", "failed"].map((status) => resolveProposalDelivery(status, false)))
      .toEqual(["scheduled", "sending", "sending", "failed"]);
    expect(resolveProposalDelivery("published", false)).toBe("unconfirmed");
    expect(resolveProposalDelivery("published", true)).toBe("sent");
  });
});

describe("the proposals in the report", () => {
  let storageDir = "";
  beforeEach(() => {
    resetPersonalityStore();
    storageDir = mkdtempSync(join(tmpdir(), "signals-nurture-card-"));
  });
  afterEach(() => rmSync(storageDir, { recursive: true, force: true }));

  async function runWithDrafts() {
    const workspace = personalityWorkspace(storageDir);
    personality.workspace = workspace;
    const authority = await installPersonalityBinding(workspace);
    const target = registerPlatformTarget({
      connectionId: ensureBrowserConnection({ sessionName: "nurture-card" }).id, platform: "x", kind: "account",
      name: "Card target", handle: "@card", capabilities: ["publish"], source: "test",
    });
    await setTargetRepresentation({
      targetId: target.id, bindingId: authority.binding.id,
      represents: { kind: "self", contactId: authority.self.id }, evidence: { kind: "ui", route: "/settings/personality" },
    }, authority.dependencies);
    createTemplate({
      name: "Contact Relationship Nurture", templateType: "nurture", status: "active", isSystem: 1,
      config: JSON.stringify(buildContactNurtureTemplateConfig()),
    });
    return seedNurtureProposalFixture({
      label: "card", dependencies: { ...authority.dependencies, probeCapability: async () => dispatchFixtureCapability },
    });
  }
  function patchWriting(variantId: string, patch: Record<string, unknown>) {
    const row = db.select().from(variants).where(eq(variants.id, variantId)).get()!;
    const metadata = JSON.parse(row.metadata ?? "{}") as { writing: Record<string, unknown> };
    metadata.writing = { ...metadata.writing, ...patch };
    db.update(variants).set({ metadata: JSON.stringify(metadata) }).where(eq(variants.id, variantId)).run();
  }

  it("are counted by what is true of each now, and never called sent because they were approved", async () => {
    const { workflowRunId: runId } = await runWithDrafts();
    const [first] = listWorkflowRunProposals(runId).proposals;
    const proposals = () => lineOf(cardOf(runId), "Proposals:")[0];
    expect(proposals()).toBe("Proposals: 3 (3 waiting for approval).");

    const item = createContentItem({ title: "Card", body: first!.body, contentType: "reply", status: "approved" });
    patchWriting(first!.variantId, { materializedContentItemId: item.id });
    expect(proposals()).toBe("Proposals: 3 (3 waiting for approval).");
    const approval = { schemaVersion: 1, riskTier: "low", policy: "explicit" };
    patchWriting(first!.variantId, { approval: { ...approval, state: "approved" } });
    expect(proposals()).toBe("Proposals: 3 (2 waiting for approval; 1 approved and saved as content, not sent by Signals).");
    const words = {
      scheduled: "scheduled", publishing: "being sent, not confirmed",
      published: "marked as sent, not confirmed", failed: "sending failed",
    } as const;
    for (const [status, word] of Object.entries(words)) {
      db.update(contentItems).set({ status: status as keyof typeof words }).where(eq(contentItems.id, item.id)).run();
      expect(proposals()).toBe(`Proposals: 3 (2 waiting for approval; 1 ${word}).`);
    }
    expect(listWorkflowRunProposals(runId).summary).toMatchObject({ total: 3, materialized: 1, scheduled: 0, sent: 0 });

    db.update(contentItems).set({ status: "published" }).where(eq(contentItems.id, item.id)).run();
    db.insert(platformAccounts).values({ id: "account_card", platform: "x", displayName: "Card", authType: "oauth" }).run();
    db.insert(contentPosts).values({ id: "post_card", contentItemId: item.id, platformAccountId: "account_card", status: "published" }).run();
    expect(proposals()).toContain("1 marked as sent, not confirmed");
    db.update(contentPosts).set({ platformPostId: "123" }).where(eq(contentPosts.id, "post_card")).run();
    expect(proposals()).toBe("Proposals: 3 (2 waiting for approval; 1 sent).");
    expect(listWorkflowRunProposals(runId).summary.sent).toBe(1);
    db.update(contentItems).set({ status: "failed" }).where(eq(contentItems.id, item.id)).run();

    db.update(variants).set({ status: "rejected" }).where(eq(variants.id, listWorkflowRunProposals(runId).proposals[1]!.variantId)).run();
    patchWriting(listWorkflowRunProposals(runId).proposals[2]!.variantId, { units: "broken" });
    expect(proposals()).toBe("Proposals: 3 (1 blocked, can't be read; 1 rejected; 1 sending failed).");
  });

  it("aren't counted when their launch is private, in the report of any workflow", async () => {
    const { workflowRunId: runId } = await runWithDrafts();
    const { buildRunReport } = await import("@/lib/workflows/run-report");
    const otherText = () => buildRunReport({ ...getWorkflowRun(runId)!, status: "completed", config: "{}" });
    expect(otherText()).toContain("3 drafts wait for approval in Signals.");
    db.update(launches).set({ scope: "local_only" }).run();
    expect(lineOf(cardOf(runId), "Proposals:")).toEqual(["Proposals: none."]);
    expect(otherText()).not.toMatch(/draft|launch/i);
  });

  it("carry a note when a newer shared entry came after the decision, and none for a private one", async () => {
    const { workflowRunId: runId, contactIds } = await runWithDrafts();
    const proposal = listWorkflowRunProposals(runId).proposals
      .find((entry) => entry.valid && entry.recipient?.contactId === contactIds[0])!;
    db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, runId)).run();
    await record(runId, contactIds[0]!, { step: "public_comment" });
    const noteOf = async () => {
      const context = await invokeAgentTool("get_writing_context", { launchId: proposal.launchId }) as {
        variants: Array<{ id: string; outdated?: { entryType: string; message: string } }>;
      };
      return context.variants.find(({ id }) => id === proposal.variantId)!.outdated;
    };
    expect(await noteOf()).toBeUndefined();
    email(contactIds[0]!, 0, { direction: "inbound", scope: "local_only", summary: "Not now." });
    expect(await noteOf()).toBeUndefined();
    const entry = email(contactIds[0]!, 0, { direction: "inbound", summary: "Not now." });
    const day = formatNurtureDate(entry.occurredAt);
    const note = {
      entryType: "email", on: day,
      message: `The next step for this contact was decided without a newer shared entry: an email, ${day}. Tell the operator before anything is sent; the draft may no longer fit.`,
    };
    expect(await noteOf()).toEqual(note);
    const materialize = () => invokeAgentTool("materialize_variant", {
      variantId: proposal.variantId, approval: { by: "user", evidence: { kind: "api", caller: "test" } },
    });
    expect(await materialize()).toMatchObject({ created: true, outdated: note });

    // The person's entries move to the contact that is kept, and the note with them.
    const kept = createContact({ name: "Kim Probe" });
    mergeContacts({ primaryContactId: kept.id, secondaryContactIds: [contactIds[0]!] });
    expect(await noteOf()).toEqual(note);
    // The draft stands on its own contact's decision, also when a newer one for the person knows the entry.
    const before = getWorkflowRun(runId)!.result!;
    await record(runId, kept.id, { step: "wait", lookAgainWhen: "x" });
    expect(await noteOf()).toEqual(note);
    const both = buildNurtureNextStepsView(getWorkflowRun(runId)!)!;
    expect(both.rows.find(({ contactId }) => contactId === kept.id)).toMatchObject({ sharedEntry: null, drafts: 1, decision: { step: "wait" } });
    expect(both.sharedEntries[contactIds[0]!]).toContain("The decision was made without it.");
    // A decision that was recorded for the kept contact gets the note, too, and its row on the run page has the draft.
    const result = before.replaceAll(contactIds[0]!, kept.id);
    db.update(workflowRuns).set({ result }).where(eq(workflowRuns.id, runId)).run();
    expect(await noteOf()).toEqual(note);
    const view = buildNurtureNextStepsView(getWorkflowRun(runId)!)!;
    expect(view.rows.map(({ contactId }) => contactId)).not.toContain(contactIds[0]);
    expect(view.rows.find(({ contactId }) => contactId === kept.id))
      .toMatchObject({ name: "Kim Probe", drafts: 1, sharedEntry: view.sharedEntries[contactIds[0]!] });
    expect(view.sharedEntries).toEqual({ [contactIds[0]!]: expect.stringContaining("The decision was made without it.") });
    db.delete(interactions).where(eq(interactions.id, entry.id)).run();
    expect(await noteOf()).toBeUndefined();
    expect(await materialize()).not.toHaveProperty("outdated");
  });

  it("keep their own warning when another contact with a newer step is merged into theirs", async () => {
    const { workflowRunId: runId, contactIds } = await runWithDrafts();
    const [kept, merged] = contactIds as [string, string];
    db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, runId)).run();
    await record(runId, kept, { step: "public_comment" });
    const stored = JSON.parse(getWorkflowRun(runId)!.result!) as { nurtureDecisions: Array<{ recordedAt: number }> };
    stored.nurtureDecisions[0]!.recordedAt -= 120;
    db.update(workflowRuns).set({ result: JSON.stringify(stored) }).where(eq(workflowRuns.id, runId)).run();
    const reply = email(kept, 0, { direction: "inbound", occurredAt: now() - 60 });
    db.update(interactions).set({ createdAt: now() - 60 }).where(eq(interactions.id, reply.id)).run();
    await record(runId, merged, { step: "wait", lookAgainWhen: "x" });
    const viewOf = () => buildNurtureNextStepsView(getWorkflowRun(runId)!)!;
    const own = viewOf().sharedEntries;
    expect(Object.keys(own)).toEqual([kept]);
    expect(own[kept]).toMatch(/^Shared entries now show an email from this person on .* The decision was made without it\.$/);
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [merged] });
    expect(viewOf().sharedEntries).toEqual(own);
    expect(viewOf().rows.find(({ contactId }) => contactId === kept)).toMatchObject({ decision: { step: "wait" }, sharedEntry: null, drafts: 2 });
    const proposal = listWorkflowRunProposals(runId).proposals.find((entry) => entry.valid && entry.recipient?.contactId === kept)!;
    const context = await invokeAgentTool("get_writing_context", { launchId: proposal.launchId }) as { variants: Array<{ id: string; outdated?: unknown }> };
    expect(context.variants.filter(({ outdated }) => outdated).map(({ id }) => id)).toEqual([proposal.variantId]);
  });

  it("take no warning over from the newest step when their own step isn't out of date", async () => {
    const { workflowRunId: runId, contactIds } = await runWithDrafts();
    const [kept, merged] = contactIds as [string, string];
    db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, runId)).run();
    email(kept, 1);
    await record(runId, kept, { step: "wait" });
    await record(runId, merged, { step: "wait", lookAgainWhen: "x" });
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [merged] });
    // Older than the last contact that the first step knew, and unknown to the second.
    email(kept, 2, { direction: "inbound" });
    const view = buildNurtureNextStepsView(getWorkflowRun(runId)!)!;
    const note = view.rows.find(({ contactId }) => contactId === kept)!.sharedEntry;
    expect(note).toContain("The decision was made without it.");
    expect(view.sharedEntries).toEqual({ [merged]: note });
  });

  it("are not called approved after the approval was withdrawn or the saved text was changed", async () => {
    const { workflowRunId: runId } = await runWithDrafts();
    const { variantId } = listWorkflowRunProposals(runId).proposals[0]!;
    const { contentItemId } = await invokeAgentTool("materialize_variant", {
      variantId, approval: { by: "user", evidence: { kind: "api", caller: "test" } },
    }) as { contentItemId: string };
    const first = () => lineOf(cardOf(runId), "Proposals:")[0];
    expect(first()).toBe("Proposals: 3 (2 waiting for approval; 1 approved and saved as content, not sent by Signals).");
    const saved = db.select().from(contentItems).where(eq(contentItems.id, contentItemId)).get()!;
    const changed = "Proposals: 3 (2 waiting for approval; 1 approved, but the text saved as content is a different one, not sent by Signals).";
    db.update(contentItems).set({ body: "Another text.", status: "draft" }).where(eq(contentItems.id, contentItemId)).run();
    expect(first()).toBe(changed);
    const data = JSON.parse(saved.platformData ?? "{}") as { writing: { units: { texts: string[] } } };
    data.writing.units.texts[0] = "Another text.";
    db.update(contentItems).set({ body: saved.body, platformData: JSON.stringify(data) }).where(eq(contentItems.id, contentItemId)).run();
    expect(first()).toBe(changed);
    db.update(contentItems).set({ platformData: saved.platformData }).where(eq(contentItems.id, contentItemId)).run();
    await invokeAgentTool("revoke_variant_approval", { variantId, reason: "user" });
    expect(first()).toBe("Proposals: 3 (2 waiting for approval; 1 approval withdrawn).");
  });
});
