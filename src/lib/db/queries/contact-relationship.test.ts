import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { logInteraction } from "@/lib/db/queries/interactions";
import {
  getContactRelationship,
  upsertContactRelationship,
} from "@/lib/db/queries/contact-relationship";
import { db } from "@/lib/db/client";
import { contacts, graphEdges } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

describe("contact relationship", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("upserts local_only relationship metadata for owner and contact", () => {
    const owner = createContact({ name: "Owner" });
    db.update(contacts).set({ isSelf: true }).where(eq(contacts.id, owner.id)).run();
    const subject = createContact({ name: "Subject" });

    const saved = upsertContactRelationship({
      contactId: subject.id,
      stage: "warm",
      warmth: 72,
      notes: "Met at conference",
      relationshipType: "professional",
    });

    expect(saved.stage).toBe("warm");
    expect(saved.warmth).toBe(72);
    expect(saved.notes).toBe("Met at conference");

    const edge = db.select().from(graphEdges).get();
    expect(edge?.scope).toBe("local_only");
    expect(edge?.edgeType).toBe("relationship");
    expect(getContactRelationship(subject.id)?.stage).toBe("warm");
  });

  it("bumps last_meaningful_interaction when logging a meaningful interaction", () => {
    const owner = createContact({ name: "Owner" });
    db.update(contacts).set({ isSelf: true }).where(eq(contacts.id, owner.id)).run();
    const subject = createContact({ name: "Subject" });

    logInteraction({
      contactId: subject.id,
      interactionType: "meeting",
      isMeaningful: true,
      occurredAt: 1_700_000_000,
      source: "test",
    });

    const relationship = getContactRelationship(subject.id);
    expect(relationship?.lastMeaningfulInteraction).toBe(1_700_000_000);
  });

  describe("a value that is saved as empty", () => {
    function pair() {
      const owner = createContact({ name: "Owner" });
      db.update(contacts).set({ isSelf: true }).where(eq(contacts.id, owner.id)).run();
      return { owner, subject: createContact({ name: "Subject" }) };
    }
    const FULL = {
      stage: "warm",
      warmth: 72,
      notes: "Met at conference",
      relationshipType: "professional",
      desiredDirection: "Partner",
      context: "Same city",
    } as const;

    it.each(Object.keys(FULL) as (keyof typeof FULL)[])("null removes %s and keeps the others", (field) => {
      const { subject } = pair();
      upsertContactRelationship({ contactId: subject.id, ...FULL });

      const saved = upsertContactRelationship({ contactId: subject.id, [field]: null });

      expect(saved).toMatchObject({ ...FULL, [field]: null });
      expect(getContactRelationship(subject.id)).toEqual(saved);
      // The values only: an id can contain any two digits.
      const { weight, properties, propertiesPrivate } = graphEdges;
      const stored = db.select({ weight, properties, propertiesPrivate }).from(graphEdges).all();
      expect(JSON.stringify(stored)).not.toContain(String(FULL[field]));
    });

    it.each(["notes", "desiredDirection", "context"] as const)("blank text removes %s", (field) => {
      const { subject } = pair();
      upsertContactRelationship({ contactId: subject.id, ...FULL });
      expect(upsertContactRelationship({ contactId: subject.id, [field]: " \n " })).toMatchObject({ [field]: null });
    });

    it("a field that is left out keeps its value", () => {
      const { subject } = pair();
      const saved = upsertContactRelationship({ contactId: subject.id, ...FULL });
      expect(upsertContactRelationship({ contactId: subject.id })).toEqual(saved);
    });

    it("a warmth of 0 is a value", () => {
      const { subject } = pair();
      expect(upsertContactRelationship({ contactId: subject.id, warmth: 0 }).warmth).toBe(0);
    });

    it("removes a value from the edges of both directions", () => {
      const { owner, subject } = pair();
      const base = { srcType: "contact", dstType: "contact", edgeType: "relationship" } as const;
      upsertGraphEdge({
        ...base, srcId: subject.id, dstId: owner.id, weight: 40, scope: "shared",
        properties: JSON.stringify({ stage: "close", context: "Same school", other: 1 }), propertiesPrivate: "From before",
      });
      expect(getContactRelationship(subject.id)).toMatchObject({ stage: "close", warmth: 40, notes: "From before" });

      upsertContactRelationship({ contactId: subject.id, notes: "New note" });
      expect(getContactRelationship(subject.id)).toMatchObject({ stage: "close", warmth: 40, notes: "New note" });
      upsertContactRelationship({ contactId: subject.id, notes: null, warmth: null, context: null });

      expect(getContactRelationship(subject.id))
        .toMatchObject({ stage: "close", warmth: null, notes: null, context: null });
      const edges = db.select().from(graphEdges).all();
      expect(edges).toHaveLength(2);
      expect(JSON.stringify(edges)).not.toMatch(/From before|New note|Same school/);
      expect(edges.map((edge) => edge.scope)).toEqual(["local_only", "local_only"]);
      const reverse = edges.find((edge) => edge.srcId === subject.id)!;
      expect(JSON.parse(reverse.properties!)).toEqual({ stage: "close", other: 1 });
    });
  });
});
