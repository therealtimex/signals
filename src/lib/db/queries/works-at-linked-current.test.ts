import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { graphEdges, orgs } from "@/lib/db/schema";
import { createContact, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { listContactEmployments } from "@/lib/db/queries/contact-employments";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import {
  countOrgLinkedContacts,
  createOrg,
  listOrgLinkedContacts,
  listOrgs,
  listOrgsWithContactCounts,
} from "@/lib/db/queries/orgs";
import { resolvePopulationContactIds } from "@/lib/db/queries/simulations";
import { findDuplicateOrgs } from "@/lib/orgs/dedupe/detect";
import { resetCoreTables } from "@/test/db";

/**
 * A company write keeps the previous employer as a past employment (#584), so its `works_at` edge
 * stays with `is_current: false`. "Linked to an org" still means a current employee, as it did
 * when past edges were deleted: a former employee counts for, and is found by, the current
 * employer only.
 */
function orgId(name: string): string {
  const org = db.select().from(orgs).where(eq(orgs.name, name)).get();
  if (!org) throw new Error(`no org ${name}`);
  return org.id;
}

/** Worked at `from`, now at `to`, through the legacy company write. */
function mover(name: string, from: string, to?: string): string {
  const contact = createContact({ name, company: from, title: "Engineer" });
  if (to) updateContact(contact.id, { company: to, title: "Lead" });
  return contact.id;
}

function edgeIsCurrent(contactId: string, org: string): unknown {
  const edge = db
    .select()
    .from(graphEdges)
    .where(eq(graphEdges.srcId, contactId))
    .all()
    .find((row) => row.edgeType === "works_at" && row.dstId === orgId(org));
  return edge ? JSON.parse(edge.properties ?? "{}").is_current : undefined;
}

describe("a former employee is not linked to the old org", () => {
  let pat: string;

  beforeEach(() => {
    resetCoreTables();
    pat = mover("Pat Mover", "Globex", "Acme");
    // The fixture is what #584 keeps: a past Globex row and edge, and a current Acme one.
    expect(listContactEmployments(pat).map((row) => [row.orgId, row.isCurrent]).sort()).toEqual(
      [
        [orgId("Acme"), true],
        [orgId("Globex"), false],
      ].sort(),
    );
    expect(edgeIsCurrent(pat, "Globex")).toBe(false);
    expect(edgeIsCurrent(pat, "Acme")).toBe(true);
  });

  it("org counts, names and the linked-people list count current employees only", () => {
    expect(countOrgLinkedContacts(orgId("Globex"))).toBe(0);
    expect(countOrgLinkedContacts(orgId("Acme"))).toBe(1);
    expect(listOrgLinkedContacts(orgId("Globex"))).toEqual([]);
    expect(listOrgLinkedContacts(orgId("Acme")).map((c) => c.id)).toEqual([pat]);

    const rows = listOrgsWithContactCounts({ pageSize: 50 }).data;
    const globex = rows.find((row) => row.name === "Globex")!;
    const acme = rows.find((row) => row.name === "Acme")!;
    expect([globex.contactCount, globex.linkedContactNames]).toEqual([0, []]);
    expect([acme.contactCount, acme.linkedContactNames]).toEqual([1, ["Pat Mover"]]);
  });

  it("the org list's people filters and sort count current employees only", () => {
    mover("Sam Mover", "Globex", "Acme");
    mover("Kim Stayer", "Initech");

    const names = (opts: Parameters<typeof listOrgs>[0]) =>
      listOrgs({ pageSize: 50, ...opts }).data.map((org) => org.name);
    expect(names({ people: "unlinked" })).toContain("Globex");
    expect(names({ people: "unlinked" })).not.toContain("Acme");
    expect(names({ people: "multiple" })).toEqual(["Acme"]);
    // Two former employees must not rank Globex above Initech's one current employee.
    const byPeople = names({ sort: "people" });
    expect(byPeople.indexOf("Initech")).toBeLessThan(byPeople.indexOf("Globex"));
  });

  it("org dedupe suggests the record holding current employees as the survivor", () => {
    mover("Former One", "Bigco", "Elsewhere One");
    mover("Former Two", "Bigco", "Elsewhere Two");
    mover("Current One", "Bigco Inc");

    const candidate = findDuplicateOrgs().find((c) =>
      c.members.every((m) => m.name === "Bigco" || m.name === "Bigco Inc"),
    )!;
    expect(candidate.primaryOrgId).toBe(orgId("Bigco Inc"));
    expect(Object.fromEntries(candidate.members.map((m) => [m.name, m.contactCount]))).toEqual({
      Bigco: 0,
      "Bigco Inc": 1,
    });
  });

  it("a simulation population by org takes current employees only", () => {
    expect(resolvePopulationContactIds({ orgIds: [orgId("Globex")] })).toEqual([]);
    expect(resolvePopulationContactIds({ orgIds: [orgId("Acme")] })).toEqual([pat]);
  });

  it("contact search by company name finds current employees only", () => {
    expect(listContacts({ search: "Globex" }).data.map((c) => c.id)).toEqual([]);
    expect(listContacts({ search: "Acme" }).data.map((c) => c.id)).toEqual([pat]);
  });

  it("still counts a works_at edge that carries no is_current flag", () => {
    // Edges written before employment history carry no flag; every one of them was current.
    const legacy = createContact({ name: "Legacy Link" });
    const org = createOrg({ name: "Oldco", source: "test" });
    upsertGraphEdge({
      srcType: "contact",
      srcId: legacy.id,
      dstType: "org",
      dstId: org.id,
      edgeType: "works_at",
      properties: JSON.stringify({ title: "Founder" }),
      scope: "shared",
      source: "test",
    });

    expect(countOrgLinkedContacts(org.id)).toBe(1);
    expect(resolvePopulationContactIds({ orgIds: [org.id] })).toEqual([legacy.id]);
    expect(listOrgs({ people: "unlinked", pageSize: 50 }).data.map((o) => o.name)).not.toContain("Oldco");
  });
});
