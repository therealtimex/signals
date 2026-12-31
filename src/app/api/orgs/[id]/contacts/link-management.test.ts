import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";
import { DELETE, PATCH } from "./[contactId]/route";
import { createContact } from "@/lib/db/queries/contacts";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createOrg } from "@/lib/db/queries/orgs";
import { db } from "@/lib/db/client";
import { contactEmployments, graphEdges } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

describe("company people link management", () => {
  beforeEach(() => resetCoreTables());

  it("creates and removes the employment and works_at projection together", async () => {
    const org = createOrg({ name: "Link Co" });
    const contact = createContact({ name: "Person" });
    const createResponse = await POST(
      new NextRequest(`http://localhost/api/orgs/${org.id}/contacts`, {
        method: "POST",
        body: JSON.stringify({ contactId: contact.id, title: "VP" }),
      }),
      { params: Promise.resolve({ id: org.id }) },
    );
    expect(createResponse.status).toBe(201);
    expect(db.select().from(contactEmployments).all()).toHaveLength(1);
    expect(db.select().from(graphEdges).all().filter((edge) => edge.edgeType === "works_at")).toHaveLength(1);

    const deleteResponse = await DELETE(
      new NextRequest(`http://localhost/api/orgs/${org.id}/contacts/${contact.id}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: org.id, contactId: contact.id }) },
    );
    expect(deleteResponse.status).toBe(204);
    expect(db.select().from(contactEmployments).all()).toHaveLength(0);
    expect(db.select().from(graphEdges).all().filter((edge) => edge.edgeType === "works_at")).toHaveLength(0);
  });

  it("answers an edit with the edited person, also on a company with more than one page of people (#628)", async () => {
    const org = createOrg({ name: "Link Co" });
    const link = (name: string) => createContactEmployment({ contactId: createContact({ name }).id, orgId: org.id, isCurrent: true, source: "test" });
    const people = Array.from({ length: 30 }, (_, index) => link(`Person ${String(index).padStart(2, "0")}`));
    for (const { contactId } of [people[0]!, people[24]!, people[25]!, people[29]!]) {
      for (const change of [{ title: "VP" }, { isCurrent: false }]) {
        const response = await PATCH(
          new NextRequest(`http://localhost/api/orgs/${org.id}/contacts/${contactId}`, { method: "PATCH", body: JSON.stringify(change) }),
          { params: Promise.resolve({ id: org.id, contactId }) },
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ contact: { id: contactId }, employment: { title: "VP", ...change } });
      }
    }
  });

  it.each(["shared", "local_only"] as const)("answers an edit of a %s job with that job of the person", async (scope) => {
    const org = createOrg({ name: "Link Co" });
    const { id: contactId } = createContact({ name: "Person" });
    const job = (title: string, isCurrent: boolean, jobScope: "shared" | "local_only") =>
      createContactEmployment({ contactId, orgId: org.id, title, isCurrent, source: "test", scope: jobScope });
    job("Intern", false, scope === "shared" ? "local_only" : "shared");
    const edited = job("Engineer", true, scope);
    const response = await PATCH(
      new NextRequest(`http://localhost/api/orgs/${org.id}/contacts/${contactId}`, { method: "PATCH", body: JSON.stringify({ title: "VP" }) }),
      { params: Promise.resolve({ id: org.id, contactId }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ contact: { id: contactId }, employment: { id: edited.id, title: "VP" } });
  });
});
