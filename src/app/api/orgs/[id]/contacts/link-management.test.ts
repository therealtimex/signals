import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST } from "./route";
import { DELETE, PATCH } from "./[contactId]/route";
import { createContact } from "@/lib/db/queries/contacts";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { logInteraction } from "@/lib/db/queries/interactions";
import { createOrg } from "@/lib/db/queries/orgs";
import { db } from "@/lib/db/client";
import { contactEmployments, graphEdges, orgs } from "@/lib/db/schema";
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

  describe("the list of a company's people", () => {
    const list = async (orgId: string, query = "") =>
      (await GET(new NextRequest(`http://localhost/api/orgs/${orgId}/contacts${query}`), { params: Promise.resolve({ id: orgId }) })).json();

    it("has shared addresses, and private ones for a caller who asks for them", async () => {
      const orgId = createOrg({ name: "Link Co" }).id;
      const contactId = createContact({ name: "Person" }).id;
      createContactEmployment({ contactId, orgId, source: "test" });
      createContactChannel({ contactId, channelType: "email", value: "own@example.com", scope: "local_only", isVerified: true, source: "test" });
      expect(await list(orgId)).toMatchObject({ total: 1, data: [{ emailStatus: { status: "none", address: null } }] });
      expect(await list(orgId, "?includeLocalOnly=true")).toMatchObject({ total: 1, data: [{ emailStatus: { status: "verified", address: "own@example.com" } }] });
      createContactChannel({ contactId, channelType: "email", value: "shared@example.com", source: "test" });
      expect(await list(orgId)).toMatchObject({ data: [{ emailStatus: { status: "unverified", address: "shared@example.com" } }] });
    });

    it("of a private company has people only for a caller who asks for private entries", async () => {
      const orgId = createOrg({ name: "Link Co" }).id;
      createContactEmployment({ contactId: createContact({ name: "Person" }).id, orgId, source: "test" });
      db.update(orgs).set({ scope: "local_only" }).run();
      expect(await list(orgId)).toEqual({ data: [], total: 0, redacted: true });
      expect(await list(orgId, "?includeLocalOnly=true")).toMatchObject({ total: 1, data: [{ name: "Person" }] });
    });
  });

  it("answers a new link, and the same call again, with shared addresses, and with private ones for a caller who asks for them", async () => {
    const orgId = createOrg({ name: "Link Co" }).id;
    const link = async (contactId: string, query = "") => {
      const response = await POST(
        new NextRequest(`http://localhost/api/orgs/${orgId}/contacts${query}`, { method: "POST", body: JSON.stringify({ contactId, title: "CTO" }) }),
        { params: Promise.resolve({ id: orgId }) },
      );
      return { status: response.status, emailStatus: (await response.json()).emailStatus };
    };
    for (const [query, emailStatus] of [["", { status: "none", address: null }], ["?includeLocalOnly=true", { status: "verified", address: "own@example.com" }]] as const) {
      const contactId = createContact({ name: "Person" }).id;
      createContactChannel({ contactId, channelType: "email", value: "own@example.com", scope: "local_only", isVerified: true, source: "test" });
      expect(await link(contactId, query)).toMatchObject({ status: 201, emailStatus });
      expect(await link(contactId, query)).toMatchObject({ status: 200, emailStatus });
    }
  });

  describe("the person in the answer to an edit", () => {
    const SHARED_AT = 1_780_000_000;
    const PRIVATE_AT = 1_790_000_000;

    function seedPerson(jobScope: "shared" | "local_only", entries: ("shared" | "local_only")[]) {
      const org = createOrg({ name: "Link Co" });
      const { id: contactId } = createContact({ name: "Person" });
      const job = createContactEmployment({
        contactId, orgId: org.id, title: "Engineer", startedAt: 1_700_000_000, isCurrent: true, source: "test", scope: jobScope,
      });
      for (const scope of entries) {
        createContactChannel({ contactId, channelType: "email", value: `${scope}@example.com`, scope, isVerified: scope === "local_only", source: "test" });
        logInteraction({
          contactId, interactionType: "dm", direction: "inbound", platform: "linkedin", scope,
          occurredAt: scope === "shared" ? SHARED_AT : PRIVATE_AT,
        });
      }
      return { orgId: org.id, contactId, jobId: job.id };
    }

    async function edit({ orgId, contactId }: { orgId: string; contactId: string }, change: object, query = "") {
      const response = await PATCH(
        new NextRequest(`http://localhost/api/orgs/${orgId}/contacts/${contactId}${query}`, { method: "PATCH", body: JSON.stringify(change) }),
        { params: Promise.resolve({ id: orgId, contactId }) },
      );
      expect(response.status).toBe(200);
      return response.json();
    }

    it.each(["shared", "local_only"] as const)("comes from shared entries for a %s job", async (jobScope) => {
      const both = await edit(seedPerson(jobScope, ["local_only", "shared"]), { title: "VP" });
      expect(both).toMatchObject({ emailStatus: { status: "unverified", address: "shared@example.com" }, lastInteractionAt: SHARED_AT });

      const onlyShared = await edit(seedPerson(jobScope, ["shared"]), { title: "VP" });
      expect(both.strength.components).toEqual(onlyShared.strength.components);
      expect(both.strength.components).not.toEqual([]);

      const none = await edit(seedPerson(jobScope, ["local_only"]), { title: "VP" });
      expect(none).toMatchObject({ emailStatus: { status: "none", address: null }, lastInteractionAt: null });
    });

    it.each(["shared", "local_only"] as const)("has every entry for a %s job when the caller asks for private entries", async (jobScope) => {
      const person = seedPerson(jobScope, ["shared", "local_only"]);
      expect(await edit(person, { title: "VP" }, "?includeLocalOnly=true")).toMatchObject({
        worksAtTitle: "VP",
        employment: { id: person.jobId, title: "VP", isCurrent: true, startedAt: 1_700_000_000, source: "test" },
        emailStatus: { status: "verified", address: "local_only@example.com" },
        lastInteractionAt: PRIVATE_AT,
      });
    });

    it("names of a private job what the call sent, and stores the edit", async () => {
      const person = seedPerson("local_only", ["shared"]);
      const answer = await edit(person, { isCurrent: false });
      expect(answer.employment).toEqual({ id: person.jobId, isCurrent: false, scope: "local_only", redacted: true });
      expect(answer.contact.id).toBe(person.contactId);
      expect(answer).not.toHaveProperty("worksAtTitle");
      expect((await edit(person, { title: null })).worksAtTitle).toBeNull();
      expect((await edit(person, { title: "VP" })).worksAtTitle).toBe("VP");
      expect(db.select().from(contactEmployments).all()).toMatchObject([{ id: person.jobId, title: "VP", isCurrent: false, scope: "local_only" }]);
    });

    it("names of a job at a private company what the call sent", async () => {
      const person = seedPerson("shared", ["shared"]);
      db.update(orgs).set({ scope: "local_only" }).run();
      const answer = await edit(person, { isCurrent: false });
      expect(answer.employment).toEqual({ id: person.jobId, isCurrent: false, scope: "shared", redacted: true });
      expect(answer).not.toHaveProperty("worksAtTitle");
      expect((await edit(person, { title: "VP" }, "?includeLocalOnly=true")).employment).toMatchObject({ title: "VP", startedAt: 1_700_000_000 });
    });

    it("has the whole shared job", async () => {
      const person = seedPerson("shared", ["shared"]);
      expect((await edit(person, { isCurrent: false })).employment).toEqual({
        id: person.jobId, title: "Engineer", isCurrent: false, startedAt: 1_700_000_000, endedAt: null, source: "test",
      });
    });
  });
});
