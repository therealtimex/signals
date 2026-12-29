import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { sqlite } from "@/lib/db/client";
import { createContactEmployment, listContactEmployments } from "@/lib/db/queries/contact-employments";
import { updateContact } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { databaseRows, resetCoreTables } from "@/test/db";

type Row = Record<string, unknown>;
type Answer = Row & { fields: Row[]; warnings?: string[]; organizations?: Row[] };

const PAGE = "https://acme.example/team";
const SOURCE = { evidenceUrl: PAGE, observedAt: 1_700_000_000 };
const VALUES = { company: "Acme", title: "CTO", headline: "Builder", bio: "Builds." };
const NAMES = Object.keys(VALUES) as (keyof typeof VALUES)[];
const ALL_SOURCES = Object.fromEntries(NAMES.map((name) => [name, SOURCE]));
const NO_EVIDENCE = { outcome: "missing_dependency", missing: "evidence" };

const call = (tool: string, input: Row) => invokeAgentTool(tool, input) as Promise<Row>;
const enrich = (input: Row) => call("enrich_contact", input) as Promise<Answer>;
const refusal = (input: Row) => enrich(input).then(
  () => { throw new Error("the call was expected to fail"); },
  (error: { code: string; message: string; details: unknown }) => error,
);
const evidenceOf = async (contactId: string, input: Row = {}) =>
  (await call("get_contact", { contactId, includeEvidence: true, ...input })).evidence;
const metadataOf = (contactId: string) =>
  sqlite.prepare("select metadata from contacts where id = ?").pluck().get(contactId) as string;

async function person(input: Row = {}): Promise<string> {
  return (await call("create_contact", { name: "Ann One", platform: "x", platformUserId: "ann", platformHandle: "ann", ...input })).id as string;
}

function privateOrg(): string {
  const { id } = createOrg({ name: "Hidden Org" });
  sqlite.prepare("update orgs set scope = 'local_only' where id = ?").run(id);
  return id;
}

/** Ids and times differ between two runs of one call. */
const withoutIdsAndTimes = (value: unknown) =>
  JSON.parse(JSON.stringify(value).replace(/[\w-]{21}/g, "id").replace(/\b1[789]\d{8}\b/g, "0")) as unknown;

describe("enrich_contact with required evidence (#847)", () => {
  beforeEach(() => resetCoreTables());

  it.each(NAMES)("doesn't write %s without evidence, and says so", async (name) => {
    const contactId = await person(name === "title" ? { company: "Globex" } : {});
    const before = databaseRows();

    const answer = await enrich({ contactId, [name]: VALUES[name], requireEvidence: [name] });

    expect(answer.fields).toEqual([{ field: name, ...NO_EVIDENCE }]);
    expect(answer).toMatchObject({ fieldsUpdated: [], warnings: [`${name} not stored: requireEvidence asks for evidence, and there is none that can be stored with it`] });
    expect(answer).not.toHaveProperty("organizations");
    expect(databaseRows()).toEqual(before);
  });

  it("writes each field with its evidence, which get_contact returns on request", async () => {
    const contactId = await person();

    const answer = await enrich({ contactId, ...VALUES, requireEvidence: NAMES, fieldSources: ALL_SOURCES });

    expect(answer.fields).toMatchObject(NAMES.map((field) => ({ field, outcome: "written", evidence: "stored" })));
    const [{ orgId }] = listContactEmployments(contactId);
    expect(await evidenceOf(contactId)).toEqual([
      { field: "headline", ...SOURCE }, { field: "bio", ...SOURCE },
      { field: "company", ...SOURCE, orgId, isCurrent: true }, { field: "title", ...SOURCE, orgId, title: "CTO", isCurrent: true },
    ]);
    expect(await call("get_contact", { contactId })).not.toHaveProperty("evidence");
    expect(metadataOf(contactId)).not.toContain(VALUES.bio);
  });

  it("stores evidence that nobody required, with the time of the write", async () => {
    const contactId = await person();
    const from = Math.floor(Date.now() / 1000);

    expect((await enrich({ contactId, bio: "Builds.", fieldSources: { bio: { evidenceUrl: PAGE } } })).fields)
      .toMatchObject([{ outcome: "written", evidence: "stored" }]);

    const [{ observedAt }] = await evidenceOf(contactId) as { observedAt: number }[];
    expect(observedAt).toBeGreaterThanOrEqual(from);
    expect(observedAt).toBeLessThanOrEqual(Date.now() / 1000);
  });

  it("leaves a value that is there already alone, and stores no evidence for it", async () => {
    const contactId = await person(VALUES);
    const before = databaseRows();

    const answer = await enrich({ contactId, ...VALUES, bio: "Other.", requireEvidence: ["title"], fieldSources: { title: SOURCE, bio: SOURCE } });

    expect(answer.fields).toMatchObject([
      { field: "company", outcome: "already_present" }, { field: "title", outcome: "already_present", evidence: "not_stored" },
      { field: "headline", outcome: "already_present" }, { field: "bio", outcome: "kept_existing", evidence: "not_stored" },
    ]);
    expect(answer.fields[0]).not.toHaveProperty("evidence");
    expect(databaseRows()).toEqual(before);
  });

  it("strict stores nothing at all, and a dry run answers like the call", async () => {
    const contactId = await person();
    const input = { contactId, ...VALUES, requireEvidence: NAMES, fieldSources: { company: SOURCE, bio: SOURCE } };
    const before = databaseRows();

    const error = await refusal({ ...input, strict: true });
    expect(error).toMatchObject({ code: "MISSING_DEPENDENCY", details: { fields: [
      { field: "company", outcome: "not_applied" }, { field: "title", ...NO_EVIDENCE },
      { field: "headline", ...NO_EVIDENCE }, { field: "bio", outcome: "not_applied" }] } });
    expect(error.message).toContain("title (needs evidence), headline (needs evidence)");
    expect(await refusal({ ...input, strict: true, dryRun: true })).toMatchObject({ code: error.code, details: error.details });

    const { dryRun, ...dry } = await enrich({ ...input, dryRun: true });
    expect(dryRun).toBe(true);
    expect(databaseRows()).toEqual(before);
    const withoutOrgIds = (answer: Row) => JSON.parse(JSON.stringify(answer, (key, value: unknown) => (key === "orgId" ? undefined : value))) as Row;
    expect(withoutOrgIds(dry)).toEqual(withoutOrgIds(await enrich(input)));
  });

  it("gives the same answer and the same rows with an empty option", async () => {
    const runs = [];
    for (const option of [{}, { requireEvidence: [] }, { requireEvidence: [], fieldSources: {} }]) {
      resetCoreTables();
      const contactId = await person();
      const answer = await enrich({ contactId, ...VALUES, email: "a@x.example", metadata: { k: 1 }, tags: ["t"],
        employmentObservations: [{ orgName: "Globex", title: "PM", isCurrent: false, evidenceUrl: "ftp://files.example/cv" }], ...option });
      runs.push(withoutIdsAndTimes({ answer, rows: databaseRows() }));
    }
    expect(runs[1]).toEqual(runs[0]);
    expect(runs[2]).toEqual(runs[0]);
    expect(JSON.stringify(runs[0])).not.toContain("fieldProvenance");
  });

  const NO_ADDRESS = ["ftp://files.example/cv", "javascript:alert(1)", "https://ann:secret@acme.example/", "https://www.linkedin.com/authwall?x=1",
    "https://acme.example/a b", `https://acme.example/${"a".repeat(2_048)}`];

  it.each(NO_ADDRESS)("refuses a source that is no readable web address: %s", async (evidenceUrl) => {
    const contactId = await person();
    const before = databaseRows();
    expect(await refusal({ contactId, bio: "Builds.", fieldSources: { bio: { evidenceUrl } } })).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(databaseRows()).toEqual(before);
  });

  it("refuses a source for a field that can't have one", async () => {
    expect(await refusal({ contactId: await person(), location: "Hanoi", fieldSources: { location: SOURCE } })).toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it.each(NO_ADDRESS)("an observed job needs such an address only when it is required: %s", async (evidenceUrl) => {
    const contactId = await person();
    const employmentObservations = [{ orgName: "Globex", isCurrent: true, evidenceUrl }, { orgName: "Acme", title: "CTO", isCurrent: true, evidenceUrl: PAGE }];

    const answer = await enrich({ contactId, employmentObservations, requireEvidence: ["employmentObservations"] });

    expect(answer.fields).toMatchObject([
      { field: "employmentObservations", index: 0, ...NO_EVIDENCE }, { field: "employmentObservations", index: 1, outcome: "written" }]);
    expect(answer.organizations).toMatchObject([{ name: "Acme" }]);
    expect(sqlite.prepare("select name from orgs").pluck().all()).toEqual(["Acme"]);
    expect((await enrich({ contactId, employmentObservations })).fields).toMatchObject([{ index: 0, outcome: "written" }, { index: 1 }]);
    expect(await evidenceOf(contactId)).toEqual([
      { field: "employmentObservations", evidenceUrl: PAGE, observedAt: expect.any(Number), orgId: expect.any(String), isCurrent: true }]);
  });

  it.each(["company", "title"] as const)("an observed job needs it as well when %s is named, because it can set that", async (name) => {
    const contactId = await person();
    const jobWith = (evidenceUrl: string) => ({ contactId, [name]: VALUES[name], requireEvidence: [name],
      employmentObservations: [{ orgName: "Acme", title: "CTO", isCurrent: true, evidenceUrl }] });
    const before = databaseRows();

    const answer = await enrich(jobWith("ftp://files.example/cv"));
    expect(answer.fields).toEqual([{ field: name, ...NO_EVIDENCE }, { field: "employmentObservations", index: 0, ...NO_EVIDENCE }]);
    expect(databaseRows()).toEqual(before);
    expect(await call("get_contact", { contactId })).toMatchObject({ company: null, title: null });

    // Spaces around it are no part of an address, in fieldSources neither.
    expect((await enrich(jobWith(` ${PAGE} `))).fields).toMatchObject([NO_EVIDENCE, { index: 0, outcome: "written" }]);
    expect(await call("get_contact", { contactId })).toMatchObject({ company: "Acme", title: "CTO" });
    expect(await evidenceOf(contactId)).toMatchObject([{ field: "employmentObservations", evidenceUrl: PAGE }]);
  });

  it("tells agents the rule for the address", () => {
    const { properties } = AGENT_TOOLS.enrich_contact.parameters as { properties: { fieldSources: { properties: Row } } };
    for (const name of NAMES) {
      expect(properties.fieldSources.properties[name]).toMatchObject({ properties: { evidenceUrl: { description: expect.stringContaining("http(s)") } } });
    }
  });

  describe.each([{}, { createEmployerOrgs: false }, { createEmployerOrgs: true }])("a title whose company has no evidence: %o", (option) => {
    const send = { company: "Acme", title: "CTO", requireEvidence: ["company", "title"], fieldSources: { title: SOURCE }, ...option };

    it("goes to no other job of the contact", async () => {
      const contactId = await person({ company: "Globex" });
      const before = databaseRows();
      expect((await enrich({ contactId, ...send })).fields).toMatchObject([
        { field: "company", outcome: "kept_existing", stored: "Globex" },
        { field: "title", outcome: "missing_dependency", missing: "company", evidence: "not_stored" }]);
      expect(databaseRows()).toEqual(before);
    });

    it.each([false, true])("isn't stored without a job, company known: %s", async (isKnown) => {
      if (isKnown) createOrg({ name: "Acme" });
      const contactId = await person();
      const before = databaseRows();
      const answer = await enrich({ contactId, ...send });
      expect(answer.fields).toMatchObject([{ field: "company", ...NO_EVIDENCE }, { field: "title", outcome: "missing_dependency", missing: "company" }]);
      expect(answer).not.toHaveProperty("organizations");
      expect(databaseRows()).toEqual(before);
    });
  });

  describe("a caller's metadata", () => {
    it.each([{ more: 1 }, {}])("can't set evidence: with %o", async (more) => {
      const contactId = await person();
      await enrich({ contactId, bio: "Builds.", fieldSources: { bio: SOURCE } });
      const stored = (JSON.parse(metadataOf(contactId)) as Row).fieldProvenance;
      sqlite.prepare("update contacts set metadata = '{}' where id = ?").run(contactId);

      const [field] = (await enrich({ contactId, metadata: { fieldProvenance: stored, ...more } })).fields;

      expect(field).toEqual({ field: "metadata", ...("more" in more ? { outcome: "written", keys: ["more"] } : { outcome: "refused", reason: "not_stored" }), notStored: ["fieldProvenance"] });
      expect(await evidenceOf(contactId)).toEqual([]);
      expect(metadataOf(contactId)).not.toContain(PAGE);
    });

    it.each(["right", "other", null])("can't change or drop it, and a guess isn't confirmed: %s", async (guess) => {
      const contactId = await person();
      await enrich({ contactId, bio: "Builds.", fieldSources: { bio: SOURCE } });
      const stored = (JSON.parse(metadataOf(contactId)) as Row).fieldProvenance;

      const [field] = (await enrich({ contactId, metadata: { k: 1, fieldProvenance: guess === "right" ? stored : guess } })).fields;

      expect(field).toEqual({ field: "metadata", outcome: "written", keys: ["k"], notStored: ["fieldProvenance"] });
      expect(await evidenceOf(contactId)).toEqual([{ field: "bio", ...SOURCE }]);
    });

    it("no other update of the contact sets, changes or drops it", async () => {
      const contactId = await person();
      const forged = JSON.stringify({ k: 1, fieldProvenance: { bio: { evidenceUrl: "https://other.example/" } } });
      updateContact(contactId, { metadata: forged });
      expect(JSON.parse(metadataOf(contactId))).toEqual({ k: 1 });

      await enrich({ contactId, bio: "Builds.", fieldSources: { bio: SOURCE } });
      for (const metadata of [forged, "{}", null]) {
        updateContact(contactId, { metadata });
        expect(await evidenceOf(contactId)).toEqual([{ field: "bio", ...SOURCE }]);
      }

      sqlite.prepare("update contacts set metadata = 'no json' where id = ?").run(contactId);
      updateContact(contactId, { metadata: forged });
      expect(JSON.parse(metadataOf(contactId))).toMatchObject({ k: 1 });
      expect(metadataOf(contactId)).not.toContain("fieldProvenance");
    });

    it("sent in the same call keeps the evidence and the other keys", async () => {
      const contactId = await person();
      await enrich({ contactId, metadata: { k: 1 }, headline: "H", fieldSources: { headline: SOURCE } });
      await enrich({ contactId, bio: "B", fieldSources: { bio: SOURCE } });
      expect(await evidenceOf(contactId)).toEqual([{ field: "headline", ...SOURCE }, { field: "bio", ...SOURCE }]);
      expect(JSON.parse(metadataOf(contactId))).toMatchObject({ k: 1 });
    });

    it("that can't be read has no evidence and gets none", async () => {
      const contactId = await person();
      sqlite.prepare("update contacts set metadata = 'no json' where id = ?").run(contactId);
      const send = { contactId, bio: "Builds.", fieldSources: { bio: SOURCE } };
      expect((await enrich({ ...send, requireEvidence: ["bio"] })).fields).toEqual([{ field: "bio", ...NO_EVIDENCE, evidence: "not_stored" }]);
      expect((await enrich(send)).fields).toMatchObject([{ field: "bio", outcome: "written", evidence: "not_stored" }]);
      expect(await evidenceOf(contactId)).toEqual([]);
      expect(metadataOf(contactId)).toBe("no json");
    });
  });

  describe("a required headline or bio in the profile of metadata", () => {
    const PROFILE = { headline: "Builder", bio: "Builds." };
    const HELD_BACK = { field: "metadata", outcome: "refused", reason: "not_stored", notStored: ["contactProfile"] };
    const required = { requireEvidence: ["headline", "bio"] };
    const withoutAccount = { platform: undefined, platformUserId: undefined, platformHandle: undefined };
    const profileOf = (contactId: string) => call("get_contact", { contactId });
    const storedProfile = (contactId: string) => (JSON.parse(metadataOf(contactId) ?? "{}") as Row).contactProfile;

    describe.each([["with an account", {}], ["without an account", withoutAccount]])("%s", (_name, account) => {
      it("isn't written when only metadata has it, and strict fails", async () => {
        const contactId = await person(account);
        const before = databaseRows();
        const input = { contactId, metadata: { contactProfile: PROFILE }, ...required };

        const answer = await enrich(input);

        expect(answer.fields).toEqual([{ field: "headline", ...NO_EVIDENCE }, { field: "bio", ...NO_EVIDENCE }, HELD_BACK]);
        expect(answer).toMatchObject({ fieldsUpdated: [], warnings: [expect.stringContaining("headline not stored"), expect.stringContaining("bio not stored")] });
        expect(databaseRows()).toEqual(before);
        expect(await profileOf(contactId)).toMatchObject({ headline: null, bio: null });
        expect(await enrich({ ...input, dryRun: true })).toEqual({ ...answer, dryRun: true });
        expect(await refusal({ ...input, strict: true })).toMatchObject({ code: "MISSING_DEPENDENCY" });
      });

      it("isn't written beside its own field without evidence, and the rest of metadata is", async () => {
        const contactId = await person(account);
        const input = { contactId, bio: "Builds.", metadata: { k: 1, contactProfile: { ...PROFILE, location: "Hanoi" } }, ...required };
        const before = databaseRows();
        expect(await refusal({ ...input, strict: true })).toMatchObject({ code: "MISSING_DEPENDENCY" });
        expect(databaseRows()).toEqual(before);
        const { dryRun: _dryRun, ...dry } = await enrich({ ...input, dryRun: true });
        expect(databaseRows()).toEqual(before);

        const answer = await enrich(input);

        expect(dry).toEqual(answer);
        expect(answer.fields).toEqual([{ field: "bio", ...NO_EVIDENCE }, { field: "headline", ...NO_EVIDENCE },
          { field: "metadata", outcome: "written", keys: ["k"], notStored: ["contactProfile"] }]);
        expect(storedProfile(contactId)).toEqual({ location: "Hanoi" });
        expect(await profileOf(contactId)).toMatchObject({ headline: null, bio: null });
        expect(metadataOf(contactId)).not.toContain("Builds.");
      });

      it.each([PROFILE, { headline: "Other", location: "Hanoi" }, { location: "Hanoi" }, {}, null, "text"])("keeps what is stored of it: %o", async (contactProfile) => {
        const contactId = await person(account);
        await enrich({ contactId, metadata: { contactProfile: PROFILE } });

        const [field] = (await enrich({ contactId, metadata: { contactProfile }, ...required })).fields;

        const isOnlyOther = JSON.stringify(contactProfile) === '{"location":"Hanoi"}';
        expect(field).toEqual(isOnlyOther ? { field: "metadata", outcome: "written", keys: ["contactProfile"] } : HELD_BACK);
        expect(storedProfile(contactId)).toMatchObject(PROFILE);
        expect(await profileOf(contactId)).toMatchObject(PROFILE);
      });

      it("is stored from metadata when nobody requires it, or only the other one", async () => {
        const contactId = await person(account);
        const { fields } = await enrich({ contactId, metadata: { contactProfile: PROFILE }, requireEvidence: ["bio", "company"] });
        expect(fields).toEqual([{ field: "bio", ...NO_EVIDENCE }, HELD_BACK]);
        expect(await profileOf(contactId)).toMatchObject({ headline: "Builder", bio: null });

        expect((await enrich({ contactId, metadata: { contactProfile: PROFILE }, requireEvidence: ["title"] })).fields)
          .toEqual([{ field: "metadata", outcome: "written", keys: ["contactProfile"] }]);
        expect(await profileOf(contactId)).toMatchObject(PROFILE);
      });
    });

    it.each(["secret", [], {}, null])("an unusual profile gets one answer, whatever is stored: %o", async (sent) => {
      const answers = [];
      for (const stored of [sent, "other", undefined]) {
        resetCoreTables();
        const contactId = await person();
        if (stored !== undefined) await enrich({ contactId, metadata: { contactProfile: stored } });
        expect(storedProfile(contactId)).toEqual(stored);

        answers.push((await enrich({ contactId, metadata: { contactProfile: sent }, ...required })).fields);

        expect(storedProfile(contactId)).toEqual(stored);
      }
      expect(answers).toEqual([[HELD_BACK], [HELD_BACK], [HELD_BACK]]);
    });

    it("a named field that isn't sent needs nothing, and strict doesn't fail", async () => {
      const { fields, warnings } = await enrich({ contactId: await person(), metadata: { k: 1 }, ...required, strict: true });
      expect(fields).toEqual([{ field: "metadata", outcome: "written", keys: ["k"] }]);
      expect(warnings).toBeUndefined();
    });

    it("comes from its own field with its page, not from metadata beside it", async () => {
      const contactId = await person();
      const answer = await enrich({ contactId, bio: "Builds.", fieldSources: { bio: SOURCE }, requireEvidence: ["bio"],
        metadata: { contactProfile: { bio: "Other." } } });
      expect(answer.fields).toMatchObject([{ field: "bio", outcome: "written", evidence: "stored" }, HELD_BACK]);
      expect(await profileOf(contactId)).toMatchObject({ bio: "Builds." });
      expect(await evidenceOf(contactId)).toEqual([{ field: "bio", ...SOURCE }]);
      expect(metadataOf(contactId)).not.toContain("Other.");
    });
  });

  it("evidence belongs to the value it was given for", async () => {
    const contactId = await person();
    await enrich({ contactId, ...VALUES, fieldSources: ALL_SOURCES });
    const fields = async () => (await evidenceOf(contactId) as Row[]).map((entry) => entry.field);

    await call("update_contact", { contactId, bio: "Changed.", title: "CEO" });
    expect(await fields()).toEqual(["headline", "company"]);
    await call("update_contact", { contactId, bio: VALUES.bio, title: VALUES.title });
    expect(await fields()).toEqual(["headline", "bio", "company", "title"]);
    const [{ id }] = listContactEmployments(contactId);
    await call("update_contact", { contactId, employments: [{ id, orgName: "Globex", title: "CTO" }] });
    expect(await fields()).toEqual(["headline", "bio"]);
  });

  it.each(["Globex", ""])("evidence of a company and a title stays with their job when the contact's company becomes '%s'", async (company) => {
    const contactId = await person();
    await enrich({ contactId, company: "Acme", title: "CTO", fieldSources: { company: SOURCE, title: SOURCE } });
    const [{ orgId }] = listContactEmployments(contactId);

    await call("update_contact", { contactId, company });

    expect(await call("get_contact", { contactId })).toMatchObject({ company: company || null, title: null });
    expect(await evidenceOf(contactId)).toEqual([
      { field: "company", ...SOURCE, orgId, isCurrent: false }, { field: "title", ...SOURCE, orgId, title: "CTO", isCurrent: false }]);
  });

  it("the page of a company stays without a title beside it when only the title changes", async () => {
    const contactId = await person();
    await enrich({ contactId, company: "Acme", title: "CTO", fieldSources: { company: SOURCE, title: SOURCE } });
    const [{ orgId }] = listContactEmployments(contactId);
    await call("update_contact", { contactId, title: "Janitor" });
    expect(await evidenceOf(contactId)).toEqual([{ field: "company", ...SOURCE, orgId, isCurrent: true }]);
  });

  it("the page of an observed job comes without a title, because the title can change", async () => {
    const contactId = await person();
    await enrich({ contactId, employmentObservations: [{ orgName: "Acme", title: "CTO", isCurrent: true, evidenceUrl: PAGE }] });
    await call("update_contact", { contactId, title: "Janitor" });
    expect(await evidenceOf(contactId)).toEqual([
      { field: "employmentObservations", evidenceUrl: PAGE, observedAt: expect.any(Number), orgId: expect.any(String), isCurrent: true }]);
  });

  describe("private jobs", () => {
    const jobAt = (contactId: string, isAtPrivateCompany: boolean, title?: string) => createContactEmployment({
      contactId, orgId: isAtPrivateCompany ? privateOrg() : createOrg({ name: "Hidden Org" }).id, title, source: "test",
      scope: isAtPrivateCompany ? "shared" : "local_only" });

    it.each([false, true])("keep their evidence to themselves, at a private company: %s", async (isAtPrivateCompany) => {
      const contactId = await person();
      const job = jobAt(contactId, isAtPrivateCompany);
      const answer = await enrich({ contactId, title: "Hidden Title", requireEvidence: ["title"], fieldSources: { title: SOURCE } });
      expect(answer.fields).toEqual([{ field: "title", outcome: "written", evidence: "stored" }]);

      expect(await evidenceOf(contactId)).toEqual([]);
      expect(JSON.stringify(await call("get_contact", { contactId }))).not.toContain(PAGE);
      expect(await evidenceOf(contactId, { includeLocalOnly: true })).toEqual([{ field: "title", ...SOURCE, orgId: job.orgId, title: "Hidden Title", isCurrent: true }]);
    });

    it.each([{}, { includeLocalOnly: true }])("aren't told by missing evidence: %o", async (flag) => {
      const fields: Row[][] = [];
      for (const isAtPrivateCompany of [undefined, false, true]) {
        resetCoreTables();
        const contactId = await person();
        if (isAtPrivateCompany !== undefined) jobAt(contactId, isAtPrivateCompany);
        const answer = await enrich({ contactId, title: "CTO", requireEvidence: ["title"], ...flag });
        expect(JSON.stringify(answer)).not.toContain("Hidden");
        fields.push(answer.fields);
      }
      expect(fields).toEqual(Array(3).fill([{ field: "title", ...NO_EVIDENCE }]));
    });

    it.each([false, true])("answer about a stored title without its value, at a private company: %s", async (isAtPrivateCompany) => {
      const contactId = await person();
      jobAt(contactId, isAtPrivateCompany, "Hidden Title");
      for (const title of ["Hidden Title", "CTO"]) {
        expect((await enrich({ contactId, title, requireEvidence: ["title"], fieldSources: { title: SOURCE } })).fields)
          .toEqual([{ field: "title", outcome: "kept_existing", evidence: "not_stored" }]);
      }
    });

    it("a company without evidence doesn't tell whether a private one has its name", async () => {
      const answers = [];
      for (const isKnown of [false, true]) {
        resetCoreTables();
        if (isKnown) privateOrg();
        const { contactId: _id, ...answer } = await enrich({ contactId: await person(), company: "Hidden Org", createEmployerOrgs: false, requireEvidence: ["company"] });
        answers.push(answer);
      }
      expect(answers[1]).toEqual(answers[0]);
    });
  });
});
