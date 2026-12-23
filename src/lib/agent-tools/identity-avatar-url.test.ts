import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { handleCreateContact, handleUpsertContactIdentity } from "@/lib/agent-tools/handlers";
import { db } from "@/lib/db/client";
import { createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { contactIdentities } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

/** Accepted with a web address in any letter case; skipped, with the rest saved, without a host. */
const CASES: Array<[string, string | null]> = [
  ["HTTPS://Example.test/Ada.PNG?Sig=AbC", "HTTPS://Example.test/Ada.PNG?Sig=AbC"],
  ["  https://example.test/ada.png  ", "https://example.test/ada.png"],
  ["https://", null],
  ["https:///ada.png", null],
  ["HTTPS:///ada.png", null],
];

const person = { name: "Synthetic Person", email: "person@example.test" };
const account = { platform: "x" as const, platformUserId: "synthetic" };

function accountOf(contactId: string) {
  const identities = listIdentitiesByContact(contactId);
  expect(identities).toHaveLength(1);
  return identities[0];
}

beforeEach(() => resetCoreTables());

describe.each(CASES)("the picture address %j", (avatarUrl, stored) => {
  it("goes on the account of a new contact by the shared rule", async () => {
    const created = await handleCreateContact({ ...person, ...account, location: "Test City", avatarUrl });
    expect(created.isExisting).toBe(false);
    expect(accountOf(created.id).avatarUrl).toBe(stored);
    expect(getContactById(created.id)).toMatchObject({ location: "Test City", resolvedAvatarUrl: stored });
  });

  it("goes on the account named when create_contact reuses a contact", async () => {
    const { id } = createContact(person);
    const reused = await handleCreateContact({ ...person, ...account, headline: "Engineer", avatarUrl });
    expect(reused).toMatchObject({ id, isExisting: true });
    expect(accountOf(id).avatarUrl).toBe(stored);
    expect(getContactById(id)).toMatchObject({ headline: "Engineer", resolvedAvatarUrl: stored });
  });

  it("goes on an account through upsert_contact_identity", async () => {
    const { id } = createContact(person);
    await handleUpsertContactIdentity({ contactId: id, ...account, bio: "Synthetic bio", avatarUrl });
    expect(accountOf(id)).toMatchObject({ avatarUrl: stored, bio: "Synthetic bio" });
  });

  it("leaves a stored picture alone in upsert_contact_identity when it is skipped", async () => {
    const { id } = createContact(person);
    const before = "https://example.test/before.png";
    createIdentity({ contactId: id, ...account, avatarUrl: before });
    await handleUpsertContactIdentity({ contactId: id, ...account, avatarUrl });
    expect(accountOf(id).avatarUrl).toBe(stored ?? before);
  });
});

it("still refuses a local file for a named account, and saves nothing", async () => {
  const { id } = createContact(person);
  for (const avatarUrl of ["file:///private/ada.png", "FILE:///private/ada.png", "/private/ada.png"]) {
    await expect(handleCreateContact({ name: "Other Person", ...account, avatarUrl })).rejects.toThrow(/upload-avatar/);
    await expect(handleUpsertContactIdentity({ contactId: id, ...account, avatarUrl })).rejects.toThrow(/upload-avatar/);
  }
  expect(listIdentitiesByContact(id)).toEqual([]);
});

describe("create_contact that reuses a contact whose account has no picture", () => {
  it.each([
    ...CASES,
    ["file:///private/ada.png", null],
    ["/private/ada.png", null],
    ["ftp://example.test/ada.png", null],
  ])("given %j stores %j on the account and fills the rest", async (avatarUrl, stored) => {
    const { id } = createContact(person);
    createIdentity({ contactId: id, ...account, isPrimary: 1 });
    const reused = await handleCreateContact({ ...person, location: "Test City", avatarUrl });
    expect(reused).toMatchObject({ id, isExisting: true });
    expect(accountOf(id)).toMatchObject({ avatarUrl: stored, location: "Test City" });
    expect(getContactById(id)?.resolvedAvatarUrl).toBe(stored);
  });

  it("reads a stored address of only spaces as no picture, also next to a verified Gravatar", async () => {
    const avatarUrl = "https://example.test/ada.png";
    const { id } = createContact(person);
    const { id: accountId } = createIdentity({ contactId: id, ...account, isPrimary: 1 });
    // Written directly: an older version or a sync can have left it.
    db.update(contactIdentities).set({ avatarUrl: "  " }).where(eq(contactIdentities.id, accountId)).run();
    await handleCreateContact({ ...person, avatarUrl });
    expect(accountOf(id).avatarUrl).toBe(avatarUrl);

    db.update(contactIdentities).set({ avatarUrl: "  " }).where(eq(contactIdentities.id, accountId)).run();
    updateContact(id, { metadata: JSON.stringify({ avatarEnrich: { gravatarVerifiedAt: 123 } }) }, "test");
    expect(getContactById(id)?.resolvedAvatarUrl).toContain("www.gravatar.com/avatar/");
    await handleCreateContact({ ...person, avatarUrl });
    expect(getContactById(id)?.resolvedAvatarUrl).toBe(avatarUrl);
  });

  it.each(["file:///private/ada.png", "//?", "// bad host/a"])("shows the address given when the account holds %s, which stays", async (unusable) => {
    const avatarUrl = "https://example.test/ada.png";
    const { id } = createContact(person);
    createIdentity({ contactId: id, ...account, isPrimary: 1, avatarUrl: unusable });
    updateContact(id, { metadata: JSON.stringify({ avatarEnrich: { gravatarVerifiedAt: 123 } }) }, "test");
    await handleCreateContact({ ...person, avatarUrl });
    expect(getContactById(id)?.resolvedAvatarUrl).toBe(avatarUrl);
    expect(accountOf(id).avatarUrl).toBe(unusable);
  });

  it("keeps the picture the account has", async () => {
    const { id } = createContact(person);
    const avatarUrl = "https://example.test/first.png";
    createIdentity({ contactId: id, ...account, isPrimary: 1, avatarUrl });
    await handleCreateContact({ ...person, avatarUrl: "https://example.test/second.png" });
    expect(accountOf(id).avatarUrl).toBe(avatarUrl);
  });
});

it.each([
  ["https://pbs.twimg.com/profile_images/1/ada.jpg", "https://pbs.twimg.com/profile_images/1/ada.jpg"],
  ["file:///private/ada.jpg", null],
])("a picture sent as platformUrl (%s) follows the same rule in upsert_contact_identity", async (platformUrl, stored) => {
  const { id } = createContact(person);
  await handleUpsertContactIdentity({ contactId: id, ...account, platformHandle: "synthetic", platformUrl });
  expect(accountOf(id)).toMatchObject({ avatarUrl: stored, platformUrl: "https://x.com/synthetic" });
});
