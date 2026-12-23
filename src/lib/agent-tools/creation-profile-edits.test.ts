import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { PATCH } from "@/app/api/contacts/[id]/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, getIdentityById } from "@/lib/db/queries/identities";
import { resetCoreTables } from "@/test/db";

const FIELDS = [
  ["headline", "headline", "Created headline"],
  ["location", "location", "Created City"],
  ["website", "websiteUrl", "https://created.example"],
  ["bio", "bio", "Created bio"],
] as const;
type Answer = Record<string, unknown>;

const create = (input: Answer) =>
  invokeAgentTool("create_contact", { name: "Test Person", email: "t@example.test", ...input }) as Promise<{ id: string }>;
const byTool = (id: string, body: Answer) =>
  invokeAgentTool("update_contact", { contactId: id, ...body }) as Promise<Answer>;
async function byApi(id: string, body: Answer): Promise<Answer> {
  const res = await PATCH(
    new NextRequest(`http://localhost/api/contacts/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
  expect(res.status).toBe(200);
  return res.json();
}
const addAccount = (contactId: string) =>
  createIdentity({ contactId, platform: "linkedin", platformUserId: "test-person", isPrimary: 1 });
const metadata = (id: string) => JSON.parse(getContactById(id)!.metadata ?? "{}");

describe("a profile value given at creation, when it is edited later (#561)", () => {
  beforeEach(() => resetCoreTables());

  for (const [field, column, value] of FIELDS) {
    for (const [route, edit] of [["update_contact", byTool], ["PATCH", byApi]] as const) {
      for (const [label, empty] of [["empty text", ""], ["null", null]] as const) {
        it(`${route} clears ${field} with ${label} once the contact has an account`, async () => {
          const { id } = await create({ [field]: value });
          addAccount(id);
          expect(getContactById(id)![field]).toBe(value);

          const answer = await edit(id, { [field]: empty });
          expect(answer).not.toHaveProperty("warnings");
          expect(answer).not.toHaveProperty("notStored");
          expect(getContactById(id)![field]).toBeNull();
        });
      }

      it(`${route} changes ${field} on the account, and a later clear does not bring the old value back`, async () => {
        const { id } = await create({ [field]: value });
        const account = addAccount(id);
        await edit(id, { [field]: "Typed" });
        expect(getIdentityById(account.id)![column]).toBe("Typed");
        await edit(id, { [field]: "" });
        expect(getContactById(id)![field]).toBeNull();
      });
    }

    it(`without an account, an edit of ${field} is reported and the value stays`, async () => {
      const { id } = await create({ [field]: value });
      expect((await byTool(id, { [field]: "Typed" })).warnings).toEqual([
        `${field} not stored: contact has no platform identity; add one with upsert_contact_identity`,
      ]);
      expect((await byApi(id, { [field]: "" })).notStored).toEqual([{ field, reason: "no_account" }]);
      expect(getContactById(id)![field]).toBe(value);
    });

    it(`create_contact keeps ${field} only on the account of a contact it reuses`, async () => {
      const { id } = await create({});
      const account = addAccount(id);
      expect(await create({ [field]: value })).toMatchObject({ id, isExisting: true });
      expect(getIdentityById(account.id)![column]).toBe(value);
      expect(metadata(id)).not.toHaveProperty("contactProfile");
    });
  }

  it("create_contact keeps the values on the account it adds to a contact it reuses", async () => {
    const { id } = await create({});
    await create({ location: "Created City", platform: "x", platformUserId: "test_person" });
    const contact = getContactById(id)!;
    expect(contact.identities).toHaveLength(1);
    expect(contact.identities[0].location).toBe("Created City");
    expect(metadata(id)).not.toHaveProperty("contactProfile");
  });

  it("removes only the edited field and keeps the rest of the stored data", async () => {
    const { id } = await create({ location: "Created City", bio: "Created bio", avatarUrl: "https://example.test/a.png" });
    updateContact(id, { metadata: JSON.stringify({ ...metadata(id), custom: 42 }) });
    addAccount(id);
    await byTool(id, { location: "" });
    expect(metadata(id)).toEqual({
      custom: 42,
      contactProfile: { bio: "Created bio", avatarUrl: "https://example.test/a.png" },
    });
    expect(getContactById(id)).toMatchObject({ location: null, bio: "Created bio" });
  });

  it("does not hide a value shown from another account when create_contact reuses the contact", async () => {
    const { id } = await create({});
    const primary = addAccount(id);
    createIdentity({ contactId: id, platform: "x", platformUserId: "test-x", location: "Shown City" });
    await create({ location: "Sent City" });
    expect(getContactById(id)!.location).toBe("Shown City");
    expect(getIdentityById(primary.id)!.location).toBeNull();
  });
});
