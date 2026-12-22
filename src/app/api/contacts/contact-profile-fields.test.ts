import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { PATCH, PUT } from "@/app/api/contacts/[id]/route";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createIdentity, getIdentityById } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { db } from "@/lib/db/client";
import { contactIdentities, orgIdentities } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

const FIELDS = [
  ["headline", "headline", "New headline"],
  ["location", "location", "Hue"],
  ["website", "websiteUrl", "https://new.example"],
  ["bio", "bio", "New bio"],
] as const;
const METHODS = { PUT, PATCH } as const;

let seq = 0;
function contactWithAccounts(...accounts: Array<Partial<Parameters<typeof createIdentity>[0]>>) {
  const contact = createContact({ name: "Test Person", funnelStage: "prospect" });
  const identities = accounts.map((account) =>
    createIdentity({
      contactId: contact.id,
      platform: "x",
      platformUserId: `profile-${++seq}`,
      ...account,
    }),
  );
  return { id: contact.id, identities };
}

async function send(method: keyof typeof METHODS, id: string, body: Record<string, unknown>) {
  const res = await METHODS[method](
    new NextRequest(`http://localhost/api/contacts/${id}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
  return { status: res.status, body: await res.json() };
}

describe("contact profile fields on PUT and PATCH (#754)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  for (const method of ["PUT", "PATCH"] as const) {
    for (const [field, column, value] of FIELDS) {
      it(`${method} ${field} is stored on the contact's account`, async () => {
        const { id, identities } = contactWithAccounts({ isPrimary: 1 });
        const res = await send(method, id, { [field]: value });

        expect(res.status).toBe(200);
        expect(res.body[field]).toBe(value);
        expect(res.body).not.toHaveProperty("notStored");
        expect(getContactById(id)?.[field]).toBe(value);
        expect(getIdentityById(identities[0].id)?.[column]).toBe(value);
      });

      it(`${method} ${field} without an account saves the rest and says what was not stored`, async () => {
        const { id } = contactWithAccounts();
        const res = await send(method, id, { [field]: value, funnelStage: "engaged" });

        expect(res.status).toBe(200);
        expect(res.body.notStored).toEqual([{ field, reason: "no_account" }]);
        expect(res.body[field]).toBeNull();
        expect(getContactById(id)).toMatchObject({ [field]: null, funnelStage: "engaged" });
      });

      for (const [label, empty] of [["empty text", ""], ["only spaces", " \n "], ["null", null]] as const) {
        it(`${method} ${field}: ${label} clears the stored value`, async () => {
          const { id, identities } = contactWithAccounts({ isPrimary: 1, [column]: "Old value" });
          const res = await send(method, id, { [field]: empty });

          expect(res.status).toBe(200);
          expect(res.body[field]).toBeNull();
          expect(res.body).not.toHaveProperty("notStored");
          expect(getIdentityById(identities[0].id)?.[column]).toBeNull();
        });
      }
    }

    it(`${method} names every field that was not stored`, async () => {
      const { id } = contactWithAccounts();
      const res = await send(method, id, Object.fromEntries(FIELDS.map(([f, , v]) => [f, v])));
      expect(res.body.notStored).toEqual(
        FIELDS.map(([field]) => ({ field, reason: "no_account" })),
      );
    });

    it(`${method} avatarUrl, photoUrl and profileUrl are reported, not stored`, async () => {
      const { id, identities } = contactWithAccounts({
        isPrimary: 1,
        avatarUrl: "https://img.example/shown.png",
        platformUrl: "https://x.com/shown",
      });
      const before = getIdentityById(identities[0].id);
      const res = await send(method, id, {
        avatarUrl: "https://img.example/new.png",
        photoUrl: "https://img.example/new.png",
        profileUrl: "https://x.com/new",
        bio: "New bio",
      });

      expect(res.status).toBe(200);
      expect(res.body.notStored).toEqual([
        { field: "avatarUrl", reason: "derived_field" },
        { field: "photoUrl", reason: "derived_field" },
        { field: "profileUrl", reason: "derived_field" },
      ]);
      expect(res.body.bio).toBe("New bio");
      expect(getIdentityById(identities[0].id)).toMatchObject({
        avatarUrl: before?.avatarUrl,
        platformUrl: before?.platformUrl,
      });
    });

    it(`${method} with the shown image and link values reports nothing`, async () => {
      const { id } = contactWithAccounts({
        isPrimary: 1,
        avatarUrl: "https://img.example/shown.png",
        platformUrl: "https://x.com/shown",
      });
      const res = await send(method, id, {
        avatarUrl: "https://img.example/shown.png",
        photoUrl: "https://img.example/shown.png",
        profileUrl: "https://x.com/shown",
      });
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty("notStored");
    });
  }

  it("changes only the account the value is shown from", async () => {
    // The primary account has no bio, so the bio shown is the second account's.
    const { id, identities } = contactWithAccounts(
      { isPrimary: 1, headline: "X headline", lastSyncedAt: 100 },
      { platform: "linkedin", headline: "LinkedIn headline", bio: "LinkedIn bio", lastSyncedAt: 300 },
      { platform: "gmail", bio: "Gmail bio", lastSyncedAt: 200 },
    );
    const before = identities.map((identity) => getIdentityById(identity.id)!);
    expect(getContactById(id)).toMatchObject({ headline: "X headline", bio: "LinkedIn bio" });

    const res = await send("PATCH", id, { bio: "Typed bio" });
    expect(res.body).toMatchObject({ headline: "X headline", bio: "Typed bio" });
    expect(getIdentityById(identities[0].id)).toEqual(before[0]);
    expect(getIdentityById(identities[1].id)).toEqual({
      ...before[1],
      bio: "Typed bio",
      updatedAt: expect.any(Number),
    });
    expect(getIdentityById(identities[2].id)).toEqual(before[2]);
  });

  it("writes a value no account has to the primary account", async () => {
    const { id, identities } = contactWithAccounts(
      { platform: "linkedin", lastSyncedAt: 300 },
      { isPrimary: 1, lastSyncedAt: 100 },
    );
    await send("PUT", id, { location: "Hue" });
    expect(getIdentityById(identities[0].id)?.location).toBeNull();
    expect(getIdentityById(identities[1].id)?.location).toBe("Hue");
  });

  it("clearing leaves the other accounts alone, so another account's value is shown next", async () => {
    const { id, identities } = contactWithAccounts(
      { isPrimary: 1, bio: "X bio" },
      { platform: "linkedin", bio: "LinkedIn bio" },
    );
    const res = await send("PATCH", id, { bio: "" });
    expect(getIdentityById(identities[0].id)?.bio).toBeNull();
    expect(getIdentityById(identities[1].id)?.bio).toBe("LinkedIn bio");
    expect(res.body.bio).toBe("LinkedIn bio");
  });

  it("an unchanged value writes nothing to the account", async () => {
    const { id, identities } = contactWithAccounts({ isPrimary: 1, bio: "Same bio", updatedAt: 5 });
    const before = getIdentityById(identities[0].id);
    const res = await send("PUT", id, { bio: "Same bio", headline: "", location: null });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("notStored");
    expect(getIdentityById(identities[0].id)).toEqual(before);
  });

  it("only spaces on the primary account do not hide another account's value", async () => {
    const { id, identities } = contactWithAccounts(
      { isPrimary: 1 },
      { platform: "linkedin", bio: "LinkedIn bio" },
    );
    // Written past `createIdentity`, as a platform sync writes an account.
    db.update(contactIdentities).set({ bio: "  " }).where(eq(contactIdentities.id, identities[0].id)).run();
    expect(getContactById(id)?.bio).toBe("LinkedIn bio");

    const res = await send("PATCH", id, { bio: "Typed bio" });
    expect(res.body.bio).toBe("Typed bio");
    expect(getIdentityById(identities[1].id)?.bio).toBe("Typed bio");
  });

  it("an empty field on a contact without an account loses nothing, so nothing is reported", async () => {
    const { id } = contactWithAccounts();
    const res = await send("PUT", id, { bio: "", headline: "", location: "  " });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("notStored");
  });

  it("stores the value when an organization also holds the same account", async () => {
    // Older data can hold this overlap. Such an edit was accepted before, so it still is.
    const { id, identities } = contactWithAccounts({ isPrimary: 1, platformUserId: "shared-x" });
    const org = createOrg({ name: "Acme", source: "test" });
    db.insert(orgIdentities)
      .values({ id: "org-shared-x", orgId: org.id, platform: "x", platformUserId: "shared-x" })
      .run();
    const res = await send("PATCH", id, { bio: "New bio" });
    expect(res.status).toBe(200);
    expect(getIdentityById(identities[0].id)?.bio).toBe("New bio");
  });

  it("stores nothing when the same request is refused", async () => {
    const { id, identities } = contactWithAccounts({ isPrimary: 1, bio: "Old bio" });
    const res = await send("PATCH", id, { bio: "New bio", relationshipGoalStatus: "in_progress" });
    expect(res.status).toBe(400);
    expect(getIdentityById(identities[0].id)?.bio).toBe("Old bio");
  });

  it("counts the stored value in the completeness score", async () => {
    const { id } = contactWithAccounts({ isPrimary: 1 });
    const before = getContactById(id)!.enrichmentScore;
    const res = await send("PATCH", id, { bio: "New bio" });
    expect(res.body.enrichmentScore).toBeGreaterThan(before);
  });
});
