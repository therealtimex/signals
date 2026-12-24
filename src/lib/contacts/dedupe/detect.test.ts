import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createIdentity } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { contacts, contentItems, interactions } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { pickPrimary, searchDuplicates, type FindDuplicatesOptions } from "./detect";
import { mergeContacts } from "./merge";

function seedContentItem(): string {
  const id = nanoid();
  db.insert(contentItems).values({ id, contentType: "post" }).run();
  return id;
}

function seedInteraction(contactId: string, contentItemId: string): void {
  db.insert(interactions)
    .values({
      id: nanoid(),
      contactId,
      contentItemId,
      interactionType: "reply",
      occurredAt: 1_700_000_000,
      source: "test",
    })
    .run();
}

function setEnrichmentScore(contactId: string, score: number): void {
  db.update(contacts).set({ enrichmentScore: score }).where(eq(contacts.id, contactId)).run();
}

const findDuplicateContacts = async (options?: FindDuplicatesOptions) => (await searchDuplicates(options)).candidates;

describe("searchDuplicates", async () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("returns nothing when there is nothing to merge", async () => {
    createContact({ name: "Ada Lovelace" });
    createContact({ name: "Grace Hopper" });
    expect(await findDuplicateContacts()).toEqual([]);
  });

  it("Tier 1: matches on a shared normalized email", async () => {
    const a = createContact({ name: "Sam Altman" });
    const b = createContact({ name: "S. Altman" });
    createContactChannel({
      contactId: a.id,
      channelType: "email",
      value: "sam@openai.com",
      source: "test",
    });
    createContactChannel({
      contactId: b.id,
      channelType: "email",
      value: "  SAM@OpenAI.com ",
      source: "test",
    });

    const [candidate] = await findDuplicateContacts();
    expect(candidate).toMatchObject({
      tier: 1,
      confidence: 1,
      reason: "Shared normalized email address",
    });
    expect([candidate.primaryContactId, ...candidate.secondaryContactIds].sort()).toEqual(
      [a.id, b.id].sort(),
    );
  });

  it("Tier 1: is not certain when the names of a shared email differ", async () => {
    for (const name of ["Sam Altman", "Samuel A."]) createContact({ name, email: "sam@openai.com" });
    expect(await findDuplicateContacts()).toEqual([
      expect.objectContaining({ tier: 1, confidence: 0.8, reason: "Same email address, but the names differ" }),
    ]);
  });

  it("Tier 1: matches on the same handle claimed under different platform user ids", async () => {
    // The archive import and the CSV import minted different platformUserIds for
    // one account, so the unique claim index never caught them.
    const a = createContact({ name: "Sam Altman" });
    const b = createContact({ name: "Sam Altman (X archive)" });
    createIdentity({
      contactId: a.id,
      platform: "x",
      platformUserId: "1605",
      platformHandle: "sama",
    });
    createIdentity({
      contactId: b.id,
      platform: "x",
      platformUserId: "csv-import-42",
      platformHandle: "@SamA",
    });

    const [candidate] = await findDuplicateContacts();
    expect(candidate).toMatchObject({
      tier: 1,
      confidence: 1,
      reason: "Shared platform handle on the same platform",
    });
  });

  it("Tier 2: matches an identical normalized name at the same organization", async () => {
    const org = createOrg({ name: "Google DeepMind", source: "test" });
    const a = createContact({ name: "Demis Hassabis" });
    const b = createContact({ name: "demis  hassabis" });
    createContactEmployment({ contactId: a.id, orgId: org.id, source: "test" });
    createContactEmployment({ contactId: b.id, orgId: org.id, source: "test" });

    const [candidate] = await findDuplicateContacts();
    expect(candidate).toMatchObject({
      tier: 2,
      confidence: 0.95,
      reason: "Identical normalized name at the same organization",
    });
  });

  it("Tier 2: matches a near name at the same organization", async () => {
    const org = createOrg({ name: "NVIDIA", source: "test" });
    const a = createContact({ name: "Jim Fan" });
    const b = createContact({ name: "Jim Linxi Fan" });
    createContactEmployment({ contactId: a.id, orgId: org.id, source: "test" });
    createContactEmployment({ contactId: b.id, orgId: org.id, source: "test" });

    const [candidate] = await findDuplicateContacts();
    expect(candidate.tier).toBe(2);
    expect(candidate.confidence).toBeGreaterThanOrEqual(0.8);
    expect(candidate.confidence).toBeLessThanOrEqual(0.95);
  });

  it("Tier 2: matches identical normalized name with corporate suffix variations", async () => {
    const orgA = createOrg({ name: "Safe Superintelligence Inc. (SSI)", source: "test" });
    const orgB = createOrg({ name: "Safe Superintelligence (SSI)", source: "test" });
    const a = createContact({ name: "Ilya Sutskever" });
    const b = createContact({ name: "Ilya Sutskever" });
    createContactEmployment({ contactId: a.id, orgId: orgA.id, source: "test" });
    createContactEmployment({ contactId: b.id, orgId: orgB.id, source: "test" });

    const [candidate] = await findDuplicateContacts();
    expect(candidate).toMatchObject({
      tier: 2,
      confidence: 0.95,
      reason: "Identical normalized name at the same organization",
    });
  });

  it("Tier 2: matches identical multi-token name with a sparse zero-identity record", async () => {
    const org = createOrg({ name: "OpenAI", source: "test" });
    const a = createContact({ name: "Sam Altman" });
    const b = createContact({ name: "Sam Altman" });
    createContactEmployment({ contactId: a.id, orgId: org.id, source: "test" });
    createIdentity({
      contactId: a.id,
      platform: "x",
      platformUserId: "sama",
      platformHandle: "sama",
    });

    const [candidate] = await findDuplicateContacts();
    expect(candidate).toMatchObject({
      tier: 2,
      confidence: 0.85,
      reason: "Identical normalized name with sparse secondary record",
    });
    expect(candidate.primaryContactId).toBe(a.id);
    expect(candidate.secondaryContactIds).toEqual([b.id]);
  });

  it("Tier 2: matches a Vietnamese name typed with and without diacritics at the same organization", async () => {
    const org = createOrg({ name: "VNG", source: "test" });
    const a = createContact({ name: "Đinh Văn An" });
    const b = createContact({ name: "Dinh Van An" });
    createContactEmployment({ contactId: a.id, orgId: org.id, source: "test" });
    createContactEmployment({ contactId: b.id, orgId: org.id, source: "test" });

    const [candidate] = await findDuplicateContacts();
    expect(candidate).toMatchObject({
      tier: 2,
      confidence: 0.95,
      reason: "Identical normalized name at the same organization",
    });
    expect([candidate.primaryContactId, ...candidate.secondaryContactIds].sort()).toEqual([a.id, b.id].sort());
  });

  it("Tier 2: does not match a Đ name with the same name minus that letter", async () => {
    const org = createOrg({ name: "VNG", source: "test" });
    const a = createContact({ name: "Đinh Văn An" });
    const b = createContact({ name: "Inh Van An" });
    createContactEmployment({ contactId: a.id, orgId: org.id, source: "test" });
    createContactEmployment({ contactId: b.id, orgId: org.id, source: "test" });

    expect(await findDuplicateContacts()).toEqual([]);
  });

  it("Tier 2: does not match single-token names without organization", async () => {
    createContact({ name: "Bob" });
    createContact({ name: "Bob" });
    expect(await findDuplicateContacts()).toEqual([]);
  });

  it("Tier 2: does not fire on the same name at different organizations", async () => {
    const deepmind = createOrg({ name: "Google DeepMind", source: "test" });
    const nvidia = createOrg({ name: "NVIDIA", source: "test" });
    const a = createContact({ name: "Alex Kim" });
    const b = createContact({ name: "Alex Kim" });
    createContactEmployment({ contactId: a.id, orgId: deepmind.id, source: "test" });
    createContactEmployment({ contactId: b.id, orgId: nvidia.id, source: "test" });

    expect(await findDuplicateContacts()).toEqual([]);
  });

  it("Tier 3: matches on a shared employment node plus overlapping interaction threads", async () => {
    const org = createOrg({ name: "Acme", source: "test" });
    // Name similarity 0.5 — too weak for Tier 2, so only the graph can link these.
    const a = createContact({ name: "Ada Lovelace" });
    const b = createContact({ name: "Ada Byron King" });
    createContactEmployment({ contactId: a.id, orgId: org.id, source: "test" });
    createContactEmployment({ contactId: b.id, orgId: org.id, source: "test" });

    const thread = seedContentItem();
    seedInteraction(a.id, thread);
    seedInteraction(b.id, thread);

    const [candidate] = await findDuplicateContacts();
    expect(candidate).toMatchObject({
      tier: 3,
      reason: "Shared employment node and overlapping interaction threads",
    });
    expect(candidate.confidence).toBeCloseTo(0.6, 5);
  });

  it("Tier 3: does not fire without an interaction overlap", async () => {
    const org = createOrg({ name: "Acme", source: "test" });
    const a = createContact({ name: "Ada Lovelace" });
    const b = createContact({ name: "Ada Byron King" });
    createContactEmployment({ contactId: a.id, orgId: org.id, source: "test" });
    createContactEmployment({ contactId: b.id, orgId: org.id, source: "test" });
    seedInteraction(a.id, seedContentItem());
    seedInteraction(b.id, seedContentItem());

    expect(await findDuplicateContacts()).toEqual([]);
  });

  it("collapses a three-way duplicate into one candidate, not two merges", async () => {
    const a = createContact({ name: "Sam Altman" });
    const b = createContact({ name: "Sam Altman" });
    const c = createContact({ name: "Sam Altman" });
    for (const contact of [a, b, c]) {
      createContactChannel({
        contactId: contact.id,
        channelType: "email",
        value: "sam@openai.com",
        source: "test",
      });
    }

    const candidates = await findDuplicateContacts();
    expect(candidates).toHaveLength(1);
    expect(candidates[0].members).toHaveLength(3);
    expect(candidates[0].secondaryContactIds).toHaveLength(2);
  });

  it("excludes a contact that a previous run already merged away", async () => {
    const a = createContact({ name: "Sam Altman" });
    const b = createContact({ name: "Sam Altman" });
    createContactChannel({
      contactId: a.id,
      channelType: "email",
      value: "sam@openai.com",
      source: "test",
    });
    createContactChannel({
      contactId: b.id,
      channelType: "email",
      value: "sam@openai.com",
      source: "test",
    });
    expect(await findDuplicateContacts()).toHaveLength(1);

    mergeContacts({ primaryContactId: a.id, secondaryContactIds: [b.id] });

    // The tombstone is archived, so detection must not re-propose the pair.
    expect(await findDuplicateContacts()).toEqual([]);
  });

  it("does not treat a shared role-account email as tier 1 evidence", async () => {
    // Two colleagues can both carry info@acme.com; that is a shared inbox, not
    // evidence they are the same person.
    const a = createContact({ name: "Alice Smith" });
    const b = createContact({ name: "Bob Jones" });
    for (const contact of [a, b]) {
      createContactChannel({
        contactId: contact.id,
        channelType: "email",
        value: "info@acme.com",
        source: "test",
      });
    }

    expect(await findDuplicateContacts()).toEqual([]);
  });

  it("still matches a shared personal email", async () => {
    const a = createContact({ name: "Alice Smith" });
    const b = createContact({ name: "A. Smith" });
    for (const contact of [a, b]) {
      createContactChannel({
        contactId: contact.id,
        channelType: "email",
        value: "alice.smith@acme.com",
        source: "test",
      });
    }

    expect(await findDuplicateContacts()).toHaveLength(1);
  });

  it("suggests the workspace owner as the primary, never a secondary", async () => {
    // mergeContacts refuses to archive the owner, so a group proposing it as a
    // secondary could never be actioned.
    const owner = createContact({ name: "Me", isSelf: true });
    const twin = createContact({ name: "Me" });
    for (const contact of [owner, twin]) {
      createContactChannel({
        contactId: contact.id,
        channelType: "email",
        value: "me@example.com",
        source: "test",
      });
    }
    // Give the twin the better score so only the isSelf rule can save the owner.
    setEnrichmentScore(owner.id, 5);
    setEnrichmentScore(twin.id, 90);

    const [candidate] = await findDuplicateContacts();
    expect(candidate.primaryContactId).toBe(owner.id);
    expect(candidate.secondaryContactIds).toEqual([twin.id]);
  });

  it("honours the tier filter", async () => {
    const org = createOrg({ name: "NVIDIA", source: "test" });
    const a = createContact({ name: "Jim Fan" });
    const b = createContact({ name: "Jim Fan" });
    createContactEmployment({ contactId: a.id, orgId: org.id, source: "test" });
    createContactEmployment({ contactId: b.id, orgId: org.id, source: "test" });

    expect(await findDuplicateContacts({ tiers: [2] })).toHaveLength(1);
    expect(await findDuplicateContacts({ tiers: [1] })).toEqual([]);
  });

  it("honours minConfidence and limit", async () => {
    const org = createOrg({ name: "Acme", source: "test" });
    const a = createContact({ name: "Ada Lovelace" });
    const b = createContact({ name: "Ada Byron King" });
    createContactEmployment({ contactId: a.id, orgId: org.id, source: "test" });
    createContactEmployment({ contactId: b.id, orgId: org.id, source: "test" });
    const thread = seedContentItem();
    seedInteraction(a.id, thread);
    seedInteraction(b.id, thread);

    expect(await findDuplicateContacts({ minConfidence: 0.9 })).toEqual([]);
    expect(await findDuplicateContacts({ minConfidence: 0.5 })).toHaveLength(1);
    expect(await findDuplicateContacts({ limit: 0 })).toEqual([]);
  });

  it("scopes detection to the given contact ids", async () => {
    const a = createContact({ name: "Sam Altman" });
    const b = createContact({ name: "Sam Altman" });
    for (const contact of [a, b]) {
      createContactChannel({
        contactId: contact.id,
        channelType: "email",
        value: "sam@openai.com",
        source: "test",
      });
    }

    expect(await findDuplicateContacts({ contactIds: [a.id] })).toEqual([]);
    expect(await findDuplicateContacts({ contactIds: [a.id, b.id] })).toHaveLength(1);
  });

  it("picks the survivor by enrichment score, then identity count, then age", async () => {
    const org = createOrg({ name: "NVIDIA", source: "test" });
    const older = createContact({ name: "Jim Fan" });
    const richer = createContact({ name: "Jim Fan" });
    createContactEmployment({ contactId: older.id, orgId: org.id, source: "test" });
    createContactEmployment({ contactId: richer.id, orgId: org.id, source: "test" });
    setEnrichmentScore(older.id, 10);
    setEnrichmentScore(richer.id, 80);

    const [candidate] = await findDuplicateContacts();
    expect(candidate.primaryContactId).toBe(richer.id);
    expect(candidate.secondaryContactIds).toEqual([older.id]);
  });
});

describe("pickPrimary", () => {
  const base = { name: "Ada", enrichmentScore: 0, identityCount: 0, createdAt: 100, isSelf: false };

  it("prefers the highest enrichment score", () => {
    expect(
      pickPrimary([
        { ...base, contactId: "a", enrichmentScore: 10 },
        { ...base, contactId: "b", enrichmentScore: 40 },
      ]),
    ).toBe("b");
  });

  it("falls back to the most linked identities", () => {
    expect(
      pickPrimary([
        { ...base, contactId: "a", identityCount: 1 },
        { ...base, contactId: "b", identityCount: 3 },
      ]),
    ).toBe("b");
  });

  it("falls back to the oldest record", () => {
    expect(
      pickPrimary([
        { ...base, contactId: "a", createdAt: 500 },
        { ...base, contactId: "b", createdAt: 100 },
      ]),
    ).toBe("b");
  });

  it("puts the workspace owner first regardless of score", () => {
    expect(
      pickPrimary([
        { ...base, contactId: "a", enrichmentScore: 90 },
        { ...base, contactId: "b", enrichmentScore: 5, isSelf: true },
      ]),
    ).toBe("b");
  });

  it("is deterministic when every rule ties", () => {
    const members = [
      { ...base, contactId: "b" },
      { ...base, contactId: "a" },
    ];
    expect(pickPrimary(members)).toBe("a");
    expect(pickPrimary([...members].reverse())).toBe("a");
  });
});
