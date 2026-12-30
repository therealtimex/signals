import { beforeEach, describe, expect, it } from "vitest";
import { nanoid } from "nanoid";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact } from "@/lib/db/queries/contacts";
import { dualWriteContactCompany } from "@/lib/db/contact-org-dual-write";
import {
  createOrg,
  ensureOrgByName,
  listOrgsWithContactCounts,
  getOrgById,
  getOrgByDomain,
} from "@/lib/db/queries/orgs";
import { upsertOrgIdentity } from "@/lib/db/queries/org-identities";
import { db, sqlite } from "@/lib/db/client";
import { upsertEvent } from "@/lib/db/queries/events";
import { createGoal } from "@/lib/db/queries/goals";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import {
  contactEmployments,
  graphEdges,
  orgDomains,
  orgEmailPatterns,
  orgIdentities,
  orgs,
} from "@/lib/db/schema";
import { and, eq } from "drizzle-orm";
import { mergeOrgs, MergeOrgsError, mergedIntoOrgId, resolveSurvivingOrgId } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";

function employ(name: string, orgName: string, title: string) {
  const contact = createContact({ name });
  dualWriteContactCompany(contact.id, orgName, title);
  return contact;
}

/**
 * `dualWriteContactCompany` retires a contact's previous `works_at` edge, so it cannot express
 * "employed at both orgs" — the state a merge collision needs. Insert the rows directly.
 */
function employAt(contactId: string, orgId: string, title: string | null, startedAt?: number) {
  const id = nanoid();
  db.insert(contactEmployments)
    .values({
      id,
      contactId,
      orgId,
      title,
      startedAt: startedAt ?? null,
      isCurrent: true,
      source: "test",
    })
    .run();
  return id;
}

describe("mergeOrgs", () => {
  beforeEach(() => resetCoreTables());

  it("dry run is the real transaction rolled back, so the report is exact", () => {
    const survivor = createOrg({ name: "Survivor", source: "test" });
    const doomed = createOrg({ name: "Doomed", source: "test" });
    employ("Person A", "Doomed", "Engineer");

    const dry = mergeOrgs({
      primaryOrgId: survivor.id,
      secondaryOrgIds: [doomed.id],
      options: { dryRun: true },
    });
    // Nothing was written.
    expect(mergedIntoOrgId(getOrgById(doomed.id)?.metadata)).toBeNull();

    const real = mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });
    expect({ ...dry, dryRun: false }).toEqual(real);
    expect(mergedIntoOrgId(getOrgById(doomed.id)?.metadata)).toBe(survivor.id);
  });

  it.each([["local_only", "shared"], ["shared", "local_only"], ["shared", "shared"]] as const)(
    "links of a private company stay private, whichever is kept (kept: %s, other: %s)",
    (keptScope, otherScope) => {
      const isPrivate = keptScope === "local_only" || otherScope === "local_only";
      const kept = createOrg({ name: "Keeper", source: "test" }).id;
      const other = createOrg({ name: "Goner", source: "test" }).id;
      for (const [id, scope] of [[kept, keptScope], [other, otherScope]] as const) db.update(orgs).set({ scope }).where(eq(orgs.id, id)).run();
      const goal = createGoal({ name: "Tender", goalType: "lead_generation", targetValue: 1, unit: "partners" }).id;
      const event = upsertEvent({ name: "Tea fair" }).event.id;
      const third = createOrg({ name: "Third", source: "test" }).id;
      const LINKS = [
        ["org", other, "goal", goal, "bids_for"], ["org", other, "goal", goal, "contributes_to"], ["goal", goal, "org", other, "shortlists"],
        ["org", other, "event", event, "sponsored"], ["org", other, "org", third, "supplies"],
      ] as const;
      for (const [srcType, srcId, dstType, dstId, edgeType] of LINKS) upsertGraphEdge({ srcType, srcId, dstType, dstId, edgeType });
      mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [other], options: { force: true } });
      const scopes = Object.fromEntries(db.select().from(graphEdges).all().map((edge) => {
        expect([edge.srcId, edge.dstId]).toContain(kept);
        return [edge.edgeType, edge.scope];
      }));
      const expected = isPrivate ? "local_only" : "shared";
      expect(scopes).toEqual({ bids_for: expected, contributes_to: expected, shortlists: expected, sponsored: expected, supplies: "shared" });
    },
  );

  it("leaves no row anywhere pointing at the tombstone", () => {
    const survivor = createOrg({ name: "Keeper", domain: "keeper.com", source: "test" });
    const doomed = createOrg({ name: "Goner", domain: "goner.com", source: "test" });
    employ("Employee", "Goner", "Engineer");
    db.insert(orgEmailPatterns)
      .values({ id: nanoid(), orgId: doomed.id, pattern: "{first}", rank: 1, confidence: "medium", score: 0.5, evaluatedAt: 0, source: "test" })
      .run();

    mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    // Enumerated from the schema rather than a hand-written list, so a new org_id column is caught.
    const columns = sqlite
      .prepare(
        `SELECT m.name AS tbl, p.name AS col
           FROM sqlite_master m JOIN pragma_table_info(m.name) p
          WHERE m.type = 'table' AND p.name LIKE '%org_id%'`,
      )
      .all() as { tbl: string; col: string }[];
    expect(columns.length).toBeGreaterThan(5);

    for (const { tbl, col } of columns) {
      const row = sqlite
        .prepare(`SELECT COUNT(*) AS n FROM "${tbl}" WHERE "${col}" = ?`)
        .get(doomed.id) as { n: number };
      expect(`${tbl}.${col}=${row.n}`).toBe(`${tbl}.${col}=0`);
    }
    for (const side of ["src", "dst"] as const) {
      const row = sqlite
        .prepare(`SELECT COUNT(*) AS n FROM graph_edges WHERE ${side}_type='org' AND ${side}_id = ?`)
        .get(doomed.id) as { n: number };
      expect(`graph_edges.${side}=${row.n}`).toBe(`graph_edges.${side}=0`);
    }
  });

  it("keeps the survivor's domain and demotes the rest to aliases", () => {
    const survivor = createOrg({ name: "Alpha", domain: "alpha.com", source: "test" });
    const doomed = createOrg({ name: "Alpha Two", domain: "alpha-two.com", source: "test" });

    const result = mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    expect(result.plan.domain.primary).toBe("alpha.com");
    expect(result.plan.domain.aliases.map((a) => a.domain)).toContain("alpha-two.com");
    expect(getOrgById(survivor.id)?.domain).toBe("alpha.com");
    expect(getOrgById(doomed.id)?.domain).toBeNull();
    const aliases = db.select().from(orgDomains).where(eq(orgDomains.orgId, survivor.id)).all();
    expect(aliases.map((a) => a.domain).sort()).toEqual(["alpha-two.com", "alpha.com"]);
  });

  it("adopts the secondary's domain when the survivor has none", () => {
    const survivor = createOrg({ name: "Beta", source: "test" });
    const doomed = createOrg({ name: "Beta Two", domain: "beta-two.com", source: "test" });

    const result = mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    expect(result.plan.domain.primary).toBe("beta-two.com");
    expect(getOrgById(survivor.id)?.domain).toBe("beta-two.com");
  });

  it("honours an explicit domain override and rejects one that belongs to nobody", () => {
    const survivor = createOrg({ name: "Gamma", domain: "gamma.com", source: "test" });
    const doomed = createOrg({ name: "Gamma Two", domain: "gamma-two.com", source: "test" });

    const result = mergeOrgs({
      primaryOrgId: survivor.id,
      secondaryOrgIds: [doomed.id],
      options: { domain: "gamma-two.com" },
    });
    expect(result.plan.domain.primary).toBe("gamma-two.com");
    expect(getOrgById(survivor.id)?.domain).toBe("gamma-two.com");

    const a = createOrg({ name: "Delta", source: "test" });
    const b = createOrg({ name: "Delta Two", source: "test" });
    expect(() =>
      mergeOrgs({ primaryOrgId: a.id, secondaryOrgIds: [b.id], options: { domain: "nobody.com" } }),
    ).toThrow(MergeOrgsError);
  });

  it("folds an employment on an equal or blank title and keeps distinct ones as stints", () => {
    // Deliberately not "Foldco" / "Foldco Ltd": orgNameKey strips corporate suffixes, so those two
    // are one org and ensureOrgByName would hand back the same record.
    const survivor = ensureOrgByName("Foldco Alpha");
    const doomed = ensureOrgByName("Foldco Beta");

    const equal = createContact({ name: "Equal Title" });
    employAt(equal.id, survivor.id, "Engineer");
    employAt(equal.id, doomed.id, "engineer");

    const blank = createContact({ name: "Blank Title" });
    employAt(blank.id, survivor.id, null);
    employAt(blank.id, doomed.id, "Engineer");

    const distinct = createContact({ name: "Distinct Title" });
    employAt(distinct.id, survivor.id, "Engineer");
    employAt(distinct.id, doomed.id, "Chief Scientist");
    const result = mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    const byContact = new Map(result.plan.employments.map((e) => [e.contactId, e.action]));
    expect(byContact.get(equal.id)).toBe("fold");
    // A blank title on either side means "same job, less detail", not a second job.
    expect(byContact.get(blank.id)).toBe("fold");
    expect(byContact.get(distinct.id)).toBe("stint");
    expect(result.dropped.contactEmployments).toBe(2);

    const equalRows = db
      .select()
      .from(contactEmployments)
      .where(eq(contactEmployments.contactId, equal.id))
      .all();
    expect(equalRows).toHaveLength(1);
  });

  describe("jobs of different scopes", () => {
    type Scope = "shared" | "local_only";
    /** Merges Goner into Keeper. Ida has a job at each; gives the jobs afterwards. */
    let pair = 0;
    const merge = (kept: { org: Scope; job: Scope; title: string | null }, other: { org: Scope; job: Scope; title: string | null }) => {
      pair += 1;
      const contactId = createContact({ name: "Ida" }).id;
      const [keeper, goner] = [["Keeper", kept], ["Goner", other]].map(([name, { org, job, title }]: any) => {
        const id = createOrg({ name: `${name} ${pair}`, source: "test" }).id;
        db.update(orgs).set({ scope: org }).where(eq(orgs.id, id)).run();
        employAt(contactId, id, title);
        db.update(contactEmployments).set({ scope: job }).where(eq(contactEmployments.orgId, id)).run();
        return id;
      });
      mergeOrgs({ primaryOrgId: keeper!, secondaryOrgIds: [goner!], options: { force: true } });
      return db.select().from(contactEmployments).where(eq(contactEmployments.contactId, contactId)).all().map(({ orgId, title, scope }) => {
        expect(orgId).toBe(keeper);
        return `${title} ${scope}`;
      }).sort();
    };

    it("stay two jobs, each with its own title", () => {
      expect(merge({ org: "shared", job: "shared", title: null }, { org: "shared", job: "local_only", title: "Cook" })).toEqual(["Cook local_only", "null shared"]);
      expect(merge({ org: "shared", job: "local_only", title: "Cook" }, { org: "shared", job: "shared", title: "Cook" })).toEqual(["Cook local_only", "Cook shared"]);
    });

    it("are private when they come from a private company to a shared one", () => {
      expect(merge({ org: "shared", job: "shared", title: null }, { org: "local_only", job: "shared", title: "Cook" })).toEqual(["Cook local_only", "null shared"]);
      expect(merge({ org: "shared", job: "local_only", title: null }, { org: "local_only", job: "shared", title: "Cook" })).toEqual(["Cook local_only"]);
      expect(merge({ org: "shared", job: "shared", title: "Baker" }, { org: "local_only", job: "shared", title: "Cook" })).toEqual(["Baker shared", "Cook local_only"]);
    });

    it("keep their scope at a private company, and between two private ones", () => {
      expect(merge({ org: "local_only", job: "shared", title: null }, { org: "shared", job: "shared", title: "Cook" })).toEqual(["Cook shared"]);
      expect(merge({ org: "local_only", job: "shared", title: "Baker" }, { org: "local_only", job: "shared", title: "Cook" })).toEqual(["Baker shared", "Cook shared"]);
    });
  });

  it("never folds two rows whose start dates disagree", () => {
    const survivor = createOrg({ name: "Rehire", source: "test" });
    const doomed = createOrg({ name: "Rehire Inc", source: "test" });
    const contact = createContact({ name: "Boomerang" });

    employAt(contact.id, survivor.id, "Engineer", 1_600_000_000);
    employAt(contact.id, doomed.id, "Engineer", 1_700_000_000);

    const result = mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    expect(result.plan.employments[0]?.action).toBe("stint");
    expect(
      db.select().from(contactEmployments).where(eq(contactEmployments.contactId, contact.id)).all(),
    ).toHaveLength(2);
  });

  it("drops a colliding email pattern and a colliding graph edge", () => {
    const survivor = createOrg({ name: "Collide", source: "test" });
    const doomed = createOrg({ name: "Collide Inc", source: "test" });
    for (const orgId of [survivor.id, doomed.id]) {
      db.insert(orgEmailPatterns)
        .values({ id: nanoid(), orgId, pattern: "{first}.{last}", rank: 1, confidence: "medium", score: 0.5, evaluatedAt: 0, source: "test" })
        .run();
    }
    const contact = createContact({ name: "Edge Person" });
    for (const orgId of [survivor.id, doomed.id]) {
      db.insert(graphEdges)
        .values({
          id: nanoid(),
          srcType: "contact",
          srcId: contact.id,
          dstType: "org",
          dstId: orgId,
          edgeType: "follows",
          scope: "shared",
          source: "test",
        })
        .run();
    }

    const result = mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    expect(result.dropped.orgEmailPatterns).toBe(1);
    expect(result.dropped.graphEdges).toBeGreaterThanOrEqual(1);
    expect(
      db.select().from(orgEmailPatterns).where(eq(orgEmailPatterns.orgId, survivor.id)).all(),
    ).toHaveLength(1);
  });

  it("makes the merge durable: name lookup resolves and the list hides the tombstone", () => {
    const survivor = createOrg({ name: "Durable Co", source: "test" });
    const doomed = createOrg({ name: "Durable Company", source: "test" });

    mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    // Without this the next import re-attaches to the tombstone and the merge un-happens.
    expect(ensureOrgByName("Durable Company").id).toBe(survivor.id);
    expect(resolveSurvivingOrgId(doomed.id)).toBe(survivor.id);

    const listed = listOrgsWithContactCounts({ pageSize: 100 }).data.map((o) => o.id);
    expect(listed).toContain(survivor.id);
    expect(listed).not.toContain(doomed.id);
  });

  it("keeps a legacy orgs.domain-only secondary domain as an alias", () => {
    // Review found this: the union carried the domain for the plan, but no org_domains row existed
    // to re-point, so nulling orgs.domain erased it from persistent state entirely.
    const survivor = createOrg({ name: "Legacy Keeper", domain: "keeper.com", source: "test" });
    const doomed = createOrg({ name: "Legacy Goner", domain: "goner.com", source: "test" });
    db.delete(orgDomains).where(eq(orgDomains.orgId, doomed.id)).run();

    const result = mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    expect(result.plan.domain.primary).toBe("keeper.com");
    expect(result.plan.domain.aliases.map((a) => a.domain)).toContain("goner.com");
    const persisted = db.select().from(orgDomains).where(eq(orgDomains.orgId, survivor.id)).all();
    expect(persisted.map((r) => r.domain).sort()).toEqual(["goner.com", "keeper.com"]);
    expect(getOrgByDomain("goner.com")?.id).toBe(survivor.id);
  });

  it("refuses a pair the duplicate detector would not suggest, unless forced", () => {
    const parent = createOrg({ name: "Lockheed Martin", source: "test" });
    const arm = createOrg({ name: "Lockheed Martin Ventures", source: "test" });

    const refused = mergeOrgs({ primaryOrgId: parent.id, secondaryOrgIds: [arm.id] });
    expect(refused.merged[0]?.status).toBe("skipped");
    expect(refused.merged[0]?.detail).toMatch(/distinct entities/i);
    expect(mergedIntoOrgId(getOrgById(arm.id)?.metadata)).toBeNull();

    const forced = mergeOrgs({
      primaryOrgId: parent.id,
      secondaryOrgIds: [arm.id],
      options: { force: true },
    });
    expect(forced.merged[0]?.status).toBe("merged");
    expect(mergedIntoOrgId(getOrgById(arm.id)?.metadata)).toBe(parent.id);
  });

  describe("a pair that is marked as different (#747)", () => {
    const orgsNamed = (...names: string[]) => names.map((name) => createOrg({ name, source: "test" }).id);
    const mark = (srcId: string, dstId: string, properties: object = {}, scope: "shared" | "local_only" = "shared") =>
      upsertGraphEdge({ srcType: "org", srcId, dstType: "org", dstId, edgeType: "distinct_from", properties: JSON.stringify(properties), scope, source: "test" });
    const merge = (ids: string[], options: object = {}) =>
      mergeOrgs({ primaryOrgId: ids[0]!, secondaryOrgIds: ids.slice(1), options }).merged.map(({ status, detail }) => [status, detail]);
    const named = (why = "") => ["merged", `Marked as a different company (distinct_from)${why}`];
    const marks = () => db.select().from(graphEdges).where(eq(graphEdges.edgeType, "distinct_from")).all().map(({ srcId, dstId }) => [srcId, dstId]);

    it.each(["from the survivor", "to the survivor"])("is merged, and the answer and the dry run name the reason: %s", (direction) => {
      const [kept, other, third] = orgsNamed("Acme", "Acme Bakery", "Acme Inc") as [string, string, string];
      if (direction === "from the survivor") mark(kept, other, { reason: " Two owners " });
      else mark(other, kept, { reason: " Two owners " });
      for (const options of [{ dryRun: true }, {}]) expect(merge([kept, other, third], options)).toEqual([named(": Two owners"), ["merged", undefined]]);
      expect(mergedIntoOrgId(getOrgById(other)?.metadata)).toBe(kept);
      expect(marks()).toEqual([]);
      expect(merge([kept, other])).toEqual([["already_merged", undefined]]);
    });

    it.each(["from the one that is merged", "to the one that is merged", "both"])("keeps its mark when one of the two is merged into a third company: %s", (direction) => {
      const [kept, second, third] = orgsNamed("Acme", "Acme Inc", "Acme Bakery") as [string, string, string];
      if (direction !== "to the one that is merged") mark(second, third);
      if (direction !== "from the one that is merged") mark(third, second);
      merge([kept, second]);
      expect(marks().sort()).toEqual([
        ...(direction !== "to the one that is merged" ? [[kept, third]] : []), ...(direction !== "from the one that is merged" ? [[third, kept]] : []),
      ].sort());
      expect(merge([second, third], { dryRun: true })).toEqual([named()]);
    });

    it("is named when the first of the two was merged in the same call", () => {
      const ids = orgsNamed("Acme", "Acme Inc", "Acme Bakery") as [string, string, string];
      mark(ids[1], ids[2]);
      expect(merge(ids)).toEqual([["merged", undefined], named()]);
    });

    it("isn't named without includeLocalOnly when only that shows the mark", () => {
      const [kept, other] = orgsNamed("Acme", "Acme Bakery") as [string, string];
      mark(kept, other, { reason: "Two owners" }, "local_only");
      expect(merge([kept, other], { sharedOnly: true, dryRun: true })).toEqual([["merged", undefined]]);
      expect(merge([kept, other], { dryRun: true })).toEqual([named(": Two owners")]);
      mark(other, kept, { reason: "Another street" });
      expect(merge([kept, other], { sharedOnly: true, dryRun: true })).toEqual([named(": Another street")]);
    });

    it("is read with includeLocalOnly when one of the two is, also after a merge of that one", async () => {
      const [kept, other, secret] = orgsNamed("Harbor Point", "Harbor Point Bakery", "Harbor Point Quiet") as [string, string, string];
      db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, secret)).run();
      mark(kept, secret, { reason: "Two owners" });
      const edges = async (more: object = {}) =>
        ((await invokeAgentTool("query_graph", { nodeType: "org", nodeId: kept, ...more })) as { edges: { edgeType: string }[] }).edges.map(({ edgeType }) => edgeType);
      expect([await edges(), await edges({ includeLocalOnly: true })]).toEqual([[], ["distinct_from"]]);
      merge([other, secret]);
      const found = async (more: object = {}) => ((await invokeAgentTool("find_duplicate_orgs", more)) as { candidates: unknown[] }).candidates.length;
      expect([await found(), await found({ includeLocalOnly: true })]).toEqual([1, 0]);
      expect(db.select().from(graphEdges).where(eq(graphEdges.edgeType, "distinct_from")).all().map(({ scope }) => scope)).toEqual(["local_only"]);
      expect(merge([kept, other], { sharedOnly: true, dryRun: true })).toEqual([["merged", undefined]]);
    });

    it.each([["no reason", {}], ["an empty one", { reason: " " }], ["one that isn't text", { reason: 7 }]])("is named with %s", (_what, properties) => {
      const [kept, other] = orgsNamed("Acme", "Acme Bakery") as [string, string];
      mark(kept, other, properties);
      expect(merge([kept, other], { dryRun: true })).toEqual([named()]);
      // The other direction has a reason, and counts whether it is the older mark or the newer one.
      mark(other, kept, { reason: "Two owners" });
      for (const createdAt of [0, 4102444800]) {
        db.update(graphEdges).set({ createdAt }).where(eq(graphEdges.srcId, other)).run();
        expect(merge([kept, other], { dryRun: true })).toEqual([named(": Two owners")]);
      }
    });
  });

  it("leaves the survivor with one primary identity and one selected email pattern", () => {
    const survivor = createOrg({ name: "Flagco", source: "test" });
    const doomed = createOrg({ name: "Flagco Two", source: "test" });

    // `org_identities.is_primary` is a plain integer column, not boolean-mode.
    for (const [orgId, handle] of [[survivor.id, "flagco"], [doomed.id, "flagco2"]] as const) {
      const identity = upsertOrgIdentity({ orgId, platform: "linkedin", platformUserId: handle });
      db.update(orgIdentities).set({ isPrimary: 1 }).where(eq(orgIdentities.id, identity.id)).run();
    }
    for (const [orgId, pattern] of [[survivor.id, "{first}"], [doomed.id, "{last}"]] as const) {
      db.insert(orgEmailPatterns)
        .values({
          id: nanoid(),
          orgId,
          pattern,
          rank: 1,
          confidence: "medium",
          score: 0.5,
          evaluatedAt: 0,
          isSelected: true,
          source: "test",
        })
        .run();
    }

    mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    const primaries = db
      .select()
      .from(orgIdentities)
      .where(and(eq(orgIdentities.orgId, survivor.id), eq(orgIdentities.isPrimary, 1)))
      .all();
    expect(primaries).toHaveLength(1);

    const selected = db
      .select()
      .from(orgEmailPatterns)
      .where(and(eq(orgEmailPatterns.orgId, survivor.id), eq(orgEmailPatterns.isSelected, true)))
      .all();
    expect(selected).toHaveLength(1);
  });

  it("absorbs avatarUrl but never overwrites a non-JSON tags column", () => {
    const survivor = createOrg({ name: "Absorb", source: "test" });
    const doomed = createOrg({ name: "Absorb Two", source: "test" });
    db.update(orgs)
      .set({ tags: "legacy-primary-tag" })
      .where(eq(orgs.id, survivor.id))
      .run();
    db.update(orgs)
      .set({ avatarUrl: "https://cdn.example/logo.png", tags: JSON.stringify(["secondary"]) })
      .where(eq(orgs.id, doomed.id))
      .run();

    mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    const after = getOrgById(survivor.id)!;
    expect(after.avatarUrl).toBe("https://cdn.example/logo.png");
    // Raw legacy text is the survivor's value; a JSON array must not be written over it.
    expect(after.tags).toBe("legacy-primary-tag");
  });

  it("unions tags when the survivor's column is a parseable array", () => {
    const survivor = createOrg({ name: "Taggy", source: "test" });
    const doomed = createOrg({ name: "Taggy Two", source: "test" });
    db.update(orgs).set({ tags: JSON.stringify(["a"]) }).where(eq(orgs.id, survivor.id)).run();
    db.update(orgs).set({ tags: JSON.stringify(["b"]) }).where(eq(orgs.id, doomed.id)).run();

    mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    expect(JSON.parse(getOrgById(survivor.id)!.tags ?? "[]").sort()).toEqual(["a", "b"]);
  });

  it("refuses a self-merge, an empty set, and an oversized batch", () => {
    const org = createOrg({ name: "Guarded", source: "test" });
    expect(() => mergeOrgs({ primaryOrgId: org.id, secondaryOrgIds: [org.id] })).toThrow(/itself/);
    expect(() => mergeOrgs({ primaryOrgId: org.id, secondaryOrgIds: [] })).toThrow(/at least one/i);
    expect(() =>
      mergeOrgs({ primaryOrgId: org.id, secondaryOrgIds: Array.from({ length: 21 }, () => nanoid()) }),
    ).toThrow(/at most/i);
  });

  it("reports a forced pair as already_merged on replay, not as a distinct-name refusal", () => {
    // The name guard must not run ahead of the tombstone check: replaying a merge has to report
    // what happened to the record, not re-judge its name.
    const parent = createOrg({ name: "Replay Martin", source: "test" });
    const arm = createOrg({ name: "Replay Martin Ventures", source: "test" });

    mergeOrgs({ primaryOrgId: parent.id, secondaryOrgIds: [arm.id], options: { force: true } });
    const replay = mergeOrgs({ primaryOrgId: parent.id, secondaryOrgIds: [arm.id] });

    expect(replay.merged[0]?.status).toBe("already_merged");
  });

  it("skips a secondary already merged somewhere else rather than claiming it", () => {
    const a = createOrg({ name: "Target A", source: "test" });
    const b = createOrg({ name: "Target B", source: "test" });
    const moved = createOrg({ name: "Wanderer", source: "test" });

    mergeOrgs({ primaryOrgId: b.id, secondaryOrgIds: [moved.id] });
    const wrongTarget = mergeOrgs({ primaryOrgId: a.id, secondaryOrgIds: [moved.id] });

    expect(wrongTarget.merged[0]?.status).toBe("skipped");
    expect(wrongTarget.merged[0]?.detail).toContain(b.id);
    expect(mergedIntoOrgId(getOrgById(moved.id)?.metadata)).toBe(b.id);
  });

  it("counts a secondary-to-secondary edge once, as dropped", () => {
    const survivor = createOrg({ name: "Loopco", source: "test" });
    const doomed = createOrg({ name: "Loopco Two", source: "test" });
    db.insert(graphEdges)
      .values({
        id: nanoid(),
        srcType: "org",
        srcId: doomed.id,
        dstType: "org",
        dstId: doomed.id,
        edgeType: "related_to",
        scope: "shared",
        source: "test",
      })
      .run();

    const result = mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    // Re-pointing both endpoints would make this a self-loop on the survivor, so it is dropped —
    // and it must be classified once, not counted as moved by one pass and dropped by another.
    expect(result.dropped.graphEdges).toBe(1);
    expect(result.moved.graphEdges).toBeUndefined();
    expect(
      db.select().from(graphEdges).where(eq(graphEdges.edgeType, "related_to")).all(),
    ).toHaveLength(0);
  });

  it("reports an already-merged secondary instead of merging it twice", () => {
    const survivor = createOrg({ name: "Idem", source: "test" });
    const doomed = createOrg({ name: "Idem Two", source: "test" });

    mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });
    const again = mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [doomed.id] });

    expect(again.merged[0]?.status).toBe("already_merged");
  });
});
