import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runScheduledDedupeMerge } from "@/lib/contacts/dedupe/scheduled-merge";
import { db } from "@/lib/db/client";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { getContactRunbookState } from "@/lib/db/queries/contact-runbooks";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { assembleRunbookEvidence } from "@/lib/db/queries/runbook-evidence";
import { completeRunbookJob, getRunbookJobById, startRunbookJob } from "@/lib/db/queries/runbook-jobs";
import { applyRunbookDeltas } from "@/lib/db/queries/runbook-profile-deltas";
import { contactEmployments, contactRunbooks, contacts } from "@/lib/db/schema";
import { getGoogleContacts } from "@/lib/platforms/gmail/client";
import { syncContactsFromGmail } from "@/lib/platforms/sync-gmail-contacts";
import { resetGoogleTables } from "@/test/google-cards";
import { profileDelta, runbookSynthesis } from "@/test/runbook-fixture";

// A runbook next to the rules that other parts of Signals have for a contact.

vi.mock("@/lib/platforms/gmail/client", () => ({ getGoogleContacts: vi.fn() }));

beforeEach(resetGoogleTables);

function start(contactId: string) {
  const { evidence, orgIds } = assembleRunbookEvidence(contactId, "connect")!;
  const started = startRunbookJob({ contactId, goal: "connect", trigger: "user", promptVersion: 1, evidence, provenance: { scope: "shared", orgIds } });
  if (started.outcome !== "started") throw new Error(started.outcome);
  return started.job.id;
}

function research(contactId: string, synthesis = runbookSynthesis({ profileDeltas: [] })) {
  const done = completeRunbookJob({ jobId: start(contactId), synthesis });
  if (done.outcome !== "completed") throw new Error(JSON.stringify(done));
  return done.runbook.id;
}

const state = (contactId: string) => {
  const { runbookId, freshness, reasons } = getContactRunbookState(contactId, "connect");
  return { runbookId, freshness, reasons };
};
const fresh = (runbookId: string) => ({ runbookId, freshness: "fresh", reasons: [] });

describe("a Google Contacts sync", () => {
  const card = (name: string, title: string) => ({
    resourceName: `people/${name}`,
    names: [{ displayName: name }],
    emailAddresses: [{ value: "home@example.com" }],
    organizations: [{ name: "Acme", title }],
  });
  const sync = async (...cards: ReturnType<typeof card>[]) => {
    vi.mocked(getGoogleContacts).mockResolvedValue({ connections: cards } as never);
    expect((await syncContactsFromGmail("google-account")).errors).toEqual([]);
  };
  const idOf = (name: string) => db.select().from(contacts).where(eq(contacts.name, name)).get()!.id;

  it("leaves the runbook fresh when the card is the same, and when another person has the address too", async () => {
    await sync(card("Jane Hill", "Reporter"));
    const jane = idOf("Jane Hill");
    const runbookId = research(jane);

    await sync(card("Jane Hill", "Reporter"));
    expect(state(jane)).toEqual(fresh(runbookId));

    await sync(card("Jane Hill", "Reporter"), card("John Hill", "Editor"));
    expect(state(jane)).toEqual(fresh(runbookId));
    expect(state(idOf("John Hill"))).toMatchObject({ runbookId: null, freshness: "missing" });
  });

  it("makes the runbook stale when the card fills in a job the contact had none of", async () => {
    const { id } = createContact({ name: "Jane Hill", email: "home@example.com" });
    const runbookId = research(id);

    await sync(card("Jane Hill", "Reporter"));

    expect(getContactById(id)).toMatchObject({ company: "Acme", title: "Reporter" });
    expect(state(id)).toEqual({ runbookId, freshness: "stale", reasons: ["evidence_changed"] });
  });
});

describe("the nightly duplicate cleanup", () => {
  const pair = () => {
    const ids = ["Sam Altman", "S. Altman"].map((name) => createContact({ name, email: "sam@example.com" }).id);
    db.update(contacts).set({ enrichmentScore: 80 }).where(eq(contacts.id, ids[0]!)).run();
    return ids as [string, string];
  };

  it("keeps the survivor's runbook, makes the other one history and ends the other's research", async () => {
    const [survivor, duplicate] = pair();
    const kept = research(survivor);
    const other = research(duplicate);
    const openJob = start(duplicate);

    expect(await runScheduledDedupeMerge()).toMatchObject({ merged: 1 });

    expect(state(survivor).runbookId).toBe(kept);
    expect(db.select().from(contactRunbooks).where(eq(contactRunbooks.id, other)).get()).toMatchObject({
      contactId: survivor,
      status: "superseded",
    });
    expect(getRunbookJobById(openJob)).toMatchObject({ status: "superseded" });
    expect(completeRunbookJob({ jobId: openJob, synthesis: runbookSynthesis() }).outcome).not.toBe("completed");
    expect(state(survivor).runbookId).toBe(kept);
  });
});

it("with two current jobs of the same second, the research reads and a confirmed title changes the one that is shown", () => {
  const contactId = createContact({ name: "Ada" }).id;
  for (const [name, title] of [["Acme", "Reporter"], ["Globex", "Advisor"]] as const) {
    createContactEmployment({ contactId, orgId: createOrg({ name }).id, title, isCurrent: true, source: "test" });
  }
  db.update(contactEmployments).set({ createdAt: 1000 }).run();
  const shown = getContactById(contactId)!;
  expect(assembleRunbookEvidence(contactId, "connect")!.evidence).toMatchObject({
    company: shown.company,
    title: shown.title,
  });

  const change = { field: "title" as const, crmValue: shown.title, liveValue: "Editor at large" };
  const runbookId = research(contactId, runbookSynthesis({ profileDeltas: [profileDelta(change)] }));
  expect(applyRunbookDeltas({ contactId, runbookId, changes: [change] })).toMatchObject({ outcome: "applied" });

  const jobs = getContactById(contactId)!;
  expect(jobs).toMatchObject({ company: shown.company, title: "Editor at large" });
  expect(jobs.employments.map(({ title }) => title).sort()).toEqual(["Advisor", "Editor at large"]);
});
