import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { PATCH, PUT } from "@/app/api/contacts/[id]/route";
import { POST } from "@/app/api/contacts/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { getContactById } from "@/lib/db/queries/contacts";
import { contactIdentities } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

/**
 * Values given at creation (#561) and edits stored on an account (#754), used one after the other
 * on the same contact, through the tools and routes a person or an agent calls.
 */
const FIELDS = [
  ["headline", "headline", "Created headline"],
  ["location", "location", "Created City"],
  ["website", "websiteUrl", "https://created.example"],
  ["bio", "bio", "Created bio"],
] as const;
const CREATED = Object.fromEntries(FIELDS.map(([field, , value]) => [field, value]));
const NAMES = FIELDS.map(([field]) => field);
const AVATAR = "https://example.test/created.png";
const all = (value: string | null) => Object.fromEntries(NAMES.map((field) => [field, value]));

type Body = Record<string, unknown>;
type Answer = Body & { warnings?: string[]; notStored?: Array<{ field: string; reason: string }> };

const create = async (input: Body) =>
  (await invokeAgentTool("create_contact", { name: "Test Person", email: "t@example.test", ...input }) as { id: string }).id;
const addAccount = (contactId: string, input: Body = {}) =>
  invokeAgentTool("upsert_contact_identity", { contactId, platform: "x", platformUserId: "test_person", isPrimary: true, ...input });

const viaRoute = (handler: typeof PATCH) => async (id: string, body: Body): Promise<Answer> => {
  const res = await handler(
    new NextRequest(`http://localhost/api/contacts/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
  expect(res.status).toBe(200);
  return res.json();
};
const EDITS = [
  ["update_contact", async (id: string, body: Body) =>
    await invokeAgentTool("update_contact", { contactId: id, ...body }) as Answer],
  ["PATCH", viaRoute(PATCH)],
  ["PUT", viaRoute(PUT)],
] as const;

/** The fields an answer names as not stored, whichever way the caller reports them. */
const reported = (answer: Answer) =>
  answer.notStored?.map(({ field }) => field) ??
  answer.warnings?.flatMap((text) => text.split(" not stored")[0].split(", ")) ??
  [];
const shown = (id: string) => getContactById(id)!;
const kept = (id: string) => JSON.parse(shown(id).metadata ?? "{}").contactProfile;

describe("a contact created with profile values, later given an account (#561 with #754)", () => {
  beforeEach(() => resetCoreTables());

  for (const [route, edit] of EDITS) {
    it(`${route}: created, given an account, edited, then cleared`, async () => {
      const id = await create({ ...CREATED, avatarUrl: AVATAR });
      expect(shown(id)).toMatchObject({ ...CREATED, avatarUrl: AVATAR });

      // No account yet: nothing is stored, every field is named, the created values stay.
      expect(reported(await edit(id, all("Too early"))).sort()).toEqual([...NAMES].sort());
      expect(shown(id)).toMatchObject(CREATED);

      // An account that brings no values hides none.
      await addAccount(id);
      expect(shown(id)).toMatchObject(CREATED);

      // Sending the shown values back, as a form does, changes nothing.
      expect(reported(await edit(id, CREATED))).toEqual([]);
      expect(kept(id)).toEqual({ ...CREATED, avatarUrl: AVATAR });
      expect(shown(id).identities[0]).toMatchObject({ headline: null, location: null, websiteUrl: null, bio: null });

      // The edit is on the account, and the created value is gone.
      expect(reported(await edit(id, all("Typed")))).toEqual([]);
      expect(shown(id)).toMatchObject(all("Typed"));
      expect(shown(id).identities[0]).toMatchObject({ headline: "Typed", location: "Typed", websiteUrl: "Typed", bio: "Typed" });
      expect(kept(id)).toEqual({ avatarUrl: AVATAR });

      // Cleared stays cleared, on the contact and on its card; the created avatar is not a text field.
      expect(reported(await edit(id, all("")))).toEqual([]);
      expect(shown(id)).toMatchObject({ ...all(null), avatarUrl: AVATAR });
      expect(getContactExploreCard(id)!.contact).toMatchObject({ headline: null, title: null, location: null, avatarUrl: AVATAR });
    });

    for (const [field, column, value] of FIELDS) {
      it(`${route}: ${field} of an account wins over the created one, and clearing it shows neither`, async () => {
        const id = await create({ [field]: value });
        await addAccount(id, { [column]: "On account" });
        expect(shown(id)[field]).toBe("On account");

        expect(reported(await edit(id, { [field]: null }))).toEqual([]);
        expect(shown(id)[field]).toBeNull();
        expect(kept(id)).toBeUndefined();
      });

      it(`${route}: ${field} given together with an account is edited and cleared like any other`, async () => {
        const id = await create({ [field]: value, platform: "x", platformUserId: "test_person" });
        expect(shown(id)[field]).toBe(value);
        expect(shown(id).identities).toHaveLength(1);
        expect(reported(await edit(id, { [field]: "Typed" }))).toEqual([]);
        expect(shown(id).identities[0][column]).toBe("Typed");
        await edit(id, { [field]: "" });
        expect(shown(id)[field]).toBeNull();
      });

      it(`${route}: after a clear, ${field} of another account is shown, not the created one`, async () => {
        const id = await create({ [field]: value });
        await addAccount(id, { [column]: "First" });
        await addAccount(id, { platform: "facebook", platformUserId: "test.person", isPrimary: false, [column]: "Second" });
        expect(shown(id)[field]).toBe("First");

        await edit(id, { [field]: "" });
        expect(shown(id)[field]).toBe("Second");
        await edit(id, { [field]: "" });
        expect(shown(id)[field]).toBeNull();
      });

      it(`${route}: a ${field} of only spaces clears the created one once there is an account`, async () => {
        const id = await create({ [field]: value });
        expect(reported(await edit(id, { [field]: " \n " }))).toEqual([field]);
        expect(shown(id)[field]).toBe(value);

        await addAccount(id);
        expect(reported(await edit(id, { [field]: " \n " }))).toEqual([]);
        expect(shown(id)[field]).toBeNull();
        expect(kept(id)).toBeUndefined();
      });
    }

    it(`${route}: only spaces on a contact with no value and no account is not reported`, async () => {
      const id = await create({});
      expect(reported(await edit(id, all("  ")))).toEqual([]);
      expect(shown(id)).toMatchObject(all(null));
    });
  }

  for (const [field, column, value] of FIELDS) {
    it(`${field}: only spaces on an account, from a sync or a tool, does not hide the created value`, async () => {
      const id = await create({ [field]: value });
      await addAccount(id, { [column]: "  " });
      expect(shown(id)[field]).toBe(value);

      // A contacts sync writes what the platform sends.
      db.update(contactIdentities).set({ [column]: "  " }).where(eq(contactIdentities.contactId, id)).run();
      expect(shown(id)[field]).toBe(value);

      await invokeAgentTool("update_contact", { contactId: id, [field]: "" });
      expect(shown(id)[field]).toBeNull();
    });

    it(`${field}: enrich_contact fills a gap, never the created value`, async () => {
      const id = await create({ [field]: value });
      await addAccount(id);
      const enrich = () => invokeAgentTool("enrich_contact", { contactId: id, [field]: "Found" });
      expect(await enrich()).toMatchObject({ fieldsUpdated: [] });
      expect(shown(id)[field]).toBe(value);

      await invokeAgentTool("update_contact", { contactId: id, [field]: "" });
      expect(await enrich()).toMatchObject({ fieldsUpdated: [field] });
      expect(shown(id)[field]).toBe("Found");
    });
  }

  it("creation keeps no value of only spaces, and a reuse with one changes nothing", async () => {
    const byTool = await create(all("  "));
    expect(kept(byTool)).toBeUndefined();

    const res = await POST(new NextRequest("http://localhost/api/contacts", {
      method: "POST", body: JSON.stringify({ name: "Other Person", ...all("  ") }),
    }));
    expect(res.status).toBe(201);
    expect(kept((await res.json()).id)).toBeUndefined();

    expect(await create(CREATED)).toBe(byTool);
    expect(await create(all("  "))).toBe(byTool);
    expect(shown(byTool)).toMatchObject(CREATED);
  });

  it("an avatar given at creation is reported as not stored only when a different one is sent", async () => {
    const id = await create({ avatarUrl: AVATAR });
    const patch = viaRoute(PATCH);
    expect(await patch(id, { avatarUrl: AVATAR })).not.toHaveProperty("notStored");
    expect((await patch(id, { avatarUrl: "https://example.test/other.png" })).notStored).toEqual([
      { field: "avatarUrl", reason: "derived_field" },
    ]);
    expect(shown(id).avatarUrl).toBe(AVATAR);
  });
});
