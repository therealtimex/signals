import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { createContact } from "@/lib/db/queries/contacts";
import { dualWriteContactCompany } from "@/lib/db/contact-org-dual-write";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import {
  countOrgLinkedContacts,
  createOrg,
  ensureOrgByName,
  findOrgByName,
  getOrgById,
  listOrgLinkedContacts,
  listOrgsWithContactCounts,
} from "@/lib/db/queries/orgs";
import { GET as listOrgs, POST as createOrgRoute } from "@/app/api/orgs/route";
import { GET as getOrg } from "@/app/api/orgs/[id]/route";
import { GET as listOrgContacts } from "@/app/api/orgs/[id]/contacts/route";
import { db } from "@/lib/db/client";
import { orgs } from "@/lib/db/schema";
import { mergedIntoOrgId, mergeOrgs, resolveSurvivingOrgId } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";

describe("orgs queries and API", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("creates orgs and lists them with contact counts", () => {
    const org = createOrg({ name: "Acme Corp", domain: "acme.com", source: "test" });
    const contact = createContact({ name: "Jordan Lee", company: "Acme Corp" });
    dualWriteContactCompany(contact.id, "Acme Corp", "Engineer");

    const listed = listOrgsWithContactCounts({ search: "Acme" });
    expect(listed.total).toBe(1);
    expect(listed.data[0]?.id).toBe(org.id);
    expect(listed.data[0]?.contactCount).toBe(1);
    expect(countOrgLinkedContacts(org.id)).toBe(1);

    const linked = listOrgLinkedContacts(org.id);
    expect(linked).toHaveLength(1);
    expect(linked[0]?.name).toBe("Jordan Lee");
    expect(linked[0]?.worksAtTitle).toBe("Engineer");
  });

  it("filters and sorts the list on the fields that actually carry data", () => {
    const solo = createOrg({ name: "Zeta Solo", source: "test" });
    const crowd = createOrg({ name: "Alpha Crowd", source: "test" });
    createOrg({ name: "Empty Co", source: "test" });

    for (const name of ["Solo Person"]) {
      const c = createContact({ name });
      dualWriteContactCompany(c.id, "Zeta Solo", "Role");
    }
    for (const name of ["Crowd One", "Crowd Two", "Crowd Three"]) {
      const c = createContact({ name });
      dualWriteContactCompany(c.id, "Alpha Crowd", "Role");
    }

    const multiple = listOrgsWithContactCounts({ people: "multiple" });
    expect(multiple.data.map((o) => o.id)).toEqual([crowd.id]);

    const unlinked = listOrgsWithContactCounts({ people: "unlinked" });
    expect(unlinked.data.map((o) => o.name)).toContain("Empty Co");
    expect(unlinked.data.map((o) => o.id)).not.toContain(solo.id);

    // Most-people ordering is what makes the list useful when almost every org has exactly one.
    const byPeople = listOrgsWithContactCounts({ sort: "people" });
    expect(byPeople.data[0]?.id).toBe(crowd.id);

    const byName = listOrgsWithContactCounts({ sort: "name" });
    expect(byName.data[0]?.name).toBe("Alpha Crowd");
  });

  it("omits the org's own name from its linked-people summary", () => {
    // A company page stored as a contact links to its own org (#442).
    createOrg({ name: "Selfsame Inc", source: "test" });
    const twin = createContact({ name: "Selfsame Inc" });
    const person = createContact({ name: "Real Employee" });
    dualWriteContactCompany(twin.id, "Selfsame Inc", "Company Profile");
    dualWriteContactCompany(person.id, "Selfsame Inc", "Engineer");

    const row = listOrgsWithContactCounts({ search: "Selfsame" }).data[0]!;
    expect(row.contactCount).toBe(2);
    expect(row.linkedContactNames).toEqual(["Real Employee"]);
  });

  it("splits the list by creation source", () => {
    const imported = createOrg({
      name: "Imported Co",
      source: "test",
      provenance: "import:linkedin_csv",
    });
    const agentMade = createOrg({
      name: "Agent Co",
      source: "test",
      provenance: "agent:create_contact",
    });

    expect(listOrgsWithContactCounts({ source: "import" }).data.map((o) => o.id)).toEqual([imported.id]);
    expect(listOrgsWithContactCounts({ source: "agent" }).data.map((o) => o.id)).toEqual([agentMade.id]);
  });

  it("excludes local_only works_at edges by default", () => {
    const org = createOrg({ name: "Scoped Corp", source: "test" });
    const sharedContact = createContact({ name: "Shared Person" });
    const localContact = createContact({ name: "Private Person" });

    dualWriteContactCompany(sharedContact.id, "Scoped Corp", "Public role");
    upsertGraphEdge({
      srcType: "contact",
      srcId: localContact.id,
      dstType: "org",
      dstId: org.id,
      edgeType: "works_at",
      scope: "local_only",
      properties: JSON.stringify({ title: "Hidden role" }),
      source: "test",
    });

    expect(countOrgLinkedContacts(org.id)).toBe(1);
    expect(listOrgLinkedContacts(org.id)).toHaveLength(1);
    expect(listOrgLinkedContacts(org.id)[0]?.name).toBe("Shared Person");

    expect(countOrgLinkedContacts(org.id, { includeLocalOnly: true })).toBe(2);
    expect(listOrgLinkedContacts(org.id, { includeLocalOnly: true })).toHaveLength(2);

    const listed = listOrgsWithContactCounts({ search: "Scoped" });
    expect(listed.data[0]?.contactCount).toBe(1);
    const listedPrivate = listOrgsWithContactCounts({
      search: "Scoped",
      includeLocalOnly: true,
    });
    expect(listedPrivate.data[0]?.contactCount).toBe(2);
  });

  it("GET/POST /api/orgs and GET /api/orgs/[id]/contacts", async () => {
    const createReq = new NextRequest("http://localhost/api/orgs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "RealtimeX",
        orgType: "company",
        domain: "realtimex.ai",
        website: "www.realtimex.ai",
      }),
    });
    const createRes = await createOrgRoute(createReq);
    expect(createRes.status).toBe(201);
    const org = await createRes.json();
    expect(org.website).toBe("https://www.realtimex.ai/");

    const contact = createContact({ name: "Dev Test", company: "RealtimeX" });
    dualWriteContactCompany(contact.id, "RealtimeX", "Founder");

    const listRes = await listOrgs(new NextRequest("http://localhost/api/orgs?search=Realtime"));
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.total).toBe(1);
    expect(listBody.data[0]?.contactCount).toBe(1);

    const getRes = await getOrg(new NextRequest(`http://localhost/api/orgs/${org.id}`), {
      params: Promise.resolve({ id: org.id }),
    });
    expect(getRes.status).toBe(200);
    const fetched = await getRes.json();
    expect(fetched.name).toBe("RealtimeX");

    const contactsRes = await listOrgContacts(
      new NextRequest(`http://localhost/api/orgs/${org.id}/contacts`),
      { params: Promise.resolve({ id: org.id }) },
    );
    expect(contactsRes.status).toBe(200);
    const contactsBody = await contactsRes.json();
    expect(contactsBody.total).toBe(1);
    expect(contactsBody.data[0]?.name).toBe("Dev Test");
  });

  it("POST /api/orgs answers with the company that is left when the one with this name was merged", async () => {
    const create = async (name: string) => {
      const res = await createOrgRoute(new NextRequest("http://localhost/api/orgs", { method: "POST", body: JSON.stringify({ name }) }));
      return [res.status, ((await res.json()) as { id: string }).id];
    };
    const [elm, birch, fir] = ["Elm", "Birch", "Fir"].map((name) => createOrg({ name }).id);
    mergeOrgs({ primaryOrgId: birch!, secondaryOrgIds: [fir!], options: { force: true } });
    expect(await create("Fir")).toEqual([201, birch]);
    mergeOrgs({ primaryOrgId: elm!, secondaryOrgIds: [birch!], options: { force: true } });
    for (const name of ["Fir", "Birch", "Elm"]) expect(await create(name)).toEqual([201, elm]);
    // The query itself answers with the row of that name.
    expect(createOrg({ name: "Fir" }).id).toBe(fir);

    // Many merges in a row: nobody gets a company in the middle, which no list shows.
    const row = Array.from({ length: 13 }, (_, i) => createOrg({ name: `Oak ${i}` }).id);
    for (let i = 1; i < row.length; i++) mergeOrgs({ primaryOrgId: row[i]!, secondaryOrgIds: [row[i - 1]!], options: { force: true } });
    for (let i = 0; i < row.length; i++) expect(await create(`Oak ${i}`)).toEqual([201, row.at(-1)]);
    expect(mergedIntoOrgId(getOrgById(row.at(-1)!)!.metadata)).toBeNull();
  });

  it("rejects invalid website URLs on POST /api/orgs", async () => {
    const createReq = new NextRequest("http://localhost/api/orgs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bad URL Co",
        website: "not a url",
      }),
    });
    const createRes = await createOrgRoute(createReq);
    expect(createRes.status).toBe(400);
    const body = await createRes.json();
    expect(body.error).toBe("Invalid website URL");
  });

  it("GET /api/orgs/[id]/contacts excludes local_only edges unless opted in", async () => {
    const org = createOrg({ name: "API Scope Co", source: "test" });
    const sharedContact = createContact({ name: "Visible" });
    const localContact = createContact({ name: "Hidden" });
    dualWriteContactCompany(sharedContact.id, "API Scope Co", "CEO");
    upsertGraphEdge({
      srcType: "contact",
      srcId: localContact.id,
      dstType: "org",
      dstId: org.id,
      edgeType: "works_at",
      scope: "local_only",
      properties: JSON.stringify({ title: "Advisor" }),
      source: "test",
    });

    const defaultRes = await listOrgContacts(
      new NextRequest(`http://localhost/api/orgs/${org.id}/contacts`),
      { params: Promise.resolve({ id: org.id }) },
    );
    const defaultBody = await defaultRes.json();
    expect(defaultBody.total).toBe(1);
    expect(defaultBody.data[0]?.name).toBe("Visible");

    const privateRes = await listOrgContacts(
      new NextRequest(
        `http://localhost/api/orgs/${org.id}/contacts?includeLocalOnly=true`,
      ),
      { params: Promise.resolve({ id: org.id }) },
    );
    const privateBody = await privateRes.json();
    expect(privateBody.total).toBe(2);
  });
});

describe("finding a company by its name", () => {
  const add = (id: string, name: string, metadata = "{}") =>
    db.insert(orgs).values({ id, name, metadata, source: "test" }).run();
  beforeEach(resetCoreTables);

  it("takes the one stored first when two share a key, for a contact's company and for a new one", () => {
    // Ids and names sort the other way round, so another order would choose the second.
    add("z-first", "company 7");
    add("a-second", "COMPANY 7");
    expect(findOrgByName(" Company  7")?.id).toBe("z-first");
    expect(ensureOrgByName("COMPANY 7").id).toBe("z-first");
    expect(createOrg({ name: "COMPANY 7", source: "test" }).id).toBe("z-first");
  });

  it("gives the whole row, and finds accents and a company added later", () => {
    add("cafe", "CAFÉ Đà Nẵng");
    expect(findOrgByName("café đà nẵng")).toEqual(getOrgById("cafe"));
    expect(findOrgByName("Later")).toBeUndefined();
    add("later", "Later");
    expect(findOrgByName("later")?.id).toBe("later");
  });

  it("isn't disturbed by a company whose name is only spaces", () => {
    add("blank", "   ");
    add("acme", "Acme");
    expect(findOrgByName("acme")?.id).toBe("acme");
    expect(findOrgByName("Nobody")).toBeUndefined();
    expect(findOrgByName("")?.id).toBe("blank");
  });

  it("follows a merged company to the one that is left", () => {
    add("old", "Old Name", JSON.stringify({ mergedIntoOrgId: "middle" }));
    add("middle", "Middle Name", JSON.stringify({ mergedIntoOrgId: "left" }));
    add("left", "New Name");
    expect(findOrgByName("old name")?.id).toBe("left");
    expect(ensureOrgByName("OLD NAME").id).toBe("left");
  });

  it("comes to an end in a circle of merged companies, with the one that was asked for", () => {
    add("one", "One", JSON.stringify({ mergedIntoOrgId: "two" }));
    add("two", "Two", JSON.stringify({ mergedIntoOrgId: "three" }));
    add("three", "Three", JSON.stringify({ mergedIntoOrgId: "two" }));
    add("self", "Self", JSON.stringify({ mergedIntoOrgId: "self" }));
    expect(["one", "two", "three", "self"].map((id) => resolveSurvivingOrgId(id))).toEqual(["one", "two", "three", "self"]);
  });
});
