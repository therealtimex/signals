import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { nanoid } from "nanoid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH } from "@/app/api/contacts/[id]/route";
import { handleUpsertContactIdentity } from "@/lib/agent-tools/handlers";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db, sqlite } from "@/lib/db/client";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { getContactRunbookState } from "@/lib/db/queries/contact-runbooks";
import { archiveContact, createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, updateIdentity } from "@/lib/db/queries/identities";
import { createOrg, ensureOrgByName } from "@/lib/db/queries/orgs";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { listRejectedCompanies, logUnlinked } from "@/lib/orgs/rejected-links";
import { assembleRunbookEvidence } from "@/lib/db/queries/runbook-evidence";
import { completeRunbookJob, startRunbookJob } from "@/lib/db/queries/runbook-jobs";
import { contactEmployments, contactIdentities, contactRunbooks, interactions, orgIdentities, orgs } from "@/lib/db/schema";
import type { ProfileDelta } from "@/lib/runbook/contract";
import { resetCoreTables } from "@/test/db";
import { profileDelta, runbookSynthesis } from "@/test/runbook-fixture";
import { POST } from "./route";

const NOW = 1_797_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW * 1000 });
  resetCoreTables();
});
afterEach(() => {
  vi.useRealTimers();
});

const COMPANY = { field: "company", crmValue: "Daily Test", liveValue: "Weekly Post" } as const;
const TITLE = { field: "title", crmValue: "Reporter", liveValue: "Editor at large" } as const;
const BIO = { field: "bio", crmValue: "Covers startups.", liveValue: "Covers local-first software." } as const;
const CHANNEL = { field: "primary_channel", crmValue: "linkedin", liveValue: "https://x.com/ann" } as const;
const FIELDS = [COMPANY, TITLE, BIO, CHANNEL];
type Change = Pick<ProfileDelta, "field" | "crmValue" | "liveValue">;

/** Ann: a reporter at Daily Test, LinkedIn as her primary account and the source of her bio, X without one. */
function ann() {
  const contactId = createContact({ name: "Ann" }).id;
  const linkedin = createIdentity({
    contactId,
    platform: "linkedin",
    platformUserId: "ann-l",
    platformHandle: "ann-l",
    platformUrl: "https://www.linkedin.com/in/ann-l",
    bio: "Covers startups.",
    isPrimary: 1,
  }).id;
  const x = createIdentity({
    contactId,
    platform: "x",
    platformUserId: "1",
    platformHandle: "ann",
    platformUrl: "https://x.com/ann",
  }).id;
  const org = createOrg({ name: "Daily Test" }).id;
  createContactEmployment({ contactId, orgId: org, title: "Reporter", isCurrent: true, source: "test" });
  return { contactId, linkedin, x };
}

function research(contactId: string, deltas: readonly Change[] = FIELDS, scope: "shared" | "local_only" = "shared") {
  const { evidence, orgIds } = assembleRunbookEvidence(contactId, "connect")!;
  const started = startRunbookJob({
    contactId,
    goal: "connect",
    trigger: "user",
    promptVersion: 1,
    evidence,
    provenance: { scope, orgIds },
  });
  if (started.outcome !== "started") throw new Error(started.outcome);
  const synthesis = runbookSynthesis({ profileDeltas: deltas.map((delta) => profileDelta(delta)) });
  const done = completeRunbookJob({ jobId: started.job.id, synthesis });
  if (done.outcome !== "completed") throw new Error(JSON.stringify(done));
  return done.runbook.id;
}

/**
 * Ann with a fresh runbook that suggests all four changes, a minute after it was written. `prepare`
 * changes her before the research.
 */
function researched(
  deltas?: readonly Change[],
  scope?: "shared" | "local_only",
  prepare?: (person: ReturnType<typeof ann>) => unknown,
) {
  const person = ann();
  prepare?.(person);
  const runbookId = research(person.contactId, deltas, scope);
  vi.setSystemTime((NOW + 60) * 1000);
  return { ...person, runbookId };
}

async function apply(contactId: string, runbookId: string, changes: unknown, query = "") {
  const res = await POST(
    new NextRequest(`http://localhost/api/contacts/${contactId}/runbook/${runbookId}/apply-deltas${query}`, {
      method: "POST",
      body: JSON.stringify({ changes }),
    }),
    { params: Promise.resolve({ id: contactId, runbookId }) },
  );
  return { status: res.status, body: await res.json() };
}

const tables = () =>
  (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => name);

/** Every row of every table. */
const everyRow = (names = tables()) =>
  Object.fromEntries(names.map((name) => [name, sqlite.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));

/** Refused for this reason, with no row changed and no suggested or stored value in the answer. */
async function expectRefusal(
  request: Parameters<typeof apply>,
  status: number,
  details: Record<string, unknown>,
) {
  const before = everyRow();
  const answer = await apply(...request);
  expect(answer).toMatchObject({ status, body: { details } });
  expect(everyRow()).toEqual(before);
  // A refused title names the employer it belongs to, and nothing else.
  const { employer: _employer, ...said } = answer.body.details;
  const text = JSON.stringify({ ...answer.body, details: said });
  for (const { crmValue, liveValue } of [COMPANY, TITLE, BIO, { crmValue: "ann-l", liveValue: CHANNEL.liveValue }]) {
    expect(text).not.toContain(crmValue);
    expect(text).not.toContain(liveValue);
  }
  return answer;
}

const freshness = (contactId: string) => getContactRunbookState(contactId, "connect").freshness;

/** An ordinary edit of each field, as a person makes it in the app. */
const ORDINARY_EDIT: Record<string, (person: ReturnType<typeof ann>) => Promise<unknown>> = {
  company: (person) => patch(person.contactId, { company: COMPANY.liveValue }),
  title: (person) => patch(person.contactId, { title: TITLE.liveValue }),
  bio: (person) => patch(person.contactId, { bio: BIO.liveValue }),
  primary_channel: async ({ contactId, linkedin, x }) => {
    await handleUpsertContactIdentity({ contactId, id: linkedin, isPrimary: false });
    await handleUpsertContactIdentity({ contactId, id: x, isPrimary: true });
  },
};

async function patch(contactId: string, body: object) {
  const res = await PATCH(
    new NextRequest(`http://localhost/api/contacts/${contactId}`, { method: "PATCH", body: JSON.stringify({ ...body, updatedVia: "manual" }) }),
    { params: Promise.resolve({ id: contactId }) },
  );
  expect(res.status).toBe(200);
}

/** Another value for each field, set between the read and the confirmation. */
const LATER_EDIT: Record<string, (person: ReturnType<typeof ann>) => unknown> = {
  company: ({ contactId }) => updateContact(contactId, { company: "Elsewhere" }),
  title: ({ contactId }) => updateContact(contactId, { title: "Freelancer" }),
  bio: ({ linkedin }) => updateIdentity(linkedin, { bio: "On leave." }),
  primary_channel: ({ contactId, linkedin }) => {
    updateIdentity(linkedin, { isPrimary: 0 });
    createIdentity({ contactId, platform: "substack", platformUserId: "s", platformHandle: "annwrites", isPrimary: 1 });
  },
};

/** Every row but the runbook's and its job's is what an ordinary edit of the field leaves. */
async function expectSameAsOrdinaryEdit(change: Change, prepare?: (person: ReturnType<typeof ann>) => unknown) {
  // Each row id is replaced by its position. A time that isn't on the fake clock is a column
  // default, which SQLite reads from the real one.
  const contactRows = () => {
    const rows = everyRow(tables().filter((name) => !/runbook|workflow_run/.test(name)));
    let text = JSON.stringify(rows).replace(/(?<="(?:created|updated)_at":)\d+/g, (time) =>
      [NOW, NOW + 60].includes(Number(time)) ? time : "null",
    );
    for (const [table, list] of Object.entries(rows)) {
      (list as { id?: unknown }[]).forEach(({ id }, index) => {
        if (typeof id === "string" && id.length > 10) text = text.replaceAll(id, `${table}#${index}`);
      });
    }
    return JSON.parse(text) as unknown;
  };
  const edited = researched([change], "shared", prepare);
  const unedited = contactRows();
  await ORDINARY_EDIT[change.field](edited);
  const expected = contactRows();
  expect(expected).not.toEqual(unedited);

  resetCoreTables();
  vi.setSystemTime(NOW * 1000);
  const person = researched([change], "shared", prepare);
  const { contactId, runbookId } = person;
  expect(await apply(contactId, runbookId, [change])).toEqual({
    status: 200,
    body: {
      contactId,
      runbookId,
      outcome: "applied",
      changes: [{ field: change.field, outcome: "applied" }],
      freshness: "fresh",
    },
  });
  expect(contactRows()).toEqual(expected);
  return person;
}

/** Written past `updateIdentity`, as a platform sync writes an account. */
const syncBio = (identityId: string, bio: string) =>
  db.update(contactIdentities).set({ bio }).where(eq(contactIdentities.id, identityId)).run();

describe("applying a runbook's suggested changes", () => {
  it.each(FIELDS)("$field: the result equals an ordinary edit", async (change) => {
    await expectSameAsOrdinaryEdit(change);
  });

  it("applies all four together, and sending them again writes nothing", async () => {
    const { contactId, runbookId, x } = researched();
    const first = await apply(contactId, runbookId, FIELDS);
    expect(first.body).toMatchObject({ outcome: "applied", freshness: "fresh" });
    const contact = getContactById(contactId)!;
    expect(contact).toMatchObject({ company: "Weekly Post", title: "Editor at large", bio: BIO.liveValue });
    expect(contact.identities.filter((identity) => identity.isPrimary).map(({ id }) => id)).toEqual([x]);

    vi.setSystemTime((NOW + 120) * 1000);
    const before = everyRow();
    expect(await apply(contactId, runbookId, FIELDS)).toMatchObject({
      status: 200,
      body: { outcome: "already_applied", changes: FIELDS.map(({ field }) => ({ field, outcome: "already_applied" })) },
    });
    expect(everyRow()).toEqual(before);
  });

  it("a confirmed title the contact already has survives the company change", async () => {
    const { contactId, runbookId } = researched();
    await apply(contactId, runbookId, [TITLE]);
    expect((await apply(contactId, runbookId, [COMPANY, TITLE])).body.changes).toEqual([
      { field: "company", outcome: "applied" },
      { field: "title", outcome: "already_applied" },
    ]);
    expect(getContactById(contactId)).toMatchObject({ company: "Weekly Post", title: "Editor at large" });
  });

  it("a confirmed company that was rejected for the contact comes back (#747)", async () => {
    const { contactId, runbookId } = researched([COMPANY], "shared", (person) => {
      const orgId = ensureOrgByName(COMPANY.liveValue).id;
      logUnlinked({ contactId: person.contactId, orgId, mode: "remove", by: "agent", jobs: [], reason: "Another Ann" });
      expect(listRejectedCompanies(person.contactId, { showPrivate: true })).toHaveLength(1);
    });
    expect((await apply(contactId, runbookId, [COMPANY])).status).toBe(200);
    expect(getContactById(contactId)?.company).toBe(COMPANY.liveValue);
    expect(listRejectedCompanies(contactId, { showPrivate: true })).toEqual([]);
  });

  it("a confirmed company makes an agent's current job there a person's, which a merge keeps (#747)", async () => {
    let jobId = "";
    const { contactId, runbookId } = researched([COMPANY], "shared", (person) => {
      const orgId = ensureOrgByName(COMPANY.liveValue).id;
      jobId = createContactEmployment({ contactId: person.contactId, orgId, title: "Editor", startedAt: 1, isCurrent: true, source: "agent" }).id;
      const newer = getContactById(person.contactId)!.employments.find((job) => job.id !== jobId)!;
      db.update(contactEmployments).set({ startedAt: 2 }).where(eq(contactEmployments.id, newer.id)).run();
      expect(getContactById(person.contactId)?.company).toBe(COMPANY.crmValue);
    });
    expect((await apply(contactId, runbookId, [COMPANY])).status).toBe(200);
    const other = createContact({ name: "Ann" }).id;
    logUnlinked({ contactId: other, orgId: ensureOrgByName(COMPANY.liveValue).id, mode: "remove", by: "agent", jobs: [], reason: "Another Ann" });
    expect(mergeContacts({ primaryContactId: contactId, secondaryContactIds: [other] }).leftOutJobs).toBeUndefined();
    expect(db.select().from(contactEmployments).where(eq(contactEmployments.id, jobId)).get()).toMatchObject({ isCurrent: true, source: "manual:update_contact" });
  });

  it("another spelling of the contact's own organization counts as applied", async () => {
    const respelled = { ...COMPANY, liveValue: "DAILY  test" };
    const { contactId, runbookId } = researched([respelled]);
    const before = everyRow();
    expect((await apply(contactId, runbookId, [respelled])).body.outcome).toBe("already_applied");
    expect(everyRow()).toEqual(before);
  });

  it("fills empty fields: the bio goes to the primary account", async () => {
    const changes = [
      { ...COMPANY, crmValue: null },
      { ...TITLE, crmValue: null },
      { ...BIO, crmValue: null },
    ];
    const contactId = createContact({ name: "Bo" }).id;
    createIdentity({ contactId, platform: "substack", platformUserId: "b", platformHandle: "bo" });
    const primary = createIdentity({ contactId, platform: "x", platformUserId: "2", platformHandle: "bo", isPrimary: 1 }).id;
    const runbookId = research(contactId, changes);
    expect((await apply(contactId, runbookId, changes)).body.outcome).toBe("applied");
    const contact = getContactById(contactId)!;
    expect(contact).toMatchObject({ company: "Weekly Post", title: "Editor at large", bio: BIO.liveValue });
    expect(contact.identities.find((identity) => identity.bio)?.id).toBe(primary);
  });

  it("replaces a bio longer than a suggested value may be", async () => {
    const change = { ...BIO, crmValue: `Covers startups. ${"And their founders. ".repeat(300)}`.trim() };
    const { contactId, runbookId, linkedin } = researched([BIO]);
    updateIdentity(linkedin, { bio: change.crmValue });
    db.update(contactRunbooks)
      .set({ profileDeltas: JSON.stringify([profileDelta(change)]) })
      .where(eq(contactRunbooks.id, runbookId))
      .run();
    expect((await apply(contactId, runbookId, [change])).body.outcome).toBe("applied");
    expect(getContactById(contactId)!.bio).toBe(BIO.liveValue);
  });

  it.each(["x", "X", "Twitter", "@Ann", "http://www.x.com/ann/"])("primary_channel %j names the X account", async (liveValue) => {
    const change = { ...CHANNEL, liveValue };
    const { contactId, runbookId, x } = researched([change]);
    expect((await apply(contactId, runbookId, [change])).status).toBe(200);
    expect(getContactById(contactId)!.identities.filter((identity) => identity.isPrimary).map(({ id }) => id)).toEqual([x]);
  });
});

const givenAtCreation = (contactId: string, bio: string) =>
  updateContact(contactId, { metadata: JSON.stringify({ contactProfile: { bio } }) });

describe("a bio follows the rules of an ordinary edit (#754)", () => {
  const bioOf = (contactId: string, identityId: string) =>
    getContactById(contactId)!.identities.find(({ id }) => id === identityId)!.bio;

  it("replaces the bio that is shown when the primary account's own is only spaces", async () => {
    const { contactId, linkedin, x } = await expectSameAsOrdinaryEdit(BIO, (person) => {
      syncBio(person.linkedin, "  ");
      syncBio(person.x, BIO.crmValue);
    });
    expect([bioOf(contactId, linkedin), bioOf(contactId, x)]).toEqual(["  ", BIO.liveValue]);
  });

  it("only spaces is no bio, so the new one goes to the primary account", async () => {
    const { contactId, linkedin } = await expectSameAsOrdinaryEdit({ ...BIO, crmValue: null }, (person) => {
      syncBio(person.linkedin, " \n ");
      syncBio(person.x, "  ");
    });
    expect(bioOf(contactId, linkedin)).toBe(BIO.liveValue);
  });

  it("goes to an inactive primary account when the contact has no bio", async () => {
    const { contactId, linkedin } = await expectSameAsOrdinaryEdit({ ...BIO, crmValue: null }, (person) =>
      updateIdentity(person.linkedin, { bio: null, isActive: 0 }),
    );
    expect(bioOf(contactId, linkedin)).toBe(BIO.liveValue);
  });

  it.each([1, 0])("replaces a bio given when the contact was created (account active: %i)", async (isActive) => {
    const { contactId, linkedin } = await expectSameAsOrdinaryEdit(BIO, (person) => {
      updateIdentity(person.linkedin, { bio: null, isActive });
      givenAtCreation(person.contactId, BIO.crmValue);
    });
    expect(getContactById(contactId)!.bio).toBe(BIO.liveValue);
    expect(bioOf(contactId, linkedin)).toBe(BIO.liveValue);
  });

  it("is refused, and the bio given at creation kept, when the contact has no account", async () => {
    const contactId = createContact({ name: "Ben" }).id;
    givenAtCreation(contactId, BIO.crmValue);
    const runbookId = research(contactId, [BIO]);
    const { status, body } = await apply(contactId, runbookId, [BIO]);
    expect({ status, reason: body.details?.reason }).toEqual({ status: 409, reason: "no_account_for_bio" });
    expect(getContactById(contactId)!.bio).toBe(BIO.crmValue);
  });

  it("is stored when an organization also holds the account", async () => {
    await expectSameAsOrdinaryEdit(BIO, () => {
      const orgId = createOrg({ name: "Acme" }).id;
      db.insert(orgIdentities).values({ id: "org-ann-l", orgId, platform: "linkedin", platformUserId: "ann-l" }).run();
    });
  });

  it("a sync that turns no bio into only spaces doesn't stop the change", async () => {
    const change = { ...BIO, crmValue: null };
    const { contactId, runbookId, linkedin } = researched([change], "shared", (person) =>
      updateIdentity(person.linkedin, { bio: null }),
    );
    syncBio(linkedin, "  ");
    expect((await apply(contactId, runbookId, [change])).body).toMatchObject({ outcome: "applied", freshness: "fresh" });
    expect(getContactById(contactId)!.bio).toBe(BIO.liveValue);
  });

  it("stays shown next to a new primary account whose own bio is only spaces", async () => {
    const { contactId, runbookId, x } = researched([BIO, CHANNEL]);
    syncBio(x, "  ");
    expect((await apply(contactId, runbookId, [BIO, CHANNEL])).body.outcome).toBe("applied");
    expect(getContactById(contactId)!.bio).toBe(BIO.liveValue);
  });
});

it("a title of only spaces counts as none", async () => {
  await expectSameAsOrdinaryEdit({ ...TITLE, crmValue: null }, ({ contactId }) =>
    db.update(contactEmployments).set({ title: "  " }).where(eq(contactEmployments.contactId, contactId)).run(),
  );
});

describe("a title belongs to the job the research was about", () => {
  const NEW_TITLE = { ...TITLE, crmValue: null };
  const REFUSED = { reason: "contact_changed", field: "title", employer: "Daily Test" };
  const untitled = ({ contactId }: { contactId: string }) => updateContact(contactId, { title: null });
  const job = (contactId: string, name: string, over: Partial<Parameters<typeof createContactEmployment>[0]> = {}) =>
    createContactEmployment({ contactId, orgId: ensureOrgByName(name).id, title: null, isCurrent: true, source: "test", ...over });

  it("is refused when the contact has another employer by now", async () => {
    const { contactId, runbookId } = researched([NEW_TITLE], "shared", untitled);
    updateContact(contactId, { company: "Other Corp" });
    await expectRefusal([contactId, runbookId, [NEW_TITLE]], 409, REFUSED);
  });

  it("is refused when the contact had no job at the time of the research", async () => {
    const contactId = createContact({ name: "Bo" }).id;
    const runbookId = research(contactId, [NEW_TITLE]);
    job(contactId, "Other Corp");
    await expectRefusal([contactId, runbookId, [NEW_TITLE]], 409, { ...REFUSED, employer: null });
  });

  it("is refused without the employer's name when the contact's job there, or the organization, is private by now", async () => {
    const { contactId, runbookId } = researched([NEW_TITLE], "shared", untitled);
    updateContact(contactId, { company: "Other Corp" });
    db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.name, "Daily Test")).run();
    await expectRefusal([contactId, runbookId, [NEW_TITLE]], 409, { ...REFUSED, employer: null });
    db.update(orgs).set({ scope: "shared" }).run();
    db.update(contactEmployments).set({ scope: "local_only" }).where(eq(contactEmployments.isCurrent, false)).run();
    await expectRefusal([contactId, runbookId, [NEW_TITLE]], 409, { ...REFUSED, employer: null });
  });

  it("is stored after the company of the same runbook when that organization is private", async () => {
    const { id } = createOrg({ name: COMPANY.liveValue });
    db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, id)).run();
    const { contactId, runbookId } = researched([COMPANY, NEW_TITLE], "shared", untitled);
    await apply(contactId, runbookId, [COMPANY]);
    expect(await apply(contactId, runbookId, [NEW_TITLE])).toMatchObject({ status: 200 });
    expect(getContactById(contactId)).toMatchObject({ company: COMPANY.liveValue, title: TITLE.liveValue });
  });

  it.each(["Other Corp", "Daily Test"])("never goes to a newer private job (at %s), and the answer doesn't tell of one", async (name) => {
    const employed = () => {
      const contactId = createContact({ name: "Bo" }).id;
      job(contactId, "Daily Test");
      return { contactId, runbookId: research(contactId, [NEW_TITLE]) };
    };
    const changed = employed();
    updateContact(changed.contactId, { company: "Third Corp" });
    const ordinary = await apply(changed.contactId, changed.runbookId, [NEW_TITLE]);

    const { contactId, runbookId } = employed();
    job(contactId, name, { scope: "local_only", startedAt: NOW });
    const { body } = await expectRefusal([contactId, runbookId, [NEW_TITLE]], 409, REFUSED);
    expect(body).toEqual(ordinary.body);
  });

  it("is stored after the company of the same runbook", async () => {
    const first = researched([COMPANY, NEW_TITLE], "shared", untitled);
    await apply(first.contactId, first.runbookId, [COMPANY]);
    expect(await apply(first.contactId, first.runbookId, [NEW_TITLE])).toMatchObject({ status: 200 });
    expect(getContactById(first.contactId)).toMatchObject({ company: COMPANY.liveValue, title: TITLE.liveValue });
  });

  it("is stored when the organization was merged into another one", async () => {
    const { contactId, runbookId } = researched([NEW_TITLE], "shared", untitled);
    const kept = createOrg({ name: "Daily Test Inc" }).id;
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [getContactById(contactId)!.currentEmployment!.orgId] });
    expect(getContactById(contactId)!.currentEmployment!.orgId).toBe(kept);
    expect(await apply(contactId, runbookId, [NEW_TITLE])).toMatchObject({ status: 200 });
    expect(getContactById(contactId)!.title).toBe(TITLE.liveValue);
  });
});

describe("which account is primary", () => {
  it("with two marked, only the confirmed one stays marked", async () => {
    const { contactId, runbookId, x } = researched();
    updateIdentity(x, { isPrimary: 1 });
    expect((await apply(contactId, runbookId, [CHANNEL])).body.outcome).toBe("applied");
    expect(getContactById(contactId)!.identities.filter((identity) => identity.isPrimary).map(({ id }) => id)).toEqual([x]);
  });

  it("with none marked, the confirmed one gets marked, even when it was the last one synced", async () => {
    const change = { ...CHANNEL, crmValue: null, liveValue: "x" };
    const { contactId, linkedin, x } = ann();
    updateIdentity(linkedin, { isPrimary: 0, lastSyncedAt: NOW - 500 });
    updateIdentity(x, { lastSyncedAt: NOW - 1_000 });
    const runbookId = research(contactId, [change]);
    updateIdentity(x, { lastSyncedAt: NOW - 10 });
    expect((await apply(contactId, runbookId, [change])).body.outcome).toBe("applied");
    expect(getContactById(contactId)!.identities.filter((identity) => identity.isPrimary).map(({ id }) => id)).toEqual([x]);
    expect((await apply(contactId, runbookId, [change])).body.outcome).toBe("already_applied");
  });
});

describe("an inactive account doesn't stop a new primary channel", () => {
  const inactive = (contactId: string, isPrimary: number) =>
    createIdentity({ contactId, platform: "linkedin", platformUserId: "old", platformHandle: "old", isPrimary, isActive: 0 });
  const marked = (contactId: string) =>
    getContactById(contactId)!.identities.filter((identity) => identity.isPrimary).map(({ id }) => id);

  it("on the current primary's platform", async () => {
    const { contactId, x } = ann();
    inactive(contactId, 0);
    const runbookId = research(contactId, [CHANNEL]);
    expect((await apply(contactId, runbookId, [CHANNEL])).body.outcome).toBe("applied");
    expect(marked(contactId)).toEqual([x]);
  });

  it("when it is the only one marked", async () => {
    const change = { ...CHANNEL, crmValue: null };
    const { contactId, linkedin, x } = ann();
    updateIdentity(linkedin, { isPrimary: 0, lastSyncedAt: NOW - 500 });
    inactive(contactId, 1);
    const runbookId = research(contactId, [change]);
    expect((await apply(contactId, runbookId, [change])).body.outcome).toBe("applied");
    expect(marked(contactId)).toEqual([x]);
  });
});

describe("refusals change nothing", () => {
  it.each(FIELDS)("$field was edited after the person read it", async (change) => {
    const person = researched();
    LATER_EDIT[change.field](person);
    await expectRefusal([person.contactId, person.runbookId, [change]], 409, {
      reason: "contact_changed",
      field: change.field,
    });
  });

  it("the confirmed account got marked primary meanwhile, but another one is marked too", async () => {
    const change = { ...CHANNEL, crmValue: "x", liveValue: "linkedin" };
    const { contactId, runbookId, linkedin } = researched([change], "shared", (person) => {
      updateIdentity(person.linkedin, { isPrimary: 0 });
      updateIdentity(person.x, { isPrimary: 1 });
    });
    updateIdentity(linkedin, { isPrimary: 1 });
    await expectRefusal([contactId, runbookId, [change]], 409, { reason: "contact_changed", field: "primary_channel" });
  });

  it("the bio was blanked after the person read it", async () => {
    const { contactId, runbookId, linkedin } = researched([BIO]);
    syncBio(linkedin, "  ");
    await expectRefusal([contactId, runbookId, [BIO]], 409, { reason: "contact_changed", field: "bio" });
  });

  it("an empty value the suggestion was made against has been filled", async () => {
    const changes = [
      { ...BIO, crmValue: null },
      { ...CHANNEL, crmValue: null },
    ];
    const { contactId, linkedin, x } = ann();
    updateIdentity(linkedin, { bio: null, isPrimary: 0, lastSyncedAt: NOW - 500 });
    updateIdentity(x, { lastSyncedAt: NOW - 1_000 });
    const runbookId = research(contactId, changes);
    updateIdentity(linkedin, { bio: "On leave.", isPrimary: 1 });
    for (const change of changes) {
      await expectRefusal([contactId, runbookId, [change]], 409, { reason: "contact_changed", field: change.field });
    }
  });

  it("the confirmed values differ from the stored suggestion", async () => {
    const { contactId, runbookId } = researched([TITLE]);
    for (const change of [
      { ...TITLE, liveValue: "Owner" },
      { ...TITLE, crmValue: "Owner" },
      { ...TITLE, crmValue: null },
      { ...TITLE, field: "bio" },
      COMPANY,
    ]) {
      await expectRefusal([contactId, runbookId, [change]], 409, {
        reason: "suggestion_mismatch",
        field: change.field,
      });
    }
  });

  it("the runbook belongs to another contact, or doesn't exist", async () => {
    const { runbookId } = researched();
    const other = createContact({ name: "Bo", company: "Daily Test", title: "Reporter" }).id;
    const foreign = await expectRefusal([other, runbookId, [TITLE]], 404, { reason: "runbook_not_found" });
    expect(await apply(other, "rb_none", [TITLE])).toEqual(foreign);
  });

  it("a newer runbook replaced this one", async () => {
    const { contactId, runbookId } = researched();
    research(contactId);
    await expectRefusal([contactId, runbookId, [TITLE]], 409, { reason: "runbook_not_active" });
  });

  it("the contact is unknown, archived or merged away", async () => {
    await expectRefusal(["nobody", "rb_none", [TITLE]], 404, { reason: "contact_not_found" });
    const archived = researched();
    archiveContact(archived.contactId, "test");
    await expectRefusal([archived.contactId, archived.runbookId, [TITLE]], 409, { reason: "contact_archived" });

    resetCoreTables();
    const { contactId, runbookId } = researched();
    const survivor = createContact({ name: "Ann" }).id;
    mergeContacts({ primaryContactId: survivor, secondaryContactIds: [contactId] });
    await expectRefusal([contactId, runbookId, [TITLE]], 409, { reason: "contact_merged" });
  });

  it("the field is identity, alone or beside a valid change", async () => {
    const identity = { field: "identity", crmValue: null, liveValue: "github.com/ann" } as const;
    const { contactId, runbookId } = researched([TITLE, identity]);
    for (const changes of [[identity], [TITLE, identity]]) {
      await expectRefusal([contactId, runbookId, changes], 400, {
        reason: "identity_not_supported",
        field: "identity",
      });
    }
  });

  it("two chosen changes, one of them invalid", async () => {
    const { contactId, runbookId, linkedin } = researched();
    updateIdentity(linkedin, { bio: "On leave." });
    for (const changes of [[TITLE, BIO], [BIO, TITLE]]) {
      await expectRefusal([contactId, runbookId, changes], 409, { reason: "contact_changed", field: "bio" });
    }
  });

  it("an earlier write is undone when a later one can't be made", async () => {
    const elsewhere = { ...CHANNEL, liveValue: "newsletter" };
    const { contactId, runbookId } = researched([COMPANY, elsewhere]);
    await expectRefusal([contactId, runbookId, [COMPANY, elsewhere]], 409, { reason: "channel_not_an_account" });
  });

  it("the new primary account would hide the new bio behind its own", async () => {
    const { contactId, runbookId, x } = researched();
    updateIdentity(x, { bio: "Dogs." });
    await expectRefusal([contactId, runbookId, [BIO, CHANNEL]], 409, { reason: "changes_conflict", field: "bio" });
  });

  it("the suggested channel is an inactive account, or could be two", async () => {
    const byName = { ...CHANNEL, liveValue: "x" };
    const { contactId, runbookId, x } = researched([byName]);
    updateIdentity(x, { isActive: 0 });
    await expectRefusal([contactId, runbookId, [byName]], 409, { reason: "channel_not_an_account" });
    updateIdentity(x, { isActive: 1 });
    createIdentity({ contactId, platform: "x", platformUserId: "3", platformHandle: "ann2" });
    await expectRefusal([contactId, runbookId, [byName]], 409, { reason: "channel_not_an_account" });
  });

  it("the bio shown comes from an inactive account", async () => {
    const { contactId, runbookId, linkedin } = researched([BIO]);
    updateIdentity(linkedin, { isActive: 0 });
    await expectRefusal([contactId, runbookId, [BIO]], 409, { reason: "bio_from_inactive_account", field: "bio" });

    // The research reads active accounts only, so it found no bio.
    const unseen = { ...BIO, crmValue: null };
    const later = research(contactId, [unseen]);
    await expectRefusal([contactId, later, [unseen]], 409, { reason: "contact_changed", field: "bio" });
  });

  it("there is no company for the title, or no account for the bio", async () => {
    const changes = [
      { ...TITLE, crmValue: null },
      { ...BIO, crmValue: null },
    ];
    const contactId = createContact({ name: "Bo" }).id;
    const runbookId = research(contactId, changes);
    await expectRefusal([contactId, runbookId, [changes[0]]], 409, { reason: "title_needs_company" });
    await expectRefusal([contactId, runbookId, [changes[1]]], 409, { reason: "no_account_for_bio" });

    // An ordinary edit would store the company and report the bio as not stored.
    const both = [{ ...COMPANY, crmValue: null }, changes[1]];
    const later = research(contactId, both);
    await expectRefusal([contactId, later, both], 409, { reason: "no_account_for_bio", field: "bio" });
  });

  it("the body is not a list of distinct, complete changes", async () => {
    const { contactId, runbookId } = researched();
    const before = everyRow();
    for (const changes of [
      undefined,
      [],
      [{ field: "title", liveValue: TITLE.liveValue }],
      [{ ...TITLE, liveValue: "x".repeat(1_001) }],
      [{ ...TITLE, index: 1 }],
      [TITLE, TITLE],
    ]) {
      expect(await apply(contactId, runbookId, changes)).toMatchObject({ status: 400, body: { code: "VALIDATION_ERROR" } });
    }
    expect(everyRow()).toEqual(before);
  });
});

describe("a private runbook", () => {
  it("gives the same answer to a right and a wrong guess until private content is asked for", async () => {
    const { contactId, runbookId } = researched([TITLE], "local_only");
    const right = await expectRefusal([contactId, runbookId, [TITLE]], 409, { reason: "runbook_private" });
    const wrong = { ...TITLE, liveValue: "Owner" };
    expect(await apply(contactId, runbookId, [wrong])).toEqual(right);
    expect(await apply(contactId, runbookId, [{ ...wrong, field: "identity" }])).toEqual(right);

    const ask = "?includeLocalOnly=true";
    await expectRefusal([contactId, runbookId, [wrong], ask], 409, { reason: "suggestion_mismatch" });
    expect((await apply(contactId, runbookId, [TITLE], ask)).body.outcome).toBe("applied");
  });
});

describe("freshness after applying", () => {
  it("a fresh runbook stays fresh, and another edit still makes it stale", async () => {
    const { contactId, runbookId } = researched();
    expect((await apply(contactId, runbookId, [COMPANY, TITLE, BIO])).body.freshness).toBe("fresh");
    updateContact(contactId, { title: "Freelancer" });
    expect(freshness(contactId)).toBe("stale");
  });

  it("a stale runbook stays stale, for whichever reason", async () => {
    const edited = researched();
    updateContact(edited.contactId, { name: "Ann Lee" });
    expect((await apply(edited.contactId, edited.runbookId, [TITLE])).body).toMatchObject({
      outcome: "applied",
      freshness: "stale",
    });

    resetCoreTables();
    const answered = researched();
    db.insert(interactions)
      .values({
        id: nanoid(),
        contactId: answered.contactId,
        interactionType: "reply",
        direction: "inbound",
        occurredAt: NOW + 90,
        source: "test",
        createdAt: NOW + 90,
      })
      .run();
    expect((await apply(answered.contactId, answered.runbookId, [TITLE])).body.freshness).toBe("stale");
  });

  it("an expired runbook can still be applied, and stays expired", async () => {
    const { contactId, runbookId } = researched();
    db.update(contactRunbooks).set({ expiresAt: NOW }).where(eq(contactRunbooks.id, runbookId)).run();
    expect((await apply(contactId, runbookId, [TITLE])).body).toMatchObject({ outcome: "applied", freshness: "expired" });
  });
});
