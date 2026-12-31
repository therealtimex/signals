import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { DELETE } from "@/app/api/orgs/[id]/contacts/[contactId]/route";
import { PATCH } from "@/app/api/orgs/[id]/route";
import { POST } from "@/app/api/orgs/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContactEmployment, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact } from "@/lib/db/queries/contacts";
import { createOrg, findOrgByName, getOrgById, listOrgs, prepareOrgLookup, updateOrg } from "@/lib/db/queries/orgs";
import { orgActivities, orgs } from "@/lib/db/schema";
import { isOrgHidden, readOrgArchive } from "@/lib/orgs/archive-state";
import { findDuplicateOrgs } from "@/lib/orgs/dedupe/detect";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { mergedIntoOrgId } from "@/lib/orgs/tombstone";
import { resetCoreTables } from "@/test/db";

type Answer = { archived?: boolean; fieldsUpdated: string[]; linkedPeople?: { name: string }[]; warnings?: string[] };
const update = (orgId: string, sent: object) => invokeAgentTool("update_org", { orgId, ...sent }) as Promise<Answer>;
const newOrg = (name = "Acme") => createOrg({ name, source: "test" }).id;
const makePrivate = (orgId: string) => db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
const job = (orgId: string, name: string, scope?: "local_only", isCurrent = true) =>
  createContactEmployment({ contactId: createContact({ name }).id, orgId, scope, isCurrent, source: "agent:test" });
const link = async (orgId: string, name: string, more: object = {}, contactId = createContact({ name }).id) => {
  await invokeAgentTool("upsert_edge", { srcType: "contact", srcId: contactId, dstType: "org", dstId: orgId, edgeType: "works_at", ...more });
  return contactId;
};
const listed = async (orgId: string, more: object = {}) =>
  ((await invokeAgentTool("list_org_contacts", { orgId, employment: "all", ...more })) as { people: { name: string }[] }).people.map(({ name }) => name).sort();
const archiveOf = (orgId: string) => readOrgArchive(getOrgById(orgId)?.metadata);
const isArchived = (orgId: string) => archiveOf(orgId) !== null;
const entries = (orgId: string) =>
  db.select().from(orgActivities).where(eq(orgActivities.orgId, orgId)).all()
    .filter(({ title }) => /archived|restored/.test(title)).map(({ title, summary, actor, scope }) => [title, summary, actor, scope]);
const names = (answer: Answer) => answer.linkedPeople?.map(({ name }) => name);

describe("a company that is archived by hand (#747)", () => {
  beforeEach(() => resetCoreTables());

  it("leaves the lists and the duplicate search, keeps its row and says why, and comes back", async () => {
    const [orgId, other] = [newOrg("Harbor Point"), newOrg("Harbor Point Bakery")];
    expect(findDuplicateOrgs()).toHaveLength(1);
    const answer = await update(orgId, { industry: "Tea", archived: true, archiveReason: " Read from a headline " });
    expect(answer).toMatchObject({ archived: true, fieldsUpdated: ["industry", "archived"] });
    expect(answer).not.toHaveProperty("warnings");
    expect(archiveOf(orgId)).toEqual({ reason: "Read from a headline", at: expect.any(Number) });
    expect(getOrgById(orgId)?.industry).toBe("Tea");
    expect(listOrgs().data.map(({ id }) => id)).toEqual([other]);
    expect(findDuplicateOrgs()).toEqual([]);
    // Again: only another reason is news.
    await update(orgId, { archived: true, archiveReason: "Read from a headline" });
    await update(orgId, { archived: true });
    await update(orgId, { archived: true, archiveReason: "No such company" });
    expect(archiveOf(orgId)?.reason).toBe("No such company");
    for (let i = 0; i < 2; i++) expect(await update(orgId, { archived: false })).toMatchObject({ archived: false });
    expect(JSON.parse(getOrgById(orgId)!.metadata!)).not.toHaveProperty("archiveReason");
    expect(listOrgs().total).toBe(2);
    expect(entries(orgId)).toEqual([
      ["Company archived", "Read from a headline", "agent", "shared"], ["Company archived", "No such company", "agent", "shared"],
      ["Company restored", null, "agent", "shared"],
    ]);
  });

  it("isn't archived while people are linked: the answer names them, and the other fields are stored", async () => {
    const orgId = newOrg();
    job(orgId, "Zoe");
    job(orgId, "Ann", undefined, false);
    const answer = await update(orgId, { industry: "Tea", archived: true, archiveReason: "Wrong" });
    expect(answer).toMatchObject({
      archived: false, fieldsUpdated: ["industry"],
      warnings: ["archived not stored: 2 linked people. Remove each with unlink_contact_from_org and a reason first."],
    });
    expect(names(answer)).toEqual(["Ann", "Zoe"]);
    expect(getOrgById(orgId)?.industry).toBe("Tea");
    expect(isArchived(orgId)).toBe(false);
    expect(entries(orgId)).toEqual([]);
  });

  it("counts shared jobs only without includeLocalOnly, and leaves the others as they are", async () => {
    const orgId = newOrg();
    const { id } = job(orgId, "Pat", "local_only");
    const all = await update(orgId, { archived: true, includeLocalOnly: true });
    expect([all.archived, names(all)]).toEqual([false, ["Pat"]]);
    const answer = await update(orgId, { archived: true });
    expect(answer).toEqual({ org: expect.anything(), archived: true, fieldsUpdated: ["archived"] });
    updateContactEmployment(id, { title: "Baker" });
    job(orgId, "Kim", "local_only");
    expect(isArchived(orgId)).toBe(true);
    updateContactEmployment(id, { scope: "shared" });
    expect(isArchived(orgId)).toBe(false);
  });

  it("counts whom list_org_contacts lists for the caller, but no private link without a job", async () => {
    const orgId = newOrg();
    await link(orgId, "Lea");
    await link(orgId, "Mia", { scope: "local_only" });
    job(orgId, "Pat", "local_only");
    job(orgId, "Zoe", undefined, false);
    expect(await listed(orgId)).toEqual(["Lea", "Zoe"]);
    expect(names(await update(orgId, { archived: true }))).toEqual(["Lea", "Zoe"]);
    expect(await listed(orgId, { includeLocalOnly: true })).toEqual(["Lea", "Mia", "Pat", "Zoe"]);
    expect(names(await update(orgId, { archived: true, includeLocalOnly: true }))).toEqual(["Lea", "Pat", "Zoe"]);
    expect(names(await patch(orgId, { archived: true }))).toEqual(["Lea", "Pat", "Zoe"]);
  });

  it("is archived while only a private link without a job is there", async () => {
    for (const archive of [(id: string) => update(id, { archived: true, includeLocalOnly: true }), (id: string) => patch(id, { archived: true })]) {
      const orgId = newOrg();
      await link(orgId, "Mia", { scope: "local_only" });
      expect(names(await archive(orgId)) ?? []).toEqual([]);
      expect(isArchived(orgId)).toBe(true);
      await update(orgId, { archived: false });
    }
  });

  it("isn't restored by a link that is private, or that the call doesn't change", async () => {
    const orgId = newOrg();
    const ann = await link(orgId, "Ann", { properties: { title: "Baker" } });
    // As after an update of a database where it was archived with this link.
    db.update(orgs).set({ metadata: JSON.stringify({ archived: 1 }) }).where(eq(orgs.id, orgId)).run();
    await link(orgId, "Ann", { properties: { title: "Baker" } }, ann);
    await link(orgId, "Mia", { scope: "local_only" });
    await invokeAgentTool("upsert_edge", { srcType: "org", srcId: orgId, dstType: "org", dstId: newOrg("Other"), edgeType: "partner_of" });
    expect(isArchived(orgId)).toBe(true);
    await link(orgId, "Ann", { properties: { title: "Miller" } }, ann);
    expect(isArchived(orgId)).toBe(false);
  });

  it("can be archived after its people without a job were removed on the page", async () => {
    const orgId = newOrg();
    const [lea, mia] = [await link(orgId, "Lea", { properties: { title: "Baker" } }), await link(orgId, "Mia", { scope: "local_only" })];
    const remove = async (contactId: string) => (await DELETE(new NextRequest("http://localhost", { method: "DELETE" }), { params: Promise.resolve({ id: orgId, contactId }) })).status;
    expect([await remove(lea), await remove(lea), await remove(mia)]).toEqual([204, 404, 404]);
    expect(await listed(orgId, { includeLocalOnly: true })).toEqual(["Mia"]);
    const removed = db.select().from(orgActivities).where(eq(orgActivities.orgId, orgId)).all().filter(({ contactId }) => contactId === lea);
    expect(removed.map(({ title, actor, scope }) => [title, actor, scope])).toEqual([["Person unlinked from company", "user", "shared"]]);
    await patch(orgId, { archived: true });
    expect(isArchived(orgId)).toBe(true);
  });

  it("comes after a listed company of the same name, and is found when it is the only one", async () => {
    const [orgId, listed] = [newOrg(), newOrg("Other")];
    updateOrg(listed, { name: "ACME" }, { source: "manual", tag: "manual:update_org" });
    const found = () => [findOrgByName("Acme")?.id, prepareOrgLookup()("Acme")];
    expect(found()).toEqual([orgId, orgId]);
    await update(orgId, { archived: true });
    expect(found()).toEqual([listed, listed]);
    await invokeAgentTool("create_org", { name: "Acme" });
    expect(isArchived(orgId)).toBe(true);
    await update(listed, { archived: true });
    expect(found()).toEqual([orgId, orgId]);
    // A merged company still leads to the one that was kept.
    const kept = newOrg("Acme Bakery");
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [orgId] });
    expect(found()).toEqual([kept, kept]);
  });

  it.each([
    ["of the same name, stored after it", "Acme", 0], ["of the same name, stored before it", "Acme", 1], ["of another name", "Acme Bakery", 1],
  ])("comes back by the name of a company that was merged into it, %s", async (_, secondName, kept) => {
    const ids = [newOrg(), newOrg("Other")];
    updateOrg(ids[1]!, { name: secondName }, { source: "manual", tag: "manual:update_org" });
    const orgId = ids[kept]!;
    mergeOrgs({ primaryOrgId: orgId, secondaryOrgIds: [ids[1 - kept]!] });
    const sent = { name: "Acme", industry: "Tea" };
    for (const create of [
      () => invokeAgentTool("create_org", sent),
      () => POST(new NextRequest("http://localhost/api/orgs", { method: "POST", body: JSON.stringify({ ...sent, createdVia: "manual" }) })),
    ]) {
      await update(orgId, { archived: true });
      expect(listOrgs().data).toEqual([]);
      await create();
      expect(listOrgs().data.map(({ id }) => id)).toEqual([orgId]);
      expect(entries(orgId).at(-1)?.slice(0, 2)).toEqual(["Company restored", "Created again"]);
    }
    if (kept === 0) expect(getOrgById(orgId)?.industry).toBe("Tea");
  });

  it("doesn't tell who works at a private company, and that one stays archived", async () => {
    const orgId = newOrg();
    job(orgId, "Pat");
    makePrivate(orgId);
    expect(names(await update(orgId, { archived: true, includeLocalOnly: true }))).toEqual(["Pat"]);
    const answer = await update(orgId, { archived: true, archiveReason: "Wrong" });
    expect(answer.archived).toBe(true);
    expect(JSON.stringify(answer)).not.toMatch(/Pat|Acme|Wrong/);
    expect(entries(orgId)).toEqual([["Company archived", "Wrong", "agent", "local_only"]]);
    job(orgId, "Kim");
    await invokeAgentTool("create_org", { name: "Acme" });
    expect(isArchived(orgId)).toBe(true);
  });

  it.each([
    ["a job", (orgId: string) => job(orgId, "Ann"), "Somebody was linked", "agent"],
    ["a past job", (orgId: string) => job(orgId, "Ann", undefined, false), "Somebody was linked", "agent"],
    ["a link without a job", (orgId: string) => link(orgId, "Ann"), "Somebody was linked", "agent"],
    ["a job that moves there", (orgId: string) => updateContactEmployment(job(newOrg("Other"), "Ann").id, { orgId }), "Somebody was linked", "agent"],
    ["enrich_contact with its name", (orgId: string) => {
      expect(orgId).toBeTruthy();
      return invokeAgentTool("enrich_contact", { contactId: createContact({ name: "Ann" }).id, company: "ACME" });
    }, "Somebody was linked", "system"],
    ["create_org with its name", () => invokeAgentTool("create_org", { name: "ACME" }), "Created again", "agent"],
    ["a merge of a company that is shown", (orgId: string) =>
      mergeOrgs({ primaryOrgId: orgId, secondaryOrgIds: [newOrg("Acme Bakery")] }), "Acme Bakery was merged into it", "system"],
  ])("is restored by %s, and its activities say so", async (_what, act, why, actor) => {
    const orgId = newOrg();
    await update(orgId, { archived: true });
    await act(orgId);
    expect(isArchived(orgId)).toBe(false);
    expect(entries(orgId).at(-1)).toEqual(["Company restored", why, actor, "shared"]);
  });

  it("stays archived with other fields, and when only hidden companies are merged into it", async () => {
    const [orgId, hidden, secret] = [newOrg(), newOrg("Acme Bakery"), newOrg("Acme Tea")];
    makePrivate(secret);
    for (const id of [orgId, hidden]) await update(id, { archived: true });
    await update(orgId, { industry: "Tea" });
    mergeOrgs({ primaryOrgId: orgId, secondaryOrgIds: [hidden, secret] });
    expect(isArchived(orgId)).toBe(true);
    mergeOrgs({ primaryOrgId: orgId, secondaryOrgIds: [newOrg("Acme Coffee")], options: { dryRun: true } });
    expect(isArchived(orgId)).toBe(true);
  });

  it("isn't restored when it was merged into another one", async () => {
    const [kept, orgId] = [newOrg("Acme Bakery"), newOrg()];
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [orgId] });
    const before = getOrgById(orgId)!.metadata;
    expect(await update(orgId, { archived: false })).toMatchObject({
      archived: true, fieldsUpdated: [], warnings: [`archived not stored: the company was merged into ${kept}`],
    });
    expect(await update(orgId, { archived: true, archiveReason: "Wrong" })).toMatchObject({
      archived: true, fieldsUpdated: [], warnings: [`archiveReason not stored: the company was merged into ${kept}`],
    });
    expect(await update(orgId, { archived: true })).not.toHaveProperty("warnings");
    job(orgId, "Ann");
    await patch(orgId, { archived: false });
    expect(getOrgById(orgId)!.metadata).toBe(before);
    expect([isOrgHidden(before), readOrgArchive(before), mergedIntoOrgId(before)]).toEqual([true, null, kept]);
  });

  it("names a value of another type, and does the rest", async () => {
    const orgId = newOrg();
    for (const [sent, ignoredKeys] of [
      [{ archived: "true" }, ["archived"]], [{ archived: null, archiveReason: 5 }, ["archived", "archiveReason"]], [{ archived: true, includeLocalOnly: "x" }, ["includeLocalOnly"]],
    ] as const) expect(await update(orgId, { industry: "Tea", ...sent })).toMatchObject({ ignoredKeys });
    expect(await update(orgId, { archived: false })).not.toHaveProperty("ignoredKeys");
  });

  it("tells only the page's own call about private jobs", async () => {
    const orgId = newOrg();
    job(orgId, "Pat", "local_only");
    await link(orgId, "Mia", { scope: "local_only" });
    const call = async (sent: object) => (await (await PATCH(
      new NextRequest("http://localhost", { method: "PATCH", body: JSON.stringify({ archived: true, ...sent }) }), { params: Promise.resolve({ id: orgId }) },
    )).json()) as Answer;
    expect(names(await call({ updatedVia: "manual" }))).toEqual(["Pat"]);
    expect(await call({})).toMatchObject({ archived: true, linkedPeople: [] });
  });

  it("answers a call without archived as before, and says when only a reason came", async () => {
    const orgId = newOrg();
    expect(Object.keys(await update(orgId, { industry: "Tea" }))).toEqual(["org", "fieldsUpdated"]);
    expect((await update(orgId, { archiveReason: "Wrong" })).warnings).toEqual(["archiveReason not stored: it needs archived: true"]);
    expect(await update(orgId, { archived: "maybe", industry: "Milk" })).not.toHaveProperty("archived");
    await expect(update("missing", { archived: true })).rejects.toThrow("Company not found");
  });

  const patch = async (orgId: string, sent: object) =>
    (await PATCH(new NextRequest(`http://localhost/api/orgs/${orgId}`, { method: "PATCH", body: JSON.stringify({ ...sent, updatedVia: "manual" }) }), { params: Promise.resolve({ id: orgId }) })).json();

  it("the page's route names everybody who is linked, and archives and restores as the person", async () => {
    const orgId = newOrg();
    const { id } = job(orgId, "Pat", "local_only");
    expect(await patch(orgId, { archived: true })).toMatchObject({ id: orgId, archived: false, linkedPeople: [{ name: "Pat" }] });
    updateContactEmployment(id, { orgId: newOrg("Other") });
    expect(await patch(orgId, { archived: true, archiveReason: "Wrong" })).toMatchObject({ archived: true, linkedPeople: [] });
    expect(await patch(orgId, { archived: false })).toMatchObject({ archived: false });
    expect(await patch(orgId, { industry: "Tea" })).not.toHaveProperty("archived");
    expect(entries(orgId)).toEqual([["Company archived", "Wrong", "user", "shared"], ["Company restored", null, "user", "shared"]]);
  });
});
