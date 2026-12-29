import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import {
  ensureNicheByName,
  listNiches,
  upsertNiche,
} from "@/lib/db/queries/niches";
import { db } from "@/lib/db/client";
import { contactPersonas, graphEdges, niches } from "@/lib/db/schema";
import { backfillNichesFromInterests } from "@/lib/db/backfills/niches-from-interests";
import { countNicheMembers } from "@/lib/niches/niche-report";
import { resetCoreTables } from "@/test/db";

describe("niche queries", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("dedupes niches by slug", () => {
    const first = ensureNicheByName("Startup Operators", { source: "test" });
    const second = ensureNicheByName("startup operators", { source: "test" });
    expect(second.id).toBe(first.id);
    expect(db.select().from(niches).all()).toHaveLength(1);
  });

  it("creates belongs_to_niche edges via graph layer", () => {
    const contact = createContact({ name: "Alice", platform: "x", platformUserId: "n1" });
    const niche = ensureNicheByName("AI Builders", { source: "test" });

    upsertGraphEdge({
      srcType: "contact",
      srcId: contact.id,
      dstType: "niche",
      dstId: niche.id,
      edgeType: "belongs_to_niche",
      weight: 0.9,
      source: "test",
    });

    expect(countNicheMembers({ nicheId: listNiches().data[0]!.id })).toBe(1);
  });

  it("backfills persona interests into niches and edges", () => {
    const contact = createContact({ name: "Bob", platform: "x", platformUserId: "n2" });
    db.insert(contactPersonas)
      .values({
        id: nanoid(),
        contactId: contact.id,
        status: "active",
        interests: JSON.stringify(["DevTools", "Open Source"]),
        confidence: 0.8,
        scope: "shared",
      })
      .run();

    const first = backfillNichesFromInterests();
    expect(first.nichesCreated).toBe(2);
    expect(first.edgesUpserted).toBe(2);

    const second = backfillNichesFromInterests();
    expect(second.nichesCreated).toBe(0);

    const edges = db
      .select()
      .from(graphEdges)
      .where(eq(graphEdges.edgeType, "belongs_to_niche"))
      .all();
    expect(edges).toHaveLength(2);
    expect(edges.every((edge) => edge.weight === 0.8)).toBe(true);
  });

  it("preserves local_only scope when backfilling persona interests", () => {
    const contact = createContact({ name: "Private", platform: "x", platformUserId: "n3" });
    db.insert(contactPersonas)
      .values({
        id: nanoid(),
        contactId: contact.id,
        status: "active",
        interests: JSON.stringify(["Confidential Market"]),
        confidence: 0.9,
        scope: "local_only",
      })
      .run();

    backfillNichesFromInterests();

    const niche = db.select().from(niches).all()[0];
    expect(niche?.scope).toBe("local_only");

    const edge = db
      .select()
      .from(graphEdges)
      .where(eq(graphEdges.edgeType, "belongs_to_niche"))
      .get();
    expect(edge?.scope).toBe("local_only");

    const publicView = listNiches({ includeLocalOnly: false });
    expect(publicView.data).toHaveLength(0);
  });

  it("re-scopes backfill-owned edges when persona scope and confidence change", () => {
    const contact = createContact({ name: "Rescope", platform: "x", platformUserId: "n4" });
    const personaId = nanoid();
    db.insert(contactPersonas)
      .values({
        id: personaId,
        contactId: contact.id,
        status: "active",
        interests: JSON.stringify(["Growth"]),
        confidence: 0.7,
        scope: "shared",
      })
      .run();

    backfillNichesFromInterests();

    let edge = db
      .select()
      .from(graphEdges)
      .where(eq(graphEdges.edgeType, "belongs_to_niche"))
      .get();
    expect(edge?.scope).toBe("shared");
    expect(edge?.weight).toBe(0.7);
    expect(edge?.source).toBe("backfill:persona-interests");

    db.update(contactPersonas)
      .set({ scope: "local_only", confidence: 0.9 })
      .where(eq(contactPersonas.id, personaId))
      .run();

    backfillNichesFromInterests();

    edge = db
      .select()
      .from(graphEdges)
      .where(eq(graphEdges.edgeType, "belongs_to_niche"))
      .get();
    expect(edge?.scope).toBe("local_only");
    expect(edge?.weight).toBe(0.9);
    expect(edge?.source).toBe("backfill:persona-interests");
  });

  it("upserts niche by id", () => {
    const created = upsertNiche({ name: "Growth" });
    const updated = upsertNiche({
      id: created.id,
      name: "Growth Marketing",
      description: "GTM operators",
    });
    expect(updated.name).toBe("Growth Marketing");
    expect(updated.slug).toBe("growth-marketing");
  });

  it("forwards includeLocalOnly to niche member counts", () => {
    const contact = createContact({ name: "Local", platform: "x", platformUserId: "loc-n" });
    const niche = ensureNicheByName("Private Club", {
      source: "test",
      scope: "local_only",
    });

    upsertGraphEdge({
      srcType: "contact",
      srcId: contact.id,
      dstType: "niche",
      dstId: niche.id,
      edgeType: "belongs_to_niche",
      scope: "local_only",
      source: "test",
    });

    const publicView = listNiches({ includeLocalOnly: false });
    expect(publicView.data).toHaveLength(0);

    const privateView = listNiches({ includeLocalOnly: true });
    expect(privateView.data).toHaveLength(1);
    expect(countNicheMembers({ nicheId: niche.id })).toBe(0);
    expect(countNicheMembers({ nicheId: niche.id, includeLocalOnly: true })).toBe(1);
  });
});
