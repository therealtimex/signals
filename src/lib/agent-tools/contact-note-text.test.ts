import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { contacts } from "@/lib/db/schema";
import { databaseRows, resetCoreTables } from "@/test/db";

type Row = Record<string, unknown>;
type Answer = Row & { fields: Row[]; fieldsUpdated: string[] };

const call = (tool: string, input: Row) => invokeAgentTool(tool, input) as Promise<Row>;
const enrich = (contactId: string, notes: string, more: Row = {}) => call("enrich_contact", { contactId, notes, ...more }) as Promise<Answer>;
const person = async (more: Row = {}) => (await call("create_contact", { name: "Ada Example", email: "ada@one.example", ...more })).id as string;
const metadataOf = (id: string) => JSON.parse(getContactById(id)!.metadata ?? "{}") as Row;
const notesOf = (id: string) => metadataOf(id).notes;

const FAIR = "Met at the fair";
const TEA = "Likes tea";

/** The two tools that bring a note to a contact that is there. */
const WAYS: [string, (id: string, notes: string) => Promise<unknown>][] = [
  ["enrich_contact", (id, notes) => enrich(id, notes)],
  ["create_contact", (_id, notes) => person({ notes })],
];

describe.each(WAYS)("the note that %s brings to a contact that is there (#119)", (_tool, bring) => {
  beforeEach(resetCoreTables);

  it("is stored where create_contact stores the one of a new contact", async () => {
    const created = metadataOf(await person({ notes: FAIR }));
    resetCoreTables();
    const id = await person();
    await bring(id, FAIR);
    const stored = { notes: FAIR, agentEnrichment: { notes: FAIR, enrichedAt: expect.any(Number) } };
    expect([created, metadataOf(id)]).toEqual([stored, stored]);
  });

  it("comes below the one that is stored, and each of them is there once however often both come", async () => {
    const id = await person({ notes: FAIR });
    for (const notes of [TEA, FAIR, TEA, `${FAIR}\n\n${TEA}`]) await bring(id, notes);
    expect(notesOf(id)).toBe(`${FAIR}\n\n${TEA}`);
  });

  it.each([
    ["other line ends", "One\nTwo\n\nThree", "One\r\nTwo\r\n\r\nThree"],
    ["outer spaces", FAIR, `  ${FAIR}\n`],
  ])("counts as the stored one with %s", async (_what, stored, sent) => {
    const id = await person({ notes: stored });
    await bring(id, sent);
    expect(notesOf(id)).toBe(stored);
  });

  it("leaves the stored notes as they are written", async () => {
    const id = await person({ notes: "One\r\nTwo\r\n\r\nThree" });
    await bring(id, TEA);
    expect(notesOf(id)).toBe(`One\r\nTwo\r\n\r\nThree\n\n${TEA}`);
  });

  it.each(["Met at", "the fair", "Met", "met at the fair"])("is added when only a part or another spelling of it is stored: %s", async (sent) => {
    const id = await person({ notes: FAIR });
    await bring(id, sent);
    expect(notesOf(id)).toBe(`${FAIR}\n\n${sent}`);
  });

  it("leaves everything else in the metadata, also notes that are no text", async () => {
    const id = await person();
    updateContact(id, { metadata: JSON.stringify({ topic: "AI", notes: ["one", "two"] }) });
    await bring(id, TEA);
    expect(metadataOf(id)).toEqual({ topic: "AI", notes: ["one", "two"] });
    updateContact(id, { metadata: JSON.stringify({ topic: "AI", notes: null }) });
    await bring(id, TEA);
    expect(metadataOf(id)).toMatchObject({ topic: "AI", notes: TEA });
  });
});

describe("enrich_contact with notes (#119)", () => {
  beforeEach(resetCoreTables);

  it("says that the contact has the note, in the same words each time", async () => {
    for (const mode of [{}, { dryRun: true }, { strict: true }]) {
      const answers: Row[] = [];
      for (const stored of [TEA, FAIR, undefined]) {
        resetCoreTables();
        const { contactId: _id, ...answer } = await enrich(await person(stored ? { notes: stored } : {}), TEA, mode);
        answers.push(answer);
      }
      expect(answers[0]).toMatchObject({ fields: [{ field: "notes", outcome: "written" }], fieldsUpdated: ["notes"] });
      expect((answers[0]!.fields as Row[])[0]).toEqual({ field: "notes", outcome: "written" });
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[2]).toEqual(answers[0]);
    }
  });

  it("stores nothing in a dry run, and nothing again for a note that is there", async () => {
    const id = await person();
    updateContact(id, { metadata: JSON.stringify({ notes: FAIR, agentEnrichment: { notes: FAIR, enrichedAt: 1 } }) });
    const before = databaseRows();
    await enrich(id, TEA, { dryRun: true });
    expect(databaseRows()).toEqual(before);
    await enrich(id, FAIR);
    expect(metadataOf(id)).toEqual({ notes: FAIR, agentEnrichment: { notes: FAIR, enrichedAt: 1 } });
  });

  it("answers and dates a contact the same way whether or not the note is there", async () => {
    const seen: Row[] = [];
    for (const stored of [TEA, FAIR, undefined]) {
      resetCoreTables();
      const id = await person(stored ? { notes: stored } : {});
      db.update(contacts).set({ updatedAt: 1000, enrichmentScore: 1 }).where(eq(contacts.id, id)).run();
      const { contactId: _id, ...answer } = await enrich(id, TEA);
      const { revision, lastUpdated } = (await call("get_contact_arpp", { contactId: id })).meta as Row;
      seen.push({ answer, isNew: [Number(revision) > 1000, Date.parse(String(lastUpdated)) > 1_000_000] });
    }
    expect(seen[0]).toMatchObject({ answer: { previousScore: 1 }, isNew: [true, true] });
    expect((seen[0]!.answer as Row).newScore).toBeGreaterThan(1);
    expect(seen).toEqual([seen[0], seen[0], seen[0]]);
  });

  it.each([null, 7, true, ["Likes tea"], { text: "Likes tea" }])("accepts a call whose notes are %j, stores the rest and names the key", async (notes) => {
    const id = await person({ notes: FAIR });
    const answer = await call("enrich_contact", { contactId: id, notes, tags: ["gtm"] });
    expect(answer).toMatchObject({ ignoredKeys: ["notes"], fieldsUpdated: ["tags"], fields: [{ field: "tags", outcome: "written" }] });
    expect(notesOf(id)).toBe(FAIR);
    expect(await enrich(id, TEA)).not.toHaveProperty("ignoredKeys");
  });

  it.each([["blank", "  \n ", undefined], ["not_stored", TEA, "[]"], ["not_stored", TEA, '{"notes":7}']])(
    "says %s for %j when the metadata is %s", async (reason, notes, metadata) => {
      const id = await person();
      if (metadata) updateContact(id, { metadata });
      const stored = getContactById(id)!.metadata;
      expect(await enrich(id, notes)).toMatchObject({ fields: [{ field: "notes", outcome: "refused", reason }], fieldsUpdated: [] });
      expect(getContactById(id)!.metadata).toBe(stored);
    });

  it("adds the note to the one that the same call puts into the metadata", async () => {
    const id = await person({ notes: FAIR });
    const answer = await enrich(id, TEA, { metadata: { notes: "Moved to Hue", topic: "AI" } });
    expect(metadataOf(id)).toMatchObject({ notes: `Moved to Hue\n\n${TEA}`, topic: "AI" });
    expect(answer.fields).toEqual([{ field: "metadata", outcome: "written", keys: ["notes", "topic"] }, { field: "notes", outcome: "written" }]);
  });

  it.each([{}, { includeLocalOnly: true }])("says the same about a contact with private entries as about one without them, with %j", async (caller) => {
    const answers: Row[] = [];
    for (const isPrivate of [false, true]) {
      for (const metadata of ["{}", JSON.stringify({ notes: FAIR }), JSON.stringify({ notes: TEA }), "[]", '{"notes":7}']) {
        resetCoreTables();
        const id = await person();
        if (isPrivate) {
          createContactChannel({ contactId: id, channelType: "email", value: "private@one.example", source: "test", scope: "local_only" });
          createContactEmployment({ contactId: id, orgId: createOrg({ name: "Secret Lab" }).id, isCurrent: true, source: "test", scope: "local_only" });
        }
        updateContact(id, { metadata });
        const { fields, fieldsUpdated } = await enrich(id, TEA, caller);
        answers.push({ fields, fieldsUpdated });
      }
    }
    expect(answers.slice(5)).toEqual(answers.slice(0, 5));
    expect(answers.map(({ fields }) => (fields as Row[])[0]!.outcome).slice(0, 5)).toEqual(["written", "written", "written", "refused", "refused"]);
  });

  it("create_contact answers the same whatever notes the contact has", async () => {
    const answers: Row[] = [];
    for (const metadata of ["{}", JSON.stringify({ notes: FAIR }), JSON.stringify({ notes: TEA }), '{"notes":7}']) {
      resetCoreTables();
      const existing = await person();
      updateContact(existing, { metadata });
      const { id, message, ...answer } = await call("create_contact", { name: "Ada Example", email: "ada@one.example", notes: TEA });
      expect(id).toBe(existing);
      answers.push({ ...answer, message: (message as string).replace(existing, "the contact") });
    }
    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });

  it("keeps the notes of calls that come at the same time", async () => {
    const id = await person({ notes: FAIR });
    await Promise.all([enrich(id, TEA), person({ notes: "Speaks Thai" }), enrich(id, TEA), enrich(id, "Lives in Hue")]);
    expect((notesOf(id) as string).split("\n\n").sort()).toEqual([FAIR, TEA, "Lives in Hue", "Speaks Thai"].sort());
  });

  it("puts the note into no answer of a tool that reads contacts", async () => {
    const id = await person({ notes: "Secret one" });
    await enrich(id, "Secret two");
    expect(notesOf(id)).toBe("Secret one\n\nSecret two");
    const answers = [
      await call("get_contact", { contactId: id, includeLocalOnly: true, includeEvidence: true }),
      await call("query_contacts", { search: "Ada", includeLocalOnly: true }),
      await call("get_contact_arpp", { contactId: id, includeLocalOnly: true }),
      await call("create_contact", { name: "Ada Example", email: "ada@one.example", notes: "Secret two" }),
      await enrich(id, "Secret one"),
    ];
    expect(JSON.stringify(answers)).not.toContain("Secret");
    expect(JSON.stringify(answers)).toContain("Ada Example");
  });
});
