import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { getContactById, restoreContact, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { mediaAssets, mediaAttachments } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import type { MergeContactsResult } from "./merge";

/** Values given when a contact was created (#561) are part of what a merge must not lose. */
const CREATED = {
  headline: "Created headline",
  location: "Created City",
  website: "https://created.example",
  bio: "Created bio",
  avatarUrl: "https://example.test/created.png",
};
const OTHER = {
  headline: "Other headline",
  location: "Other City",
  website: "https://other.example",
  bio: "Other bio",
  avatarUrl: "https://example.test/other.png",
};
type Field = keyof typeof CREATED;
const FIELDS = Object.keys(CREATED) as Field[];
const TEXT_FIELDS = ["headline", "location", "website", "bio"] as const;
const NOTHING = { headline: null, location: null, website: null, bio: null, avatarUrl: null };

let people = 0;
const create = async (values: Record<string, unknown> = {}) =>
  (await invokeAgentTool("create_contact", { name: `Person ${(people += 1)}`, ...values }) as { id: string }).id;
const edit = (contactId: string, values: Record<string, unknown>) => invokeAgentTool("update_contact", { contactId, ...values });
const merge = async (primaryContactId: string, secondaryContactIds: string[], options?: Record<string, unknown>) =>
  await invokeAgentTool("merge_contacts", { primaryContactId, secondaryContactIds, options }) as MergeContactsResult;
const shown = (id: string) => {
  const { headline, location, website, bio, avatarUrl } = getContactById(id)!;
  return { headline, location, website, bio, avatarUrl };
};
const metadata = (id: string) => JSON.parse(getContactById(id)!.metadata ?? "{}");

/** An account, with one field's value under its column name. */
function account(contactId: string, values: Partial<Record<Field, string>> = {}): void {
  const { website, ...rest } = values;
  createIdentity({
    contactId,
    platform: "x",
    platformUserId: `x-${contactId}`,
    isPrimary: 1,
    ...rest,
    ...(website ? { websiteUrl: website } : {}),
  });
}

function upload(contactId: string): string {
  const id = `asset-${contactId}`;
  db.insert(mediaAssets).values({ id, filename: "a.png", storagePath: `${id}.png`, mimeType: "image/png", fileSize: 1 }).run();
  db.insert(mediaAttachments).values({ id: `attachment-${contactId}`, mediaAssetId: id, parentType: "contact", parentId: contactId, role: "avatar" }).run();
  return `/api/media/${id}`;
}

beforeEach(resetCoreTables);

describe("mergeContacts: profile values from creation", () => {
  describe.each(FIELDS)("%s", (field) => {
    const created = { [field]: CREATED[field] };
    const other = { [field]: OTHER[field] };

    it("fills the empty field of the contact that stays, and only that one", async () => {
      const stays = await create();
      const goes = await create(created);
      await merge(stays, [goes]);
      expect(shown(stays)).toEqual({ ...NOTHING, ...created });
    });

    it("stays as it is in the other direction, when the contact that goes has none", async () => {
      const stays = await create(created);
      const before = metadata(stays);
      await merge(stays, [await create()]);
      expect(shown(stays)).toEqual({ ...NOTHING, ...created });
      expect(metadata(stays)).toEqual({ ...before, contactMergedInAt: expect.any(Number) });
    });

    it.each([
      [created, other],
      [other, created],
    ])("the value of the contact that stays wins: %o over %o", async (kept, dropped) => {
      const stays = await create(kept);
      await merge(stays, [await create(dropped)]);
      expect(shown(stays)).toEqual({ ...NOTHING, ...kept });
      expect(metadata(stays).contactProfile).toEqual(kept);
    });

    it("a value on an account of the contact that stays wins, and no copy is kept under it", async () => {
      const stays = await create();
      account(stays, other);
      await merge(stays, [await create(created)]);
      expect(shown(stays)).toEqual({ ...NOTHING, ...other });
      expect(metadata(stays).contactProfile).toBeUndefined();
    });

    it("a value on the account that comes with the merge is shown, as on the contact that goes", async () => {
      const stays = await create();
      const goes = await create(created);
      account(goes, other);
      expect(shown(goes)).toEqual({ ...NOTHING, ...other });
      await merge(stays, [goes]);
      expect(shown(stays)).toEqual({ ...NOTHING, ...other });
    });

    it("that account's value also shows ahead of the created one of the contact that stays, which is kept", async () => {
      const stays = await create(created);
      const goes = await create();
      account(goes, other);
      await merge(stays, [goes]);
      expect(shown(stays)).toEqual({ ...NOTHING, ...other });
      expect(metadata(stays).contactProfile).toEqual(created);
    });

    it("fills a field that is empty on the account, and leaves the account alone", async () => {
      const stays = await create();
      account(stays);
      const accounts = listIdentitiesByContact(stays);
      await merge(stays, [await create(created)]);
      expect(shown(stays)).toEqual({ ...NOTHING, ...created });
      expect(listIdentitiesByContact(stays)).toEqual(accounts);
    });

    it("with several contacts, the first one that has a value gives it", async () => {
      const stays = await create();
      await merge(stays, [await create(), await create(created), await create(other)]);
      expect(shown(stays)).toEqual({ ...NOTHING, ...created });
    });

    it("a preview changes neither contact", async () => {
      const stays = await create();
      const goes = await create(created);
      const before = [getContactById(stays), getContactById(goes)];
      expect(await merge(stays, [goes], { dryRun: true })).toMatchObject({ dryRun: true, moved: {}, dropped: {} });
      expect([getContactById(stays), getContactById(goes)]).toEqual(before);
    });

    it("the merged contact has its value again when it is restored, and can be merged again", async () => {
      const stays = await create();
      const goes = await create(created);
      await merge(stays, [goes]);
      restoreContact(goes);
      for (const id of [stays, goes]) expect(shown(id)).toEqual({ ...NOTHING, ...created });
      expect((await merge(stays, [goes])).merged).toMatchObject([{ status: "merged" }]);
      expect(shown(stays)).toEqual({ ...NOTHING, ...created });
    });
  });

  describe.each(TEXT_FIELDS)("%s, edited", (field) => {
    it("a cleared field counts as empty and is filled; cleared again after the merge, it stays empty", async () => {
      const stays = await create(OTHER);
      account(stays);
      await edit(stays, { [field]: "" });
      expect(shown(stays)).toEqual({ ...OTHER, [field]: null });
      await merge(stays, [await create(CREATED)]);
      expect(shown(stays)).toEqual({ ...OTHER, [field]: CREATED[field] });
      await edit(stays, { [field]: "" });
      expect(shown(stays)).toEqual({ ...OTHER, [field]: null });
    });

    it("a field cleared on the contact that goes brings nothing back", async () => {
      const goes = await create(CREATED);
      account(goes);
      await edit(goes, { [field]: "" });
      const stays = await create();
      await merge(stays, [goes]);
      expect(shown(stays)).toEqual({ ...CREATED, [field]: null });
    });

    it("what is typed after the merge replaces the filled value", async () => {
      const stays = await create();
      account(stays);
      await merge(stays, [await create(CREATED)]);
      await edit(stays, { [field]: "Typed" });
      expect(shown(stays)).toEqual({ ...CREATED, [field]: "Typed" });
    });
  });

  describe("the picture", () => {
    it("an uploaded picture of the contact that stays wins", async () => {
      const stays = await create();
      const avatarUrl = upload(stays);
      await merge(stays, [await create(CREATED)]);
      expect(shown(stays)).toEqual({ ...CREATED, avatarUrl });
      expect(metadata(stays).contactProfile).not.toHaveProperty("avatarUrl");
    });

    it("a verified Gravatar of the contact that stays wins, as over a stored picture", async () => {
      const stays = await create({ email: "person@example.com" });
      updateContact(stays, { metadata: JSON.stringify({ avatarEnrich: { gravatarVerifiedAt: 1 } }) });
      const { avatarUrl } = shown(stays);
      expect(avatarUrl).toContain("gravatar.com");
      await merge(stays, [await create(CREATED)]);
      expect(shown(stays)).toEqual({ ...CREATED, avatarUrl });
    });

    it("an address that Signals can't show is replaced", async () => {
      const stays = await create();
      updateContact(stays, { metadata: JSON.stringify({ contactProfile: { avatarUrl: "data:image/png;base64,AA" } }) });
      await merge(stays, [await create(CREATED)]);
      expect(shown(stays)).toEqual(CREATED);
    });
  });

  it("keeps the other data of both contacts, and the archived one keeps its values", async () => {
    const stays = await create();
    const goes = await create(CREATED);
    updateContact(stays, { metadata: JSON.stringify({ notes: "Kept", custom: 42 }) });
    await merge(stays, [goes]);
    expect(metadata(stays)).toEqual({
      notes: "Kept",
      custom: 42,
      contactProfile: CREATED,
      contactMergedInAt: expect.any(Number),
    });
    expect(metadata(goes)).toMatchObject({ mergedIntoContactId: stays, contactProfile: CREATED });
  });

  it("leaves metadata that can't be read as it is, and still merges", async () => {
    const stays = await create();
    updateContact(stays, { metadata: "[1]" });
    expect((await merge(stays, [await create(CREATED)])).merged).toMatchObject([{ status: "merged" }]);
    expect(getContactById(stays)!.metadata).toBe("[1]");
  });

  it("counts the filled values in the score", async () => {
    const plain = await create();
    const filled = await create();
    const { enrichmentScore } = await merge(plain, [await create()]);
    const result = await merge(filled, [await create(CREATED)]);
    expect(result.enrichmentScore).toBeGreaterThan(enrichmentScore);
    expect(getContactById(filled)!.enrichmentScore).toBe(result.enrichmentScore);
  });
});
