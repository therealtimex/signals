import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { archiveContact, createContact, deleteContact, restoreContact, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, removeIdentityForContact, updateIdentity } from "@/lib/db/queries/identities";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { contactIdentities, contacts, workflowRuns } from "@/lib/db/schema";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import * as completionThread from "@/lib/rtx/workflow-completion-thread";
import { createRunEndFollowOns } from "@/lib/webhooks/workflow-events";
import { buildWorkflowCascadeConfig, CASCADE_CONFIG_KEY } from "@/lib/workflows/chaining";
import { SNOWBALL_BROWSER_TARGET_CONFIG_KEY } from "@/lib/workflows/network-snowball-target";
import { auditSnowballLinkedInIdentityEvidence } from "@/lib/workflows/snowball-identity-evidence";
import { resetCoreTables } from "@/test/db";
import { createSnowballIdentityEvidenceRun } from "@/test/snowball-identity-evidence-run";

type Answer = {
  status: string;
  createdContactIds: string[];
  snowballCandidates: { discovered: number; committed: number };
  xOnlyPeople?: { name: string; xHandle?: string; contactId?: string; matchedByRun?: true }[];
};

const now = () => Math.floor(Date.now() / 1000);

function startRun(times: { createdAt: number; startedAt: number | null } = { createdAt: now(), startedAt: now() }) {
  const { run } = createSnowballIdentityEvidenceRun();
  db.update(workflowRuns).set(times).where(eq(workflowRuns.id, run.id)).run();
  return run;
}
const storedResult = (runId: string) => JSON.parse(getWorkflowRun(runId)!.result ?? "{}") as Record<string, unknown>;
const complete = async (runId: string, more: Record<string, unknown> = {}) =>
  (await invokeAgentTool("complete_workflow_run", { runId, ...more })) as Answer;
const xAccount = (contactId: string, handle: string) =>
  createIdentity({ contactId, platform: "x", platformUserId: `id-${handle}`, platformHandle: handle });
const linkedInAccount = (contactId: string, slug: string) =>
  createIdentity({ contactId, platform: "linkedin", platformUserId: slug, platformHandle: slug });

/** A contact from before the run. */
function known(name: string, xHandle?: string, createdAt = 1_700_000_000): string {
  const { id } = createContact({ name });
  db.update(contacts).set({ createdAt }).where(eq(contacts.id, id)).run();
  if (xHandle) xAccount(id, xHandle);
  return id;
}

beforeEach(() => {
  resetCoreTables();
  vi.restoreAllMocks();
  vi.spyOn(completionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({ posted: true });
  vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({ stopped: [], failed: [] });
});

describe("a Snowball run through LinkedIn that finds somebody with only an X account (#756)", () => {
  it("ends completed, stores nobody and names them", async () => {
    const run = startRun();
    const answer = await complete(run.id, {
      result: { peopleWithOnlyX: [{ name: "Ada Example", xAccount: "https://x.com/ada_example" }] },
    });
    expect(answer).toMatchObject({ status: "completed", createdContactIds: [], snowballCandidates: { discovered: 0, committed: 0 } });
    expect(answer.xOnlyPeople).toEqual([{ name: "Ada Example", xHandle: "ada_example" }]);
    const result = storedResult(run.id);
    expect(result.xOnlyPeople).toEqual(answer.xOnlyPeople);
    expect(result).not.toHaveProperty("peopleWithOnlyX");
    expect(result.partial).toBeUndefined();
    expect(db.select().from(contacts).all()).toEqual([]);
  });

  it("leaves a known contact out of the check, the counts and an earlier list", async () => {
    const run = startRun();
    const id = known("Ben Sample", "ben_sample");
    updateWorkflowRun(run.id, { result: JSON.stringify({ createdContactIds: [id] }) });
    expect(auditSnowballLinkedInIdentityEvidence(getWorkflowRun(run.id)!, [id])).toEqual({ errors: [], auditedIdentityIds: [] });

    const answer = await complete(run.id, { createdContactIds: [id] });
    expect(answer).toMatchObject({ status: "completed", createdContactIds: [], snowballCandidates: { discovered: 0, committed: 0 } });
    expect(answer.xOnlyPeople).toEqual([{ name: "Ben Sample", xHandle: "ben_sample", contactId: id, matchedByRun: true }]);
    expect(storedResult(run.id).createdContactIds).toEqual([]);
  });

  it("keeps such a contact in the number of processed contacts that an import recorded", async () => {
    const run = startRun();
    const id = known("Ben Sample", "ben_sample");
    await invokeAgentTool("record_workflow_run_contacts", { runId: run.id, contactIds: [id] });
    const answer = await complete(run.id);
    expect(answer).toMatchObject({ status: "completed", createdContactIds: [], snowballCandidates: { discovered: 0, committed: 0 } });
    expect(answer.xOnlyPeople).toMatchObject([{ contactId: id, matchedByRun: true }]);
    expect(getWorkflowRun(run.id)!.processedItems).toBe(1);
  });

  it("goes by the start of the run, and by its creation when it has no start", async () => {
    const [created, between, started, since] = [now() - 7200, now() - 3600, now() - 600, now() - 300];
    const [early, late] = [known("Ben Sample", "ben_sample", between), known("Cleo Sample", "cleo_sample", since)];
    const run = startRun({ createdAt: created, startedAt: started });
    expect(auditSnowballLinkedInIdentityEvidence(getWorkflowRun(run.id)!, [early, late]).errors).toEqual([
      `snowball_linkedin_identity_missing:${late}`,
    ]);
    const unstarted = startRun({ createdAt: started, startedAt: null });
    expect(auditSnowballLinkedInIdentityEvidence(getWorkflowRun(unstarted.id)!, [early, late]).errors).toEqual([
      `snowball_linkedin_identity_missing:${late}`,
    ]);
  });

  it("does so when the run itself added the X account to a contact without any account", async () => {
    const run = startRun();
    const id = known("Cleo Sample");
    xAccount(id, "cleo_sample");
    expect(await complete(run.id, { createdContactIds: [id] })).toMatchObject({ status: "completed", createdContactIds: [] });
  });

  it("names a known contact once, whom only the agent's list has, with the contact's own name", async () => {
    const run = startRun();
    const id = known("Dora Sample", "dora_sample");
    const person = { name: "Somebody Else", xAccount: "@Dora_Sample" };
    const answer = await complete(run.id, { result: { peopleWithOnlyX: [person, person] } });
    expect(answer.xOnlyPeople).toEqual([{ name: "Dora Sample", xHandle: "dora_sample", contactId: id }]);
  });

  it("stores the list of a run that fails for another reason", async () => {
    const run = startRun();
    const skipped = known("Eli Sample", "eli_sample");
    const { id: bare } = createContact({ name: "Bare Sample" }, { tag: "agent:create_contact", workflowRunId: run.id });
    const answer = await complete(run.id, {
      createdContactIds: [skipped, bare],
      result: { peopleWithOnlyX: [{ name: "Ada Example", xAccount: "ada_example" }] },
    });
    expect(answer).toMatchObject({ status: "failed", createdContactIds: [bare] });
    expect(answer.xOnlyPeople?.map(({ name }) => name)).toEqual(["Eli Sample", "Ada Example"]);
    expect(storedResult(run.id).xOnlyPeople).toEqual(answer.xOnlyPeople);
  });

  it("keeps earlier people at a second report and judges their contacts again", async () => {
    const run = startRun();
    const id = known("Finn Sample", "finn_sample");
    await complete(run.id, { createdContactIds: [id], result: { peopleWithOnlyX: [{ name: "Ada Example", xAccount: "ada_example" }] } });
    expect((await complete(run.id)).xOnlyPeople).toHaveLength(2);

    linkedInAccount(id, "finn-sample");
    // A completed run doesn't become a failed one, so the second report is that of a run at work.
    db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, run.id)).run();
    const answer = await complete(run.id);
    expect(answer).toMatchObject({ status: "failed", createdContactIds: [id] });
    expect(answer.xOnlyPeople).toEqual([{ name: "Ada Example", xHandle: "ada_example" }]);
  });

  it("doesn't pass a skipped contact on, also when the run was started for that contact", async () => {
    createTemplate({ name: "Contact profile pipeline", templateType: "enrichment", status: "active" });
    const run = startRun();
    const [skipped, other] = [known("Gus Sample", "gus_sample"), known("Hana Sample")];
    const cascade = (more: object) => updateWorkflowRun(run.id, {
      status: "completed",
      config: JSON.stringify({
        ...JSON.parse(run.config!),
        targetContactIds: [skipped],
        [CASCADE_CONFIG_KEY]: buildWorkflowCascadeConfig({ followOnActions: ["profile_pipeline"], cascadePolicy: "immediate" }),
      }),
      result: JSON.stringify({ createdContactIds: [], ...more }),
    });
    cascade({ xOnlyPeople: [{ name: "Gus Sample", contactId: skipped, matchedByRun: true }] });
    expect(createRunEndFollowOns(run.id, [skipped])).toMatchObject({ triggered: false, reason: expect.stringContaining("no contact to pass on") });
    expect(createRunEndFollowOns(run.id)).toMatchObject({ triggered: false });
    // Somebody whom only the agent named isn't taken away from the contacts of the run.
    cascade({ xOnlyPeople: [{ name: "Hana Sample", contactId: other }] });
    const followOns = createRunEndFollowOns(run.id, [skipped, other]);
    expect(followOns).toMatchObject({ triggered: true });
    expect(JSON.parse(getWorkflowRun(followOns!.childRunId!)!.config!).targetContactIds).toEqual([skipped, other]);
  });

  it("names no contact that was deleted or archived, or that has a LinkedIn account", async () => {
    const run = startRun();
    const [deleted, archived] = [known("Finn Sample", "finn_sample"), known("Gus Sample", "gus_sample")];
    expect((await complete(run.id, { createdContactIds: [deleted] })).xOnlyPeople).toHaveLength(1);
    deleteContact(deleted);
    archiveContact(archived, "test");
    linkedInAccount(known("Hana Sample", "hana_sample"), "hana-sample");
    const peopleWithOnlyX = ["gus_sample", "hana_sample"].map((xAccount) => ({ name: "Named", xAccount }));
    expect(await complete(run.id, { result: { peopleWithOnlyX } })).not.toHaveProperty("xOnlyPeople");
  });

  it("shows the X account in place of a name that is an email address or a phone number", async () => {
    const run = startRun();
    const id = known("ida@private.example", "ida_sample");
    const answer = await complete(run.id, {
      createdContactIds: [id],
      result: { peopleWithOnlyX: [{ name: "Call +49 30 1234567", xAccount: "jo_example" }] },
    });
    expect(answer.xOnlyPeople?.map(({ name }) => name)).toEqual(["@ida_sample", "@jo_example"]);
    expect(JSON.stringify([answer, storedResult(run.id)])).not.toContain("private.example");
  });

  it("takes any list without refusing the call, and limits it", async () => {
    const run = startRun();
    for (const peopleWithOnlyX of ["Ada", null, [5, null, { name: 7 }, { name: "A", xAccount: "https://page.example/ada" }]]) {
      const answer = await complete(run.id, { result: { peopleWithOnlyX } });
      expect(answer.status).toBe("completed");
      expect(answer).not.toHaveProperty("xOnlyPeople");
    }
    const last = { name: "Ada Example", xAccount: "ada_example" };
    const list = (length: number) => ({ result: { peopleWithOnlyX: [...Array.from({ length }, () => ({})), last] } });
    expect(await complete(run.id, list(500))).not.toHaveProperty("xOnlyPeople");
    expect((await complete(startRun().id, list(499))).xOnlyPeople).toHaveLength(1);
    const many = Array.from({ length: 60 }, (_, index) => ({ name: `${"x".repeat(300)}`, xAccount: `person_${index}` }));
    const { xOnlyPeople = [] } = await complete(run.id, { result: { peopleWithOnlyX: many } });
    expect(xOnlyPeople).toHaveLength(50);
    expect([...xOnlyPeople[0].name]).toHaveLength(100);
  });

  it("drops a list in the form of the stored one", async () => {
    const run = startRun();
    const id = known("Kim Sample");
    const answer = await complete(run.id, {
      createdContactIds: [id],
      result: { xOnlyPeople: [{ name: "Kim Sample", contactId: id, matchedByRun: true }] },
    });
    expect(answer).toMatchObject({ status: "failed", createdContactIds: [id] });
    expect(storedResult(run.id).xOnlyPeople).toEqual([]);
  });

  it("changes nothing for a run that uses X", async () => {
    const run = startRun();
    const config = JSON.parse(run.config!);
    config[SNOWBALL_BROWSER_TARGET_CONFIG_KEY].platform = "x";
    updateWorkflowRun(run.id, { config: JSON.stringify(config) });
    const id = known("Lea Sample", "lea_sample");
    const xOnlyPeople = [{ name: "Lea Sample", contactId: id, matchedByRun: true }];
    const answer = await complete(run.id, { createdContactIds: [id], result: { xOnlyPeople } });
    expect(answer).toMatchObject({ status: "completed", createdContactIds: [id], snowballCandidates: { committed: 1 } });
    expect(answer).not.toHaveProperty("xOnlyPeople");
    expect(storedResult(run.id)).not.toHaveProperty("xOnlyPeople");
  });
});

describe("the LinkedIn check stays as strict for everybody else (#756)", () => {
  async function expectStillFails(runId: string, id: string, handle: string) {
    const answer = await complete(runId, {
      createdContactIds: [id],
      result: { peopleWithOnlyX: [{ name: "Named", xAccount: handle }] },
    });
    expect(answer).toMatchObject({ status: "failed", createdContactIds: [id] });
    expect(answer).not.toHaveProperty("xOnlyPeople");
  }

  it("fails for a contact that this run created", async () => {
    const run = startRun();
    const { id } = createContact({ name: "New Sample" }, { tag: "agent:create_contact", workflowRunId: run.id });
    db.update(contacts).set({ createdAt: 1_700_000_000 }).where(eq(contacts.id, id)).run();
    xAccount(id, "new_sample");
    await expectStillFails(run.id, id, "new_sample");
  });

  it("fails for a contact that something else created since the run began", async () => {
    const run = startRun();
    const { id } = createContact({ name: "New Sample" });
    xAccount(id, "new_sample");
    await expectStillFails(run.id, id, "new_sample");
  });

  it("fails for a known contact without any account", async () => {
    const run = startRun();
    const id = known("Mia Sample");
    expect(await complete(run.id, { createdContactIds: [id] })).toMatchObject({ status: "failed", createdContactIds: [id] });
  });

  it("fails for a known contact with a LinkedIn account, also one that isn't active", async () => {
    const run = startRun();
    const id = known("Nia Sample", "nia_sample");
    const { id: accountId } = linkedInAccount(id, "nia-sample");
    await expectStillFails(run.id, id, "nia_sample");
    db.update(contactIdentities).set({ isActive: 0 }).where(eq(contactIdentities.id, accountId)).run();
    await expectStillFails(run.id, id, "nia_sample");
  });

  const removals: [string, (contactId: string, accountId: string) => unknown][] = [
    ["removed", (contactId, accountId) => removeIdentityForContact(contactId, accountId)],
    ["turned into an account elsewhere", (_, accountId) => updateIdentity(accountId, { platform: "bluesky", platformUserId: "ola.example", platformHandle: "ola.example" })],
    ["given to another contact", (_, accountId) => updateIdentity(accountId, { contactId: known("Other Sample") })],
  ];
  it.each(removals)("fails when the LinkedIn account was %s since the run began", async (_, takeAway) => {
    const run = startRun();
    const id = known("Ola Sample", "ola_sample");
    takeAway(id, linkedInAccount(id, "ola-sample").id);
    await expectStillFails(run.id, id, "ola_sample");
    // The note of it stays through later writes of the metadata.
    await invokeAgentTool("enrich_contact", { contactId: id, metadata: { linkedInAccountLeftAt: 1, topic: "AI" } });
    updateContact(id, { metadata: null });
    await expectStillFails(run.id, id, "ola_sample");
  });

  it("leaves a contact out that lost its LinkedIn account before the run", async () => {
    const id = known("Pia Sample", "pia_sample");
    removeIdentityForContact(id, linkedInAccount(id, "pia-sample").id);
    const { metadata } = db.select().from(contacts).where(eq(contacts.id, id)).get()!;
    const note = { ...JSON.parse(metadata!), linkedInAccountLeftAt: 1_700_000_100 };
    db.update(contacts).set({ metadata: JSON.stringify(note) }).where(eq(contacts.id, id)).run();
    expect(await complete(startRun().id, { createdContactIds: [id] })).toMatchObject({ status: "completed" });
  });

  const afterMerge: [string, (mergedId: string) => unknown][] = [
    ["stays as it is", () => {}],
    ["has another target", (id) => invokeAgentTool("enrich_contact", { contactId: id, metadata: { mergedIntoContactId: null } })],
    ["has another time", (id) => invokeAgentTool("enrich_contact", { contactId: id, metadata: { mergedAt: 1 } })],
    ["is restored", (id) => restoreContact(id)],
    ["is deleted", (id) => deleteContact(id)],
  ];
  it.each(afterMerge)("fails when a contact was merged in since the run began, also when that one %s", async (_, then) => {
    const run = startRun();
    const [id, merged] = [known("Quin Sample"), known("Quinn Sample", "quin_sample")];
    mergeContacts({ primaryContactId: id, secondaryContactIds: [merged] });
    await then(merged);
    await expectStillFails(run.id, id, "quin_sample");
  });

  it("fails when a contact of this run was merged in through another one", async () => {
    const run = startRun();
    const [id, between] = [known("Rae Sample", "rae_sample"), known("Ray Sample")];
    const { id: created } = createContact({ name: "Rae S." }, { tag: "agent:create_contact", workflowRunId: run.id });
    mergeContacts({ primaryContactId: between, secondaryContactIds: [created] });
    mergeContacts({ primaryContactId: id, secondaryContactIds: [between] });
    expect(auditSnowballLinkedInIdentityEvidence(getWorkflowRun(run.id)!, [id]).errors).toEqual([
      `snowball_linkedin_identity_missing:${id}`,
    ]);
  });

  it("fails for a contact whose LinkedIn account a merge took away and that was restored", async () => {
    const run = startRun();
    const id = known("Sam Sample");
    linkedInAccount(id, "sam-sample");
    mergeContacts({ primaryContactId: known("Samuel Sample"), secondaryContactIds: [id] });
    restoreContact(id);
    xAccount(id, "sam_sample");
    await expectStillFails(run.id, id, "sam_sample");
  });

  it("fails for a contact whose metadata can't be read", async () => {
    const run = startRun();
    const id = known("Tia Sample", "tia_sample");
    db.update(contacts).set({ metadata: "[]" }).where(eq(contacts.id, id)).run();
    await expectStillFails(run.id, id, "tia_sample");
    removeIdentityForContact(id, linkedInAccount(id, "tia-sample").id);
    updateContact(id, { metadata: '{"topic":"AI"}' });
    await expectStillFails(run.id, id, "tia_sample");
  });
});
