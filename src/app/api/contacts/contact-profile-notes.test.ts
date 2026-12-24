/** Where a profile value came from is internal: it changes no answer, no score and no input (#754). */
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { GET as getContact, PATCH } from "@/app/api/contacts/[id]/route";
import { GET as getIdentities, POST as postIdentity } from "@/app/api/contacts/[id]/identities/route";
import { GET as listContacts } from "@/app/api/contacts/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContact, getContactById, recalcEnrichment } from "@/lib/db/queries/contacts";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { createIdentity, getIdentityById } from "@/lib/db/queries/identities";
import { assemblePersonaEvidence } from "@/lib/db/queries/persona-evidence";
import { contactIdentities } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

const KEY = "signalsProfile";

function contactWithAccount() {
  const contact = createContact({ name: "Test Person" });
  const identity = createIdentity({
    contactId: contact.id, platform: "x", platformUserId: "42", isPrimary: 1, bio: "Bio",
    platformData: JSON.stringify({ location: "Hue" }),
  });
  expect(JSON.parse(identity.platformData!)).toEqual({ location: "Hue", [KEY]: { bio: null, location: "Hue" } });
  return { contactId: contact.id, identityId: identity.id };
}

const request = (path: string, method = "GET", body?: unknown) =>
  new NextRequest(`http://localhost${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });

describe("the note about where a profile value came from", () => {
  beforeEach(() => resetCoreTables());

  it("comes out in no answer", async () => {
    const { contactId, identityId } = contactWithAccount();
    const params = { params: Promise.resolve({ id: contactId }) };
    const path = `/api/contacts/${contactId}`;
    const answers: Record<string, unknown> = {
      contact: await (await getContact(request(path), params)).json(),
      edit: await (await PATCH(request(path, "PATCH", { bio: "New bio" }), params)).json(),
      list: await (await listContacts(request("/api/contacts"))).json(),
      identities: await (await getIdentities(request(`${path}/identities`), params)).json(),
      newIdentity: await (await postIdentity(request(`${path}/identities`, "POST", {
        platform: "linkedin", platformUserId: "li", platformData: JSON.stringify({ headline: "Lead" }),
      }), params)).json(),
      explore: getContactExploreCard(contactId),
      persona: assemblePersonaEvidence(contactId),
      dto: getContactById(contactId),
      get_contact: await invokeAgentTool("get_contact", { contactId }),
      query_contacts: await invokeAgentTool("query_contacts", { contactId }),
      upsert: await invokeAgentTool("upsert_contact_identity", { id: identityId, contactId, bio: "Tool bio" }),
      remove: await invokeAgentTool("remove_contact_identity", { contactId, identityId }),
    };
    for (const [name, answer] of Object.entries(answers)) {
      expect(answer, name).toBeTruthy();
      expect(JSON.stringify(answer), name).not.toContain(KEY);
    }
    expect(answers.identities).toMatchObject([{ platformData: JSON.stringify({ location: "Hue" }) }]);
  });

  it("is ignored, not refused, when a caller sends it", async () => {
    const { contactId, identityId } = contactWithAccount();
    const sent = { [KEY]: { bio: "Bio", location: null }, extra: 1 };
    await invokeAgentTool("upsert_contact_identity", { id: identityId, contactId, platformData: sent });
    expect(JSON.parse(getIdentityById(identityId)!.platformData!))
      .toEqual({ extra: 1, [KEY]: { bio: null, location: "Hue" } });

    const response = await postIdentity(request(`/api/contacts/${contactId}/identities`, "POST", {
      platform: "linkedin", platformUserId: "li", platformData: JSON.stringify(sent),
    }), { params: Promise.resolve({ id: contactId }) });
    expect(response.status).toBe(201);
    expect(getIdentityById((await response.json()).id)!.platformData).toBe(JSON.stringify({ extra: 1 }));
  });

  it("is ignored too when a caller spells it with an escape", async () => {
    const contact = createContact({ name: "Test Person" });
    const path = `/api/contacts/${contact.id}/identities`;
    const params = { params: Promise.resolve({ id: contact.id }) };
    const response = await postIdentity(request(path, "POST", {
      platform: "x", platformUserId: "42", platformData: '{"signals\\u0050rofile":{"bio":null},"extra":1}',
    }), params);
    expect(response.status).toBe(201);
    const [identity] = await (await getIdentities(request(path), params)).json();
    expect(identity.platformData).toBe('{"extra":1}');
    expect(getIdentityById(identity.id)!.platformData).toBe('{"extra":1}');
  });

  it.each(["null", "[1]", "42", '"text"', "not json"])("is stored beside data that is no JSON object, and stays inside: %s", async (data) => {
    const { contactId, identityId } = contactWithAccount();
    const setData = () => db.update(contactIdentities).set({ platformData: data, bio: null })
      .where(eq(contactIdentities.id, identityId)).run();
    const params = { params: Promise.resolve({ id: contactId }) };
    const path = `/api/contacts/${contactId}`;
    const edits = {
      edit: async () => (await PATCH(request(path, "PATCH", { bio: "Typed" }), params)).json(),
      upsert_contact_identity: () => invokeAgentTool("upsert_contact_identity", { id: identityId, contactId, bio: "Typed" }),
      enrich_contact: () => invokeAgentTool("enrich_contact", { contactId, bio: "Typed" }),
    };
    for (const [name, edit] of Object.entries(edits)) {
      setData();
      const answers = [
        await edit(),
        await (await getContact(request(path), params)).json(),
        await (await listContacts(request("/api/contacts"))).json(),
        await invokeAgentTool("get_contact", { contactId }),
        await invokeAgentTool("query_contacts", { contactId }),
        getContactExploreCard(contactId),
        assemblePersonaEvidence(contactId),
      ];
      expect(JSON.stringify(answers), name).not.toContain(KEY);
      const { bio, platformData } = getIdentityById(identityId)!;
      expect({ bio, data: JSON.parse(platformData!) }, name)
        .toEqual({ bio: "Typed", data: { [`${KEY}Data`]: data, [KEY]: { bio: null } } });
      const [identity] = await (await getIdentities(request(`${path}/identities`), params)).json();
      expect(identity.platformData, name).toBe(data);
    }
    const removed = await invokeAgentTool("remove_contact_identity", { contactId, identityId });
    expect(JSON.stringify(removed)).not.toContain(KEY);
  });

  it.each([
    '{"id":12345678901234567890}',
    '{"user":{"id":12345678901234567890,"ids":[12345678901234567891]},"id":12345678901234567890}',
  ])("leaves every digit of a long number in the account's data: %s", async (data) => {
    const contact = createContact({ name: "Test Person" });
    const path = `/api/contacts/${contact.id}`;
    const params = { params: Promise.resolve({ id: contact.id }) };
    const publicData = async () => {
      const identities = await (await getIdentities(request(`${path}/identities`), params)).json();
      expect(identities).toHaveLength(1);
      return identities[0].platformData;
    };
    // With an internal key that a caller sends: it is taken out, and the digits stay.
    const response = await postIdentity(request(`${path}/identities`, "POST", {
      platform: "x", platformUserId: "42", isPrimary: true, platformData: `{"${KEY}":{"bio":"x"},${data.slice(1)}`,
    }), params);
    expect(response.status).toBe(201);
    const { id, platformData } = await response.json();
    expect(platformData).toBe(data);

    // The first edit adds the note, the others change it.
    for (const edit of [{ bio: "Typed" }, { bio: "" }, { location: "Hue", website: "https://example.com" }]) {
      const answers = [
        await (await PATCH(request(path, "PATCH", edit), params)).json(),
        await (await getContact(request(path), params)).json(),
        await (await listContacts(request("/api/contacts"))).json(),
        await invokeAgentTool("get_contact", { contactId: contact.id }),
        await invokeAgentTool("query_contacts", { contactId: contact.id }),
      ];
      expect(JSON.stringify(answers)).not.toContain(KEY);
      expect(await publicData()).toBe(data);
      const stored = getIdentityById(id)!.platformData!;
      expect(stored).toContain(KEY);
      expect(stored.startsWith(data.slice(0, -1))).toBe(true);
    }
    await invokeAgentTool("upsert_contact_identity", { id, contactId: contact.id, bio: "Tool" });
    expect(await publicData()).toBe(data);
  });

  it("does not count as account data in the enrichment score", () => {
    // More than three keys earn points. The note must not be the fourth.
    const score = (data: Record<string, number> | number[]) => {
      resetCoreTables();
      const contact = createContact({ name: "Test Person" });
      createIdentity({
        contactId: contact.id, platform: "x", platformUserId: "42", bio: "Bio", platformData: JSON.stringify(data),
      });
      recalcEnrichment(contact.id);
      return getContactById(contact.id)!.enrichmentScore;
    };
    expect(score({ a: 1, b: 2, c: 3 })).toBe(score({ a: 1 }));
    expect(score({ a: 1, b: 2, c: 3, d: 4 })).toBe(score({ a: 1 }) + 10);
    expect(score([1])).toBe(score({ a: 1 }));
    expect(score([1, 2, 3, 4])).toBe(score({ a: 1 }) + 10);
  });
});
