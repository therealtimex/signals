/** The whole text of a nurture run's report (#553), one case each. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createContentItem } from "@/lib/db/queries/content";
import { logInteraction } from "@/lib/db/queries/interactions";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { contentItems, contentPosts, interactions, platformAccounts, variants, workflowRuns } from "@/lib/db/schema";
import { seedNurtureProposalFixture } from "@/lib/db/seed-fixtures/nurture-proposals";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import { setTargetRepresentation } from "@/lib/personality/use-cases";
import { buildNurtureCompletionCard } from "@/lib/workflows/nurture-completion-card";
import { buildContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { formatNurtureDate } from "@/lib/workflows/nurture-next-step";
import { resolveProposalDelivery } from "@/lib/writing/proposal-state";
import { listWorkflowRunProposals } from "@/lib/writing/workflow-run-proposals";
import { resetCoreTables } from "@/test/db";
import { dispatchFixtureCapability } from "@/test/dispatch-goal-fixture";
import { installPersonalityBinding, personalityWorkspace } from "@/test/personality-writing-fixture";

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
    const authority = await installPersonalityBinding(personalityWorkspace(storageDir));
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

    const item = createContentItem({ title: "Card", body: "Hi", contentType: "reply", status: "approved" });
    patchWriting(first!.variantId, { materializedContentItemId: item.id });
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
    expect(await noteOf()).toEqual({
      entryType: "email", on: day,
      message: `The next step for this contact was decided without a newer shared entry: an email, ${day}. Tell the operator before anything is sent; the draft may no longer fit.`,
    });
  });
});
