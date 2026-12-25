import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import {
  createContactEmployment,
  deleteContactEmployment,
  listContactEmployments,
  resolveCurrentEmployment,
  updateContactEmployment,
} from "@/lib/db/queries/contact-employments";
import { createOrg } from "@/lib/db/queries/orgs";
import { db } from "@/lib/db/client";
import { contactEmployments, contacts, graphEdges } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

describe("contact-employments", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("creates an employment linked to an org", () => {
    const contact = createContact({ name: "Ada" });
    const org = createOrg({ name: "Acme Corp", source: "test" });

    const employment = createContactEmployment({
      contactId: contact.id,
      orgId: org.id,
      title: "Engineer",
      source: "manual",
    });

    expect(employment.orgId).toBe(org.id);
    expect(employment.title).toBe("Engineer");
    expect(listContactEmployments(contact.id)).toHaveLength(1);
  });

  it("projects resolved career fields and works_at edges after mutation", () => {
    const contact = createContact({ name: "Ada" });
    const org = createOrg({ name: "Acme Corp", source: "test" });

    createContactEmployment({
      contactId: contact.id,
      orgId: org.id,
      title: "CEO",
      source: "manual",
    });

    const dto = getContactById(contact.id);
    expect(dto?.company).toBe("Acme Corp");
    expect(dto?.currentEmployment).toMatchObject({
      orgId: org.id,
      orgName: "Acme Corp",
      title: "CEO",
    });

    const worksAt = db.select().from(graphEdges).where(eq(graphEdges.edgeType, "works_at")).all();
    expect(worksAt).toHaveLength(1);
    expect(JSON.parse(worksAt[0]?.properties ?? "{}")).toMatchObject({
      title: "CEO",
      is_current: true,
    });
  });

  it("resolves current employment by latest started_at then created_at", () => {
    const contact = createContact({ name: "Ada" });
    const olderOrg = createOrg({ name: "Old Co", source: "test" });
    const newerOrg = createOrg({ name: "New Co", source: "test" });

    createContactEmployment({
      contactId: contact.id,
      orgId: olderOrg.id,
      title: "Past",
      startedAt: 100,
      isCurrent: true,
      source: "manual",
    });
    createContactEmployment({
      contactId: contact.id,
      orgId: newerOrg.id,
      title: "Present",
      startedAt: 200,
      isCurrent: true,
      source: "manual",
    });

    expect(resolveCurrentEmployment(contact.id)).toMatchObject({
      orgId: newerOrg.id,
      title: "Present",
    });
  });

  describe.each([{ startedAt: null }, { startedAt: 100 }])("two current jobs of the same second, both with $startedAt", ({ startedAt }) => {
    it.each([
      { stored: ["Acme", "Globex"], titles: [null, null] },
      { stored: ["Globex", "Acme"], titles: [null, null] },
      { stored: ["Acme", "Globex"], titles: [null, "PM"] },
      { stored: ["Globex", "Acme"], titles: [null, "PM"] },
    ])("a title goes to the job that get_contact shows, the one stored first: %o", ({ stored, titles }) => {
      const contact = createContact({ name: "Ada" });
      for (const [at, name] of stored.entries()) {
        const orgId = createOrg({ name, source: "test" }).id;
        createContactEmployment({ contactId: contact.id, orgId, title: titles[at], startedAt, source: "manual" });
      }
      db.update(contactEmployments).set({ createdAt: 1000 }).run();
      expect(getContactById(contact.id)?.company).toBe(stored[0]);
      expect(resolveCurrentEmployment(contact.id)?.orgName).toBe(stored[0]);

      updateContact(contact.id, { title: "CTO" });

      expect(getContactById(contact.id)).toMatchObject({ company: stored[0], title: "CTO" });
      const titleAt = new Map(getContactById(contact.id)?.employments.map((job) => [job.orgName, job.title]));
      expect(titleAt).toEqual(new Map([[stored[0], "CTO"], [stored[1], titles[1]]]));
    });
  });

  it.each([
    { startedAt: null, titles: ["Founder", "CEO"] }, { startedAt: null, titles: ["CEO", "Founder"] },
    { startedAt: 100, titles: ["Founder", "CEO"] }, { startedAt: 100, titles: ["CEO", "Founder"] },
  ])("a title sent with the company goes to the shown one of two tied jobs there: %o", ({ startedAt, titles }) => {
    const contact = createContact({ name: "Ada" });
    const [acme, globex] = ["Acme", "Globex"].map((name) => createOrg({ name, source: "test" }).id);
    for (const [orgId, title] of [[acme, titles[0]], [acme, titles[1]], [globex, "Advisor"]]) {
      createContactEmployment({ contactId: contact.id, orgId, title, startedAt, source: "manual" });
    }
    db.update(contactEmployments).set({ createdAt: 1000 }).run();
    expect(getContactById(contact.id)).toMatchObject({ company: "Acme", title: titles[0] });

    updateContact(contact.id, { company: "Acme", title: "CTO" });

    expect(getContactById(contact.id)).toMatchObject({ company: "Acme", title: "CTO" });
    expect(getContactById(contact.id)?.employments.map(({ orgName, title, isCurrent }) => [orgName, title, isCurrent])).toEqual([
      ["Globex", "Advisor", false], ["Acme", "CTO", true], ["Acme", titles[1], true]]);
  });

  it("removes works_at edge when the last employment for an org is deleted", () => {
    const contact = createContact({ name: "Leaver" });
    const org = createOrg({ name: "Acme Corp", source: "test" });
    const employment = createContactEmployment({
      contactId: contact.id,
      orgId: org.id,
      title: "CEO",
      source: "manual",
    });

    deleteContactEmployment(employment.id);

    expect(db.select().from(graphEdges).where(eq(graphEdges.edgeType, "works_at")).all()).toHaveLength(0);
    expect(db.select().from(contactEmployments).all()).toHaveLength(0);
  });

  it("updates employment title in place", () => {
    const contact = createContact({ name: "Promoted" });
    const org = createOrg({ name: "Acme Corp", source: "test" });
    const employment = createContactEmployment({
      contactId: contact.id,
      orgId: org.id,
      title: "Engineer",
      source: "manual",
    });

    updateContactEmployment(employment.id, { title: "Staff Engineer" });

    expect(getContactById(contact.id)?.title).toBe("Staff Engineer");
  });
});
