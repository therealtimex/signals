import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { logInteraction } from "@/lib/db/queries/interactions";
import { projectPersonaInterestsToNiches } from "@/lib/db/queries/persona-niches";
import { ensureNicheByName, upsertNiche } from "@/lib/db/queries/niches";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import {
  PersonaEvidenceError,
  PersonaScopeError,
  PersonaSynthesisError,
} from "@/lib/db/queries/persona-errors";
import {
  assemblePersonaEvidence,
  renderPersonaEvidencePrompt,
} from "@/lib/db/queries/persona-evidence";
import { upsertPersona } from "@/lib/db/queries/personas";
import { db } from "@/lib/db/client";
import {
  contentItems,
  contentPosts,
  contacts,
  graphEdges,
  niches,
  platformAccounts,
  workflowRuns,
} from "@/lib/db/schema";
import { assertNoPrivacySentinels, PRIVACY_SENTINELS } from "@/test/privacy-sentinels";
import { resetCoreTables } from "@/test/db";

describe("assemblePersonaEvidence", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  function seedPlatformAccount() {
    const id = nanoid();
    db.insert(platformAccounts)
      .values({ id, platform: "x", displayName: "@brand", authType: "oauth" })
      .run();
    return id;
  }

  function seedPublishedContent(contactId: string, publishedAt: number) {
    const itemId = nanoid();
    db.insert(contentItems)
      .values({
        id: itemId,
        contactId,
        contentType: "post",
        title: "Launch post",
        body: "Public update about product",
        status: "published",
      })
      .run();
    db.insert(contentPosts)
      .values({
        id: nanoid(),
        contentItemId: itemId,
        platformAccountId: seedPlatformAccount(),
        publishedAt,
        status: "published",
      })
      .run();
    return itemId;
  }

  it("requires at least one evidence surface", () => {
    const contact = createContact({ name: "Empty", platform: "x", platformUserId: "empty-1" });
    expect(() => assemblePersonaEvidence(contact.id)).toThrow(PersonaEvidenceError);
  });

  it("never includes private CRM fields in the digest", () => {
    const contact = createContact({
      name: "Private CRM",
      platform: "x",
      platformUserId: "priv-1",
      email: PRIVACY_SENTINELS.email,
      phone: PRIVACY_SENTINELS.phone,
      tags: JSON.stringify([PRIVACY_SENTINELS.tags]),
      metadata: JSON.stringify({ secret: PRIVACY_SENTINELS.propertiesPrivate }),
    });

    createIdentity({
      contactId: contact.id,
      platform: "x",
      platformUserId: nanoid(),
      platformData: JSON.stringify({ secret: PRIVACY_SENTINELS.platformData }),
      syncErrors: PRIVACY_SENTINELS.syncErrors,
      isActive: 1,
    });

    seedPublishedContent(contact.id, Math.floor(Date.now() / 1000));

    for (let i = 0; i < 3; i += 1) {
      logInteraction({
        contactId: contact.id,
        interactionType: "like",
        scope: "shared",
        occurredAt: 1_700_000_000 + i,
      });
    }

    db.insert(contentItems)
      .values({
        id: nanoid(),
        contactId: contact.id,
        contentType: "dm",
        body: PRIVACY_SENTINELS.propertiesPrivate,
        status: "published",
      })
      .run();

    logInteraction({
      contactId: contact.id,
      interactionType: "note",
      scope: "local_only",
      summary: PRIVACY_SENTINELS.interactionSummary,
    });

    const bundle = assemblePersonaEvidence(contact.id);
    assertNoPrivacySentinels(bundle);
    assertNoPrivacySentinels(renderPersonaEvidencePrompt(bundle.evidence));
  });

  it("uses employment-backed career fields instead of stale scalar columns", () => {
    const contact = createContact({ name: "Career", platform: "x", platformUserId: "career-1" });
    const org = createOrg({ name: "Structured Corp", source: "test" });
    createContactEmployment({
      contactId: contact.id,
      orgId: org.id,
      title: "VP Sales",
      isCurrent: true,
      source: "test",
    });

    createIdentity({
      contactId: contact.id,
      platform: "x",
      platformUserId: nanoid(),
      platformHandle: "@career",
    });

    const bundle = assemblePersonaEvidence(contact.id);
    expect(bundle.evidence.contact.company).toBe("Structured Corp");
    expect(bundle.evidence.contact.title).toBe("VP Sales");
  });

  it("excludes persona-generation niche side effects from the evidence digest", () => {
    const contact = createContact({ name: "Niche drift", platform: "x", platformUserId: "niche-1" });
    createIdentity({
      contactId: contact.id,
      platform: "x",
      platformUserId: nanoid(),
      isActive: 1,
    });
    seedPublishedContent(contact.id, Math.floor(Date.now() / 1000));

    const persona = upsertPersona({
      contactId: contact.id,
      archetype: "Founder",
      interests: ["startups"],
      scope: "shared",
    });
    projectPersonaInterestsToNiches(persona, "persona:run-1");

    const before = assemblePersonaEvidence(contact.id);
    const after = assemblePersonaEvidence(contact.id);
    expect(after.provenance.evidenceHash).toBe(before.provenance.evidenceHash);
    expect(after.evidence.niches).toHaveLength(0);
  });

  it("keeps manual niche edges in evidence after overlapping persona projection", () => {
    const contact = createContact({ name: "Overlap", platform: "x", platformUserId: "overlap-1" });
    createIdentity({
      contactId: contact.id,
      platform: "x",
      platformUserId: nanoid(),
      isActive: 1,
    });
    seedPublishedContent(contact.id, Math.floor(Date.now() / 1000));

    const devtools = ensureNicheByName("devtools", { source: "manual", nicheType: "interest" });
    upsertGraphEdge({
      srcType: "contact",
      srcId: contact.id,
      dstType: "niche",
      dstId: devtools.id,
      edgeType: "belongs_to_niche",
      scope: "shared",
      source: "manual",
    });

    const before = assemblePersonaEvidence(contact.id);
    expect(before.evidence.niches).toHaveLength(1);

    const persona = upsertPersona({
      contactId: contact.id,
      archetype: "Founder",
      interests: ["devtools"],
      scope: "shared",
    });
    projectPersonaInterestsToNiches(persona, "persona:run-1");

    const after = assemblePersonaEvidence(contact.id);
    expect(after.provenance.evidenceHash).toBe(before.provenance.evidenceHash);
    expect(after.evidence.niches).toHaveLength(1);
  });

  /** A direct insert, so an edge can point at a niche that isn't there. */
  function linkNiche(contactId: string, nicheId: string, edge: Partial<typeof graphEdges.$inferInsert> = {}) {
    db.insert(graphEdges)
      .values({
        id: nanoid(),
        srcType: "contact",
        srcId: contactId,
        dstType: "niche",
        dstId: nicheId,
        edgeType: "belongs_to_niche",
        scope: "shared",
        source: "manual",
        ...edge,
      })
      .run();
  }

  it("lists the shared niches in edge order with the weight of each edge, and skips private, missing and generated ones", () => {
    const contact = createContact({ name: "Niche order", platform: "x", platformUserId: "niche-order" });
    createIdentity({ contactId: contact.id, platform: "x", platformUserId: nanoid(), isActive: 1 });
    // Linked in id order, the order both graph_edges indexes give, and created in the reverse one.
    const rows = [
      { id: "n1", name: "Gamma", edge: { weight: 0.3 } },
      { id: "n2", name: "Private niche", scope: "local_only" as const },
      { id: "n3", name: "Alpha", edge: { weight: 0.1 } },
      { id: "n4", name: "Private edge", edge: { scope: "local_only" as const } },
      { id: "n5", name: "Generated", edge: { source: "persona:run-1" } },
      { id: "n6", name: "Beta" },
    ];
    for (const { id, name, scope } of rows.toReversed()) {
      db.insert(niches).values({ id, name, slug: id, nicheType: "interest", scope: scope ?? "shared" }).run();
    }
    for (const { id, edge } of rows) linkNiche(contact.id, id, edge);
    linkNiche(contact.id, "n7-missing");

    expect(assemblePersonaEvidence(contact.id).evidence.niches).toEqual([
      { name: "Gamma", nicheType: "interest", weight: 0.3 },
      { name: "Alpha", nicheType: "interest", weight: 0.1 },
      { name: "Beta", nicheType: "interest", weight: null },
    ]);
  });

  it("uses a bounded number of select queries however much evidence there is", () => {
    const selects = (contactId: string) => {
      const spy = vi.spyOn(db, "select");
      const { evidence } = assemblePersonaEvidence(contactId);
      const count = spy.mock.calls.length;
      spy.mockRestore();
      return { count, niches: evidence.niches.length };
    };
    const seed = (name: string, size: number, nicheCount = size) => {
      const contact = createContact({ name, platform: "x", platformUserId: name });
      for (let i = 0; i < size; i += 1) {
        createIdentity({ contactId: contact.id, platform: "x", platformUserId: nanoid(), isActive: 1 });
        seedPublishedContent(contact.id, 1_790_000_000 + i);
        logInteraction({ contactId: contact.id, interactionType: "like", scope: "shared" });
      }
      for (let i = 0; i < nicheCount; i += 1) {
        linkNiche(contact.id, upsertNiche({ name: `${name} niche ${i}`, nicheType: "interest", scope: "shared" }).id);
      }
      return contact.id;
    };

    const sparse = selects(seed("Sparse", 1));
    const dense = selects(seed("Dense", 6));
    const withoutNiches = selects(seed("Without niches", 1, 0));

    expect([sparse.niches, dense.niches, withoutNiches.niches]).toEqual([1, 6, 0]);
    expect(dense.count).toBe(sparse.count);
    expect(withoutNiches.count).toBe(sparse.count - 1);
  });
});
