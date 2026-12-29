import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { sqlite } from "@/lib/db/client";
import { listContactEmployments } from "@/lib/db/queries/contact-employments";
import { createOrg, ensureOrgByDomain } from "@/lib/db/queries/orgs";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { databaseRows, resetCoreTables } from "@/test/db";

type Row = Record<string, unknown>;
type Field = Row & { field: string; outcome: string };
type Answer = Row & { fields: Field[]; organizations?: Row[]; fieldsUpdated: string[]; warnings?: string[] };

const EVIDENCE = { evidenceUrl: "https://example.com/profile" };
const PROFILE = { headline: "Builder", location: "Hanoi", website: "https://w.example", bio: "Builds." };

const call = (tool: string, input: Row) => invokeAgentTool(tool, input) as Promise<Row>;
const enrich = (input: Row) => call("enrich_contact", input) as Promise<Answer>;
const refusal = (input: Row) =>
  call("enrich_contact", input).then(
    () => { throw new Error("the call was expected to fail"); },
    (error: { code: string; message: string; details: { fields: Field[] } }) => error,
  );

async function person(input: Row = {}, account?: string): Promise<string> {
  const platform = account ? { platform: "x", platformUserId: account, platformHandle: account } : {};
  return (await call("create_contact", { name: "Ann One", ...platform, ...input })).id as string;
}

async function owner(): Promise<string> {
  const id = await person({ name: "Olga Owner" });
  await call("update_contact", { contactId: id, is_self: true });
  return id;
}

/** Every state a field can meet, as a contact and a call, with what the answer has to say. */
const CASES: { name: string; setUp: () => Promise<string>; send: Row; expected: Row[] }[] = [
  { name: "company, new organization", setUp: () => person(), send: { company: " Acme  Corp " },
    expected: [{ field: "company", outcome: "written", stored: "Acme Corp", job: { orgName: "Acme Corp", isCurrent: true } }] },
  { name: "company, in other capitals", setUp: () => person({ company: "Acme" }), send: { company: "ACME" },
    expected: [{ field: "company", outcome: "already_present", stored: "Acme" }] },
  { name: "company, another one", setUp: () => person({ company: "Globex" }), send: { company: "Acme" },
    expected: [{ field: "company", outcome: "kept_existing", stored: "Globex" }] },
  { name: "company, blank", setUp: () => person(), send: { company: "  " },
    expected: [{ field: "company", outcome: "refused", reason: "blank" }] },
  { name: "title without a job", setUp: () => person(), send: { title: "CTO" },
    expected: [{ field: "title", outcome: "missing_dependency", missing: "company" }] },
  { name: "title with a company", setUp: () => person(), send: { title: " CTO ", company: "Acme" },
    expected: [{ field: "company", outcome: "written" }, { field: "title", outcome: "written", stored: "CTO", job: { orgName: "Acme" } }] },
  { name: "title on the current job", setUp: () => person({ company: "Globex" }), send: { title: "CTO" },
    expected: [{ field: "title", outcome: "written", job: { orgName: "Globex" } }] },
  { name: "title, the same", setUp: () => person({ company: "Globex", title: "CTO" }), send: { title: "CTO " },
    expected: [{ field: "title", outcome: "already_present", stored: "CTO" }] },
  { name: "title, another one", setUp: () => person({ company: "Globex", title: "CTO" }), send: { title: "CEO" },
    expected: [{ field: "title", outcome: "kept_existing", stored: "CTO", job: { orgName: "Globex" } }] },
  { name: "title, blank", setUp: () => person({ company: "Globex" }), send: { title: " " },
    expected: [{ field: "title", outcome: "refused", reason: "blank" }] },
  { name: "title with another company, on a job without a title", setUp: () => person({ company: "Globex" }), send: { company: "Acme", title: "CTO" },
    expected: [{ field: "company", outcome: "kept_existing", stored: "Globex", job: { title: null } }, { field: "title", outcome: "missing_dependency", missing: "company" }] },
  { name: "title with another company, on a job with a title", setUp: () => person({ company: "Globex", title: "Chair" }), send: { company: "Acme", title: "CTO" },
    expected: [{ field: "company", outcome: "kept_existing", stored: "Globex" }, { field: "title", outcome: "kept_existing", stored: "Chair", job: { orgName: "Globex" } }] },
  { name: "title with the same company, in other capitals", setUp: () => person({ company: "Acme" }), send: { company: "ACME", title: "CTO" },
    expected: [{ field: "company", outcome: "already_present", stored: "Acme" }, { field: "title", outcome: "written", stored: "CTO", job: { orgName: "Acme" } }] },
  { name: "title with the company of a past job",
    setUp: () => person({ employments: [{ orgName: "Acme", isCurrent: false }, { orgName: "Globex", isCurrent: true }] }), send: { company: "Acme", title: "CTO" },
    expected: [{ field: "company", outcome: "kept_existing", stored: "Globex" }, { field: "title", outcome: "missing_dependency", missing: "company" }] },
  { name: "title with a blank company", setUp: () => person({ company: "Globex" }), send: { company: " ", title: "CTO" },
    expected: [{ field: "company", outcome: "refused", reason: "blank" }, { field: "title", outcome: "written", job: { orgName: "Globex" } }] },
  { name: "title with a job that is only observed", setUp: () => person(),
    send: { title: "CTO", employmentObservations: [{ orgName: "Acme", title: "CTO", isCurrent: true, ...EVIDENCE }] },
    expected: [{ field: "title", outcome: "missing_dependency", missing: "company" },
      { field: "employmentObservations", index: 0, outcome: "written", changed: ["job"], job: { orgName: "Acme" } }] },
  { name: "a job that an observation ends in the same call", setUp: () => person(),
    send: { title: "CTO", company: "Acme", employmentObservations: [{ orgName: "Acme", title: "CTO", isCurrent: false, ...EVIDENCE }] },
    expected: [{ field: "company", outcome: "written", job: { isCurrent: false } }, { field: "title", outcome: "written", job: { isCurrent: false } },
      { field: "employmentObservations", outcome: "written", changed: ["isCurrent", "evidence"], job: { isCurrent: false } }] },
  { name: "email and phone, new", setUp: () => person(), send: { email: " Ann@x.example ", phone: "+84 90" },
    expected: [{ field: "email", outcome: "written", stored: "Ann@x.example" }, { field: "phone", outcome: "written", stored: "+84 90" }] },
  { name: "email and phone, written differently", setUp: () => person({ email: "Ann@x.example", phone: "+84 90" }), send: { email: "ann@x.example", phone: "+8490" },
    expected: [{ field: "email", outcome: "already_present", stored: "Ann@x.example" }, { field: "phone", outcome: "already_present", stored: "+84 90" }] },
  { name: "email and phone, others", setUp: () => person({ email: "ann@x.example", phone: "+84 90" }), send: { email: "b@x.example", phone: "+1 555" },
    expected: [{ field: "email", outcome: "kept_existing", stored: "ann@x.example" }, { field: "phone", outcome: "kept_existing", stored: "+84 90" }] },
  { name: "email and phone, blank", setUp: () => person(), send: { email: "  ", phone: " " },
    expected: [{ field: "email", outcome: "refused", reason: "blank" }, { field: "phone", outcome: "refused", reason: "blank" }] },
  { name: "phone without a digit, another one", setUp: () => person({ phone: "call me" }), send: { phone: "ask Bob" },
    expected: [{ field: "phone", outcome: "kept_existing", stored: "call me" }] },
  { name: "a known second address", setUp: () => person({ channels: [
      { channelType: "email", value: "ann@x.example", isPrimary: true }, { channelType: "email", value: "ann2@x.example" }] }), send: { email: "ANN2@x.example" },
    expected: [{ field: "email", outcome: "already_present", stored: "ann2@x.example" }] },
  { name: "profile without an account", setUp: () => person(), send: PROFILE,
    expected: Object.keys(PROFILE).map((field) => ({ field, outcome: "missing_dependency", missing: "platform_identity" })) },
  { name: "profile with an account", setUp: () => person({}, "ann"), send: PROFILE,
    expected: Object.entries(PROFILE).map(([field, stored]) => ({ field, outcome: "written", stored })) },
  { name: "profile, blank", setUp: () => person({}, "ann"), send: { headline: " " },
    expected: [{ field: "headline", outcome: "refused", reason: "blank" }] },
  { name: "profile, a value given at creation", setUp: () => person({ headline: "First" }), send: { headline: "Second" },
    expected: [{ field: "headline", outcome: "kept_existing", stored: "First" }] },
  { name: "tags", setUp: async () => { const id = await person(); await enrich({ contactId: id, tags: ["a"] }); return id; }, send: { tags: ["a", "b", "b"] },
    expected: [{ field: "tags", outcome: "written", added: ["b"], alreadyPresent: ["a"] }] },
  { name: "tags, none", setUp: () => person(), send: { tags: [] }, expected: [{ field: "tags", outcome: "refused", reason: "blank" }] },
  { name: "aliases", setUp: () => person(), send: { aliases: ["Annie", "ann ONE"] },
    expected: [{ field: "aliases", outcome: "written", added: ["Annie"], alreadyPresent: ["ann ONE"] }] },
  { name: "metadata", setUp: async () => { const id = await person(); await enrich({ contactId: id, metadata: { same: [1], other: "hidden" } }); return id; },
    send: { metadata: { same: [1], other: "new", more: 1 } },
    expected: [{ field: "metadata", outcome: "written", keys: ["same", "other", "more"] }] },
  { name: "metadata, empty", setUp: () => person(), send: { metadata: {} },
    expected: [{ field: "metadata", outcome: "refused", reason: "blank" }] },
  { name: "metadata, partly what Signals writes itself", setUp: () => person(), send: { metadata: { more: 1, agentEnrichment: 1 } },
    expected: [{ field: "metadata", outcome: "written", keys: ["more"], notStored: ["agentEnrichment"] }] },
  { name: "metadata that Signals writes itself", setUp: () => person(), send: { metadata: { agentEnrichment: 1 } },
    expected: [{ field: "metadata", outcome: "refused", reason: "not_stored", notStored: ["agentEnrichment"] }] },
  { name: "observed emails", setUp: () => person({ email: "ann@x.example" }), send: { observedEmails: [
      { address: "ann@x.example", evidenceText: "a", ...EVIDENCE }, { address: "ann@x.example", evidenceText: "a", ...EVIDENCE }, { address: "b@x.example", evidenceText: "b", ...EVIDENCE }] },
    expected: [{ field: "observedEmails", index: 0, outcome: "written", changed: ["evidence"], stored: "ann@x.example" },
      { field: "observedEmails", index: 1, outcome: "already_present" }, { field: "observedEmails", index: 2, outcome: "written", changed: ["address"], stored: "b@x.example" }] },
  { name: "observed job with another end", setUp: async () => { const id = await person(); await enrich({ contactId: id, employmentObservations: [
      { orgName: "Acme", title: "CTO", startedAt: 1, endedAt: 5, isCurrent: false, ...EVIDENCE }] }); return id; },
    send: { employmentObservations: [{ orgName: "Acme", title: "CTO", startedAt: 1, endedAt: 9, isCurrent: false, ...EVIDENCE }] },
    expected: [{ field: "employmentObservations", index: 0, outcome: "kept_existing", kept: ["endedAt"], job: { endedAt: 5 } }] },
  { name: "connection without an owner", setUp: () => person(), send: { linkedinConnection: true },
    expected: [{ field: "linkedinConnection", outcome: "missing_dependency", missing: "owner" }] },
  { name: "connection with an owner", setUp: async () => { await owner(); return person(); }, send: { linkedinConnection: true },
    expected: [{ field: "linkedinConnection", outcome: "written" }] },
  { name: "connection of the owner", setUp: owner, send: { linkedinConnection: true },
    expected: [{ field: "linkedinConnection", outcome: "refused", reason: "is_owner" }] },
];

/** Ids of organizations that the call created: a dry run can't know them. */
function withoutCreatedIds(answer: Answer): Row {
  const created = new Set(answer.organizations?.filter((org) => org.result === "created").map((org) => org.orgId));
  const { dryRun: _dryRun, ...rest } = answer;
  return JSON.parse(JSON.stringify(rest, (key, value: unknown) => (key === "orgId" && created.has(value) ? undefined : value))) as Row;
}

describe("enrich_contact says what happened to each field (#749)", () => {
  beforeEach(() => resetCoreTables());

  it.each(CASES)("$name", async ({ setUp, send, expected }) => {
    const contactId = await setUp();

    const answer = await enrich({ contactId, ...send });

    expect(answer.fields).toMatchObject(expected);
    expect(answer.fields).toHaveLength(expected.length);
  });

  it.each(CASES)("shows nothing that get_contact doesn't: $name", async ({ setUp, send }) => {
    const contactId = await setUp();

    const answer = await enrich({ contactId, ...send });

    const shown = (await call("get_contact", { contactId })) as Row & { channels: Row[]; employments: Row[] };
    const values = [shown.headline, shown.location, shown.website, shown.bio, shown.title,
      ...shown.channels.map((channel) => channel.value), ...shown.employments.flatMap((job) => [job.orgName, job.title])];
    for (const field of answer.fields) {
      if (field.stored !== undefined) expect(values, field.field).toContain(field.stored);
      if (field.job) expect(shown.employments).toContainEqual(expect.objectContaining(field.job as Row));
    }
    expect(JSON.stringify(answer)).not.toContain("hidden");
  });

  it.each(CASES)("a dry run gives the same answer and stores nothing: $name", async ({ setUp, send }) => {
    const contactId = await setUp();
    const before = databaseRows();

    const dry = await enrich({ contactId, ...send, dryRun: true });

    expect(databaseRows()).toEqual(before);
    expect(dry.dryRun).toBe(true);
    const real = await enrich({ contactId, ...send });
    expect(real).not.toHaveProperty("dryRun");
    expect(withoutCreatedIds(dry)).toEqual(withoutCreatedIds(real));
    for (const org of dry.organizations ?? []) if (org.result === "created") expect(org).not.toHaveProperty("orgId");
  });

  it.each(CASES)("strict stores all or nothing: $name", async ({ setUp, send, expected }) => {
    const contactId = await setUp();
    const before = databaseRows();
    const missing = expected.filter((field) => field.outcome === "missing_dependency");
    if (missing.length === 0) {
      expect((await enrich({ contactId, ...send, strict: true })).fields).toMatchObject(expected);
      return;
    }

    const error = await refusal({ contactId, ...send, strict: true });

    expect(error.code).toBe("MISSING_DEPENDENCY");
    expect(error.details.fields.filter((field) => field.outcome === "missing_dependency")).toMatchObject(missing);
    expect(error.details.fields.map((field) => field.outcome).filter((outcome) => outcome !== "missing_dependency"))
      .toEqual(Array(expected.length - missing.length).fill("not_applied"));
    expect(databaseRows()).toEqual(before);
    expect(await refusal({ contactId, ...send, strict: true, dryRun: true })).toMatchObject({ code: error.code, message: error.message, details: error.details });
  });

  it("leaves a blank email and phone out of fieldsUpdated", async () => {
    const contactId = await person();
    expect((await enrich({ contactId, email: "  ", phone: " ", tags: ["a"] })).fieldsUpdated).toEqual(["tags"]);
  });

  it("stores nothing for empty metadata and doesn't list it", async () => {
    const contactId = await person();
    const before = databaseRows();
    expect((await enrich({ contactId, metadata: {} })).fieldsUpdated).toEqual([]);
    expect(databaseRows()).toEqual(before);
  });

  it.each([{ dryRun: true }, { dryRun: false }, { dryRun: true, strict: true }, { dryRun: false, strict: true }])(
    "gives the same answer whether or not a contact has notes, and whether or not a guess is right: %o", async (mode) => {
      const answers: Row[] = [];
      for (const notes of ["likes tea", "likes coffee", undefined]) {
        const contactId = await person({ name: `Guess ${answers.length}`, ...(notes ? { notes } : {}) });
        const { contactId: _id, contactName: _name, ...answer } = await enrich({ contactId, metadata: { notes: "likes tea" }, ...mode });
        answers.push(answer);
      }
      expect(answers[0].fields).toEqual([{ field: "metadata", outcome: "written", keys: ["notes"] }]);
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[2]).toEqual(answers[0]);
    });

  describe.each([
    { stored: ["Acme", "Globex"], startedAt: undefined }, { stored: ["Globex", "Acme"], startedAt: undefined },
    { stored: ["Acme", "Globex"], startedAt: 100 }, { stored: ["Globex", "Acme"], startedAt: 100 },
  ])("with two current jobs of the same second: $stored, both with start $startedAt", ({ stored: [first, second], startedAt }) => {
    describe.each([
      { name: "neither has a title", titles: [undefined, undefined], outcome: "written", title: "CTO", after: ["CTO", null] },
      { name: "the second has a title", titles: [undefined, "PM"], outcome: "written", title: "CTO", after: ["CTO", "PM"] },
      { name: "the first has a title", titles: ["PM", undefined], outcome: "kept_existing", title: "PM", after: ["PM", null] },
    ])("$name", ({ titles, outcome, title, after }) => {
      it.each([{ dryRun: true }, { dryRun: true, strict: true }, {}, { strict: true }])("the answer, the rows and get_contact name the same job: %o", async (mode) => {
        const contactId = await person({ employments: [first, second].map((orgName, at) => ({ orgName, title: titles[at], startedAt, isCurrent: true })) });
        sqlite.prepare("update contact_employments set created_at = 1000 where contact_id = ?").run(contactId);
        const before = databaseRows();

        const answer = await enrich({ contactId, title: "CTO", ...mode });

        expect(answer.fields).toMatchObject([{ field: "title", outcome, stored: title, job: { orgName: first, title } }]);
        expect(answer.fieldsUpdated).toEqual(outcome === "written" ? ["title"] : []);
        if ("dryRun" in mode) return expect(databaseRows()).toEqual(before);
        expect(sqlite.prepare("select title from contact_employments where contact_id = ? order by rowid").pluck().all(contactId)).toEqual(after);
        expect(await call("get_contact", { contactId })).toMatchObject({ company: first, title });
      });
    });
  });

  it.each([
    { name: "a job without a title", setUp: () => person({ company: "Globex" }), titles: [null] },
    { name: "a past job at the company that was sent", titles: [null, null],
      setUp: () => person({ employments: [{ orgName: "Acme", isCurrent: false }, { orgName: "Globex", isCurrent: true }] }) },
    { name: "another company whose Latin letters are the same", setUp: () => person({ company: "東芝 AG" }), titles: [null], company: "日立 AG" },
  ])("a title sent with a company goes to no job at another one: $name", async ({ setUp, titles, company = "Acme" }) => {
    const contactId = await setUp();

    const answer = await enrich({ contactId, company, title: "CTO" });

    expect(listContactEmployments(contactId).map((job) => job.title)).toEqual(titles);
    expect(answer.fieldsUpdated).toEqual([]);
    expect(answer.warnings).toEqual(["title not stored: the contact's current job is at another company than the one sent with it"]);
  });

  const SPELLINGS = ["Acme", "Acme Inc", "Acme Inc."];
  it.each(SPELLINGS.flatMap((known) => SPELLINGS.flatMap((company) => [{ known, company }, { known, company, strict: true }])))(
    "a title sent with the same company in another spelling is stored: %o", async ({ known, ...sent }) => {
      const contactId = await person({ company: known });

      const answer = await enrich({ contactId, title: "CTO", ...sent });

      expect(answer.fields).toMatchObject([
        { field: "company", outcome: "already_present", stored: known },
        { field: "title", outcome: "written", stored: "CTO" },
      ]);
      expect(answer.warnings).toBeUndefined();
      expect(listContactEmployments(contactId).map((job) => job.title)).toEqual(["CTO"]);
    });
});

describe("enrich_contact and organizations (#749)", () => {
  beforeEach(() => resetCoreTables());

  describe.each([{ at: 0 }, { at: 1 }])("two organizations are called Acme, and the job is at number $at", ({ at }) => {
    const jobAtAcme = () => {
      // The email scan adds the second one: it looks only for the domain.
      const ids = [createOrg({ name: "Acme" }).id, ensureOrgByDomain("acme.com").id];
      expect(orgNames()).toEqual(["Acme", "Acme"]);
      return person({ employments: [{ orgId: ids[at], isCurrent: true }] });
    };

    it.each(["Acme", " acme "].flatMap((company) => [{ dryRun: true }, { dryRun: true, strict: true }, {}, { strict: true }].map((mode) => ({ company, ...mode }))))(
      "%o is the company of the contact", async (send) => {
        const contactId = await jobAtAcme();
        const before = databaseRows();

        const answer = await enrich({ contactId, title: "CTO", ...send });

        expect(answer.fields).toMatchObject([
          { field: "company", outcome: "already_present", stored: "Acme", job: { title: "CTO" } },
          { field: "title", outcome: "written", stored: "CTO", job: { orgName: "Acme" } },
        ]);
        if ("dryRun" in send) return expect(databaseRows()).toEqual(before);
        expect(await call("get_contact", { contactId })).toMatchObject({ company: "Acme", title: "CTO" });
        expect(listContactEmployments(contactId)).toHaveLength(1);
      });

    it("a company with another name is still refused with strict", async () => {
      const contactId = await jobAtAcme();
      const before = databaseRows();
      const error = await refusal({ contactId, company: "Acme Labs", title: "CTO", strict: true });
      expect(error.details.fields[1]).toEqual({ field: "title", outcome: "missing_dependency", missing: "company" });
      expect(databaseRows()).toEqual(before);
      expect((await enrich({ contactId, company: "Acme Labs" })).fields).toMatchObject([{ outcome: "kept_existing", stored: "Acme" }]);
    });
  });

  it.each([{ dryRun: true }, { dryRun: false }])("names the current job for the company, when it is there: %o", async (mode) => {
    const jobs = [{ orgName: "Acme", title: "Engineer", startedAt: 100 }, { orgName: "Acme", title: "CTO", startedAt: 200 }];
    const contactId = await person({ employments: jobs });
    expect((await enrich({ contactId, company: "Acme", title: "CTO", ...mode })).fields).toMatchObject([
      { field: "company", outcome: "already_present", job: { title: "CTO" } }, { field: "title", job: { title: "CTO" } }]);

    const elsewhere = await person({ name: "Bo Two", employments: [...jobs, { orgName: "Globex", title: "Chair", startedAt: 300 }] });
    expect((await enrich({ contactId: elsewhere, company: "Acme", ...mode })).fields).toMatchObject([
      { field: "company", outcome: "already_present", stored: "Acme", job: { orgName: "Acme" } }]);
  });
  const orgNames = () => (sqlite.prepare("select name from orgs order by name").all() as { name: string }[]).map((org) => org.name);

  it("names each organization that was found or created", async () => {
    const acme = createOrg({ name: "Acme" });
    const contactId = await person();

    const answer = await enrich({ contactId, company: "acme", employmentObservations: [
      { orgName: "Globex", isCurrent: false, ...EVIDENCE }, { orgName: "ACME", isCurrent: true, ...EVIDENCE }] });

    expect(answer.organizations).toEqual([
      { name: "acme", result: "found", orgId: acme.id, storedName: "Acme" },
      { name: "Globex", result: "created", orgId: expect.any(String), storedName: "Globex" },
    ]);
  });

  it("creates none with createEmployerOrgs: false, and says what is missing", async () => {
    createOrg({ name: "Acme" });
    const contactId = await person();

    const answer = await enrich({ contactId, createEmployerOrgs: false, company: "Globex", title: "CTO", tags: ["a"], employmentObservations: [
      { orgName: "Initech", isCurrent: false, ...EVIDENCE }, { orgName: "acme", title: "PM", isCurrent: false, ...EVIDENCE }] });

    expect(orgNames()).toEqual(["Acme"]);
    expect(answer.fields).toMatchObject([
      { field: "company", outcome: "missing_dependency", missing: "organization" },
      { field: "title", outcome: "missing_dependency", missing: "organization" },
      { field: "tags", outcome: "written" },
      { field: "employmentObservations", index: 0, outcome: "missing_dependency", missing: "organization" },
      { field: "employmentObservations", index: 1, outcome: "written", job: { orgName: "Acme" } },
    ]);
    expect(answer.organizations).toMatchObject([
      { name: "Globex", result: "not_created" }, { name: "Initech", result: "not_created" }, { name: "acme", result: "found" }]);
    expect(answer.warnings).toHaveLength(3);
    expect(answer.experiencesUpserted).toBe(1);
    expect(listContactEmployments(contactId)).toHaveLength(1);
  });

  it("refuses the whole call with strict and createEmployerOrgs: false", async () => {
    const contactId = await person();
    const before = databaseRows();
    const error = await refusal({ contactId, createEmployerOrgs: false, strict: true, company: "Globex", tags: ["a"] });
    expect(error).toMatchObject({ code: "MISSING_DEPENDENCY", message: expect.stringContaining("company (needs organization)") });
    expect(databaseRows()).toEqual(before);
  });

  it("says of a private organization only that it is there, and all of it with the flag", async () => {
    const org = createOrg({ name: "Secret Lab" });
    sqlite.prepare("update orgs set scope = 'local_only' where id = ?").run(org.id);
    const contactId = await person();
    const send = { contactId, company: "secret lab", employmentObservations: [{ orgName: "secret LAB", title: "PM", isCurrent: false, ...EVIDENCE }] };

    for (const dryRun of [true, false]) {
      const text = JSON.stringify(await enrich({ ...send, dryRun }));
      expect(text).toContain('"result":"found"');
      expect(text).not.toContain(org.id);
      expect(text).not.toContain("Secret Lab");
    }
    expect((await enrich(send)).fields[0]).toEqual({ field: "company", outcome: "kept_existing" });
    expect((await enrich({ ...send, includeLocalOnly: true })).fields[0]).toMatchObject({ outcome: "already_present", stored: "Secret Lab", job: { orgId: org.id } });
  });

  it("answers already_present for a shared connection only, and keeps a private one private", async () => {
    const ownerId = await owner();
    const contactId = await person();
    await call("upsert_edge", { srcType: "contact", srcId: ownerId, dstType: "contact", dstId: contactId, edgeType: "connected_to", scope: "local_only" });
    const answer = await enrich({ contactId, linkedinConnection: true });
    const other = await enrich({ contactId: await person(), linkedinConnection: true });
    expect(answer.fields).toEqual([{ field: "linkedinConnection", outcome: "written" }]);
    expect(answer.fields).toEqual(other.fields);
    expect(Object.keys(answer)).toEqual(Object.keys(other));
    const links = (await call("query_graph", { nodeType: "contact", nodeId: contactId, includeLocalOnly: true })).edges as { scope: string }[];
    expect(links.map(({ scope }) => scope)).toEqual(["local_only"]);
    expect((await enrich({ contactId, linkedinConnection: true, includeLocalOnly: true })).fields)
      .toEqual([{ field: "linkedinConnection", outcome: "already_present" }]);
    await call("archive_contact", { contactId, reason: "test" });
    expect((await enrich({ contactId, linkedinConnection: true, includeLocalOnly: true })).fields)
      .toEqual([{ field: "linkedinConnection", outcome: "already_present" }]);
  });
});

describe("enrich_contact refuses a dry run as it refuses the call (#749)", () => {
  beforeEach(() => resetCoreTables());

  it("for a missing contact, an unknown run, a settled run and too many aliases", async () => {
    const contactId = await person();
    const settled = createWorkflowRun({ workflowType: "agent", status: "failed" });
    const calls: [string, Row][] = [
      ["NOT_FOUND", { contactId: "nobody", company: "Acme" }],
      ["NOT_FOUND", { contactId, company: "Acme", linkedinConnection: true, runId: "nobody" }],
      ["CONFLICT", { contactId, company: "Acme", linkedinConnection: true, runId: settled.id }],
    ];
    sqlite.prepare("update contacts set aliases = ? where id = ?").run(JSON.stringify(Array.from({ length: 50 }, (_, n) => `Name ${n}`)), contactId);
    calls.push(["VALIDATION_ERROR", { contactId, company: "Acme", aliases: ["One more"] }]);
    const before = databaseRows();

    for (const [code, input] of calls) {
      const real = await refusal(input);
      const dry = await refusal({ ...input, dryRun: true });
      expect(real.code).toBe(code);
      expect({ code: dry.code, message: dry.message, details: dry.details }).toEqual({ code, message: real.message, details: real.details });
    }
    expect(databaseRows()).toEqual(before);
  });
});
