import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact, updateContact } from "@/lib/db/queries/contacts";
import { listContactEmployments } from "@/lib/db/queries/contact-employments";
import * as graphQueries from "@/lib/db/queries/graph";
import { db } from "@/lib/db/client";
import { contacts, graphEdges, orgs } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

describe("contact company employment sync", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("moves the current works_at edge to the new company and keeps the old one as past", () => {
    const contact = createContact({
      name: "Mover",
      company: "Acme Corp",
      title: "CEO",
      platform: "x",
      platformUserId: "m1",
    });

    updateContact(contact.id, { company: "Beta LLC", title: "CTO" }, "agent:update_contact");

    const orgRows = db.select().from(orgs).all();
    expect(orgRows.map((o) => o.name).sort()).toEqual(["Acme Corp", "Beta LLC"]);

    const worksAt = db
      .select()
      .from(graphEdges)
      .where(eq(graphEdges.edgeType, "works_at"))
      .all();
    const current = worksAt.filter((edge) => JSON.parse(edge.properties ?? "{}").is_current === true);
    expect(current).toHaveLength(1);
    expect(current[0]?.dstId).toBe(orgRows.find((o) => o.name === "Beta LLC")?.id);
    expect(JSON.parse(current[0]?.properties ?? "{}")).toMatchObject({
      title: "CTO",
      is_current: true,
    });
    // History is kept (never deleted by a company write): Acme stays as a past employment.
    const acme = worksAt.find((edge) => edge.dstId === orgRows.find((o) => o.name === "Acme Corp")?.id);
    expect(JSON.parse(acme?.properties ?? "{}")).toMatchObject({ title: "CEO", is_current: false });
    const employments = listContactEmployments(contact.id);
    expect(employments).toHaveLength(2);
    expect(employments.filter((row) => row.isCurrent)).toHaveLength(1);
  });

  it("leaves no current works_at edge when company is cleared, keeping history", () => {
    const contact = createContact({
      name: "Leaver",
      company: "Acme Corp",
      platform: "x",
      platformUserId: "l1",
    });

    updateContact(contact.id, { company: "", orgId: "" }, "agent:update_contact");

    const worksAt = db.select().from(graphEdges).where(eq(graphEdges.edgeType, "works_at")).all();
    expect(worksAt).toHaveLength(1);
    expect(worksAt.filter((edge) => JSON.parse(edge.properties ?? "{}").is_current === true)).toHaveLength(0);
    const employments = listContactEmployments(contact.id);
    expect(employments).toHaveLength(1);
    expect(employments[0]?.isCurrent).toBe(false);
  });

  it("update_contact keeps a single current employer via agent tool", async () => {
    const created = await invokeAgentTool("create_contact", {
      name: "Updater",
      company: "Acme Corp",
      title: "CEO",
    });
    const contactId = (created as { id: string }).id;

    await invokeAgentTool("update_contact", {
      contactId,
      company: "Beta LLC",
      title: "Founder",
    });

    const worksAt = db
      .select()
      .from(graphEdges)
      .where(eq(graphEdges.edgeType, "works_at"))
      .all();
    const current = worksAt.filter((edge) => JSON.parse(edge.properties ?? "{}").is_current === true);
    expect(current).toHaveLength(1);
    const beta = db.select().from(orgs).where(eq(orgs.name, "Beta LLC")).get();
    expect(current[0]?.dstId).toBe(beta?.id);
    const employments = listContactEmployments(contactId);
    expect(employments.filter((row) => row.isCurrent)).toHaveLength(1);
    expect(employments).toHaveLength(2);
  });

  it("update_contact refreshes works_at title when only title changes", async () => {
    const created = await invokeAgentTool("create_contact", {
      name: "Titled",
      company: "Acme Corp",
      title: "CEO",
    });
    const contactId = (created as { id: string }).id;

    await invokeAgentTool("update_contact", {
      contactId,
      title: "CTO",
    });

    const worksAt = db
      .select()
      .from(graphEdges)
      .where(eq(graphEdges.edgeType, "works_at"))
      .all();
    expect(JSON.parse(worksAt[0]?.properties ?? "{}")).toMatchObject({
      title: "CTO",
      is_current: true,
    });
  });

  it("rolls back create_contact when works_at projection fails", async () => {
    vi.spyOn(graphQueries, "upsertGraphEdge").mockImplementation(() => {
      throw new Error("graph write failed");
    });

    await expect(
      invokeAgentTool("create_contact", { name: "Rollback", company: "Acme Corp" }),
    ).rejects.toThrow(/graph write failed/);

    expect(db.select().from(contacts).all()).toHaveLength(0);
  });
});
