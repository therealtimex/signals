import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact, updateIdentity } from "@/lib/db/queries/identities";
import { contactIdentities } from "@/lib/db/schema";
import { contactState, googleWays, resetGoogleTables, type GoogleCard } from "@/test/google-cards";

/**
 * Values given when a contact was created (#561) and values typed on its account (#754) meet a Google
 * card, of the same person or of somebody else with the same address (#766).
 */
const google = vi.hoisted(() => ({ people: [] as unknown[] }));
vi.mock("@/lib/platforms/gmail/client", () => ({
  getGoogleContacts: vi.fn(async () => ({ connections: google.people })),
}));

const HOME = "home@example.com";
const AVATAR = "https://example.test/alice.png";
const card = (given: string): GoogleCard => ({
  shown: `${given} Hill`, given, family: "Hill", emails: [HOME], company: "Newco", address: "Card City", id: given.toLowerCase(),
});
const ALICE = card("Alice");
const BOB = card("Bob");

const FIELDS = ["headline", "location", "website", "bio"] as const;
const all = (value: string | null) => Object.fromEntries(FIELDS.map((field) => [field, value]));
const CREATED = { headline: "Created headline", location: "Created City", website: "https://created.example", bio: "Created bio" };

const SENT = { headline: "Bob's headline", location: "Bob's City", websiteUrl: "https://bob.example", bio: "About Bob" };

const create = async (input: Record<string, unknown>) =>
  (await invokeAgentTool("create_contact", { name: "Alice Hill", email: HOME, ...input }) as { id: string }).id;
const edit = (contactId: string, values: Record<string, unknown>) => invokeAgentTool("update_contact", { contactId, ...values });
const shown = (id: string) => {
  const { headline, location, website, bio, resolvedAvatarUrl } = getContactById(id)!;
  return { headline, location, website, bio, resolvedAvatarUrl };
};
const kept = (id: string) => JSON.parse(getContactById(id)!.metadata ?? "{}").contactProfile;
const bobsId = () => listContacts({}).data.find((contact) => contact.name === "Bob Hill")!.id;

beforeEach(resetGoogleTables);

describe.each(googleWays(google))("$way: profile values and Google cards", ({ way, bring, hasOwnId }) => {
  it("somebody else's card with the same address gets none of the created values, and they stay", async () => {
    const alice = await create({ ...CREATED, avatarUrl: AVATAR });
    const before = contactState(alice);
    for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
      expect(await bring(BOB)).toMatchObject({ ...result, errors: [] });
      expect(contactState(alice)).toEqual(before);
      expect(shown(alice)).toEqual({ ...CREATED, resolvedAvatarUrl: AVATAR });
      expect(listIdentitiesByContact(alice)).toEqual([]);
      expect(shown(bobsId())).toEqual({ ...all(null), resolvedAvatarUrl: null });
      expect(kept(bobsId())).toBeUndefined();
    }
  });

  it("the person's own card leaves the created values, and what is typed after it", async () => {
    const alice = await create({ ...CREATED, avatarUrl: AVATAR });
    for (let round = 1; round <= 2; round++) {
      expect(await bring(BOB, ALICE)).toMatchObject({ updated: round, errors: [] });
      expect(shown(alice)).toEqual({ ...CREATED, resolvedAvatarUrl: AVATAR });
    }
    await edit(alice, { headline: "Typed", bio: "" });
    for (const cards of [[ALICE], [BOB], [BOB, ALICE]]) {
      expect(await bring(...cards)).toEqual({ added: 0, updated: cards.length, skipped: 0, errors: [] });
      expect(shown(alice)).toEqual({ ...CREATED, headline: "Typed", bio: null, resolvedAvatarUrl: AVATAR });
      expect(shown(bobsId())).toEqual({ ...all(null), resolvedAvatarUrl: null });
    }
  });

  it.runIf(way !== "contact sync")("a file that comes again doesn't change which account a value is shown from", async () => {
    await bring(ALICE);
    const { id } = listContacts({}).data[0]!;
    const [account] = listIdentitiesByContact(id);
    db.update(contactIdentities).set({ bio: "From Google", lastSyncedAt: 1000 }).where(eq(contactIdentities.id, account!.id)).run();
    createIdentity({ contactId: id, platform: "x", platformUserId: "alice", bio: "From X", lastSyncedAt: 2000 });
    const before = listIdentitiesByContact(id);
    expect(getContactById(id)!.bio).toBe("From X");
    expect(await bring(ALICE)).toMatchObject({ updated: 1, errors: [] });
    expect(getContactById(id)!.bio).toBe("From X");
    expect(listIdentitiesByContact(id)).toEqual(before);
  });

  it.each(["Bob", "Robert"])("merged into %s, an extra contact gives its created values, and they stay at the next import", async (survivor) => {
    const robert = await create({ name: "Robert Hill", ...(survivor === "Bob" ? { ...CREATED, avatarUrl: AVATAR } : {}) });
    expect(await bring(BOB)).toMatchObject({ added: 1, errors: [] });
    const bob = bobsId();
    if (survivor === "Robert") {
      const metadata = JSON.parse(getContactById(bob)!.metadata ?? "{}");
      updateContact(bob, { metadata: JSON.stringify({ ...metadata, contactProfile: { ...CREATED, avatarUrl: AVATAR } }) });
    }
    const [stays, goes] = survivor === "Bob" ? [bob, robert] : [robert, bob];
    mergeContacts({ primaryContactId: stays, secondaryContactIds: [goes] });
    for (let round = 1; round <= 3; round++) {
      expect(shown(stays)).toEqual({ ...CREATED, resolvedAvatarUrl: AVATAR });
      expect(await bring(BOB)).toMatchObject({ added: 0, updated: 1, errors: [] });
    }
  });

  it.runIf(hasOwnId)("a value cleared in Signals stays cleared after the card came again", async () => {
    await bring(ALICE);
    const { id } = listContacts({}).data[0]!;
    const [account] = listIdentitiesByContact(id);
    updateIdentity(account!.id, { avatarUrl: AVATAR });
    updateIdentity(account!.id, { avatarUrl: "" });
    await edit(id, { bio: "Typed" });
    await edit(id, { bio: "" });
    for (let round = 1; round <= 2; round++) {
      expect(await bring(ALICE)).toMatchObject({ updated: 1, errors: [] });
      updateIdentity(account!.id, { avatarUrl: "https://example.test/found.png", bio: "Found" }, ["avatarUrl", "bio"]);
      expect(shown(id)).toEqual({ ...all(null), resolvedAvatarUrl: null });
    }
  });

  describe.runIf(hasOwnId)("Bob's card, which an earlier version put on Alice, goes to Bob", () => {
    /** What 0.2.43 stored: Bob's account on Alice's contact. */
    const putOnAlice = (alice: string, values: Record<string, string> = {}) =>
      createIdentity({
        contactId: alice, platform: "gmail", platformUserId: way === "contact sync" ? "bob" : "takeout:bob",
        platformHandle: HOME, platformData: "{}", ...values,
      });

    /** Bob's card comes twice; Alice shows `expected` after each, and Bob nothing. */
    async function bobLeaves(alice: string, expected: Record<string, string | null>): Promise<void> {
      const before = contactState(alice);
      for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
        expect(await bring(BOB)).toMatchObject({ ...result, errors: [] });
        expect(shown(alice)).toEqual({ ...all(null), resolvedAvatarUrl: null, ...expected });
        expect(contactState(alice)).toEqual(before);
        expect(listIdentitiesByContact(alice).filter((one) => one.platform === "gmail")).toEqual([]);
        expect(shown(bobsId())).toEqual({ ...all(null), resolvedAvatarUrl: null });
      }
    }

    it("Alice keeps the created values", async () => {
      const alice = await create({ ...CREATED, avatarUrl: AVATAR });
      putOnAlice(alice);
      await bobLeaves(alice, { ...CREATED, resolvedAvatarUrl: AVATAR });
    });

    it.each(FIELDS)("Alice keeps a typed %s, and the created one stays gone", async (field) => {
      const alice = await create({ ...CREATED });
      putOnAlice(alice);
      await edit(alice, { [field]: "Typed" });
      await bobLeaves(alice, { ...CREATED, [field]: "Typed" });
      expect(kept(alice)).toEqual({ ...CREATED, [field]: "Typed" });
    });

    it("a cleared value stays cleared, and other data of the contact stays", async () => {
      const alice = await create({ ...CREATED });
      updateContact(alice, { metadata: JSON.stringify({ ...JSON.parse(getContactById(alice)!.metadata!), custom: 42 }) });
      putOnAlice(alice);
      await edit(alice, { location: "", bio: "Typed" });
      await bobLeaves(alice, { ...CREATED, location: null, bio: "Typed" });
      expect(JSON.parse(getContactById(alice)!.metadata!)).toMatchObject({ custom: 42 });
    });

    it("a picture on the account stays with Alice", async () => {
      const alice = await create({});
      putOnAlice(alice, { avatarUrl: AVATAR });
      await bobLeaves(alice, { resolvedAvatarUrl: AVATAR });
    });

    it("a picture that an older version stored without a scheme stays too", async () => {
      const alice = await create({});
      putOnAlice(alice, { avatarUrl: AVATAR.replace("https:", "") });
      await bobLeaves(alice, { resolvedAvatarUrl: AVATAR });
    });

    it("with another account, what was typed goes there and is edited and cleared like any other", async () => {
      const alice = await create({ ...CREATED });
      putOnAlice(alice);
      await edit(alice, all("Typed"));
      await invokeAgentTool("upsert_contact_identity", { contactId: alice, platform: "x", platformUserId: "alice", isPrimary: true });
      await bobLeaves(alice, all("Typed"));
      expect(listIdentitiesByContact(alice)).toMatchObject([
        { platform: "x", headline: "Typed", location: "Typed", websiteUrl: "Typed", bio: "Typed" },
      ]);
      expect(kept(alice)).toBeUndefined();
      await edit(alice, all(""));
      expect(shown(alice)).toMatchObject(all(null));
    });

    describe.each([
      ["noted as sent by the platform", (id: string) => updateIdentity(id, SENT, ["headline", "location", "websiteUrl", "bio"])],
      ["kept in the account's data by an earlier version", (id: string) => {
        db.update(contactIdentities).set({ ...SENT, platformData: JSON.stringify(SENT) }).where(eq(contactIdentities.id, id)).run();
      }],
    ])("what the platform sent about Bob, %s", (_how, send) => {
      it("goes with his account, and Alice's other account still follows its platform", async () => {
        const alice = await create({});
        send(putOnAlice(alice).id);
        const x = createIdentity({ contactId: alice, platform: "x", platformUserId: "alice", isPrimary: 1 });
        expect(shown(alice)).toMatchObject({ bio: "About Bob" });
        await bobLeaves(alice, all(null));
        updateIdentity(x.id, { bio: "About Alice" }, ["bio"]);
        updateIdentity(x.id, { bio: "New about Alice" }, ["bio"]);
        expect(shown(alice)).toMatchObject({ ...all(null), bio: "New about Alice" });
      });

      it("stays off Alice, but not what was typed over it", async () => {
        const alice = await create({});
        send(putOnAlice(alice).id);
        await edit(alice, { bio: "Typed", location: "" });
        const x = createIdentity({ contactId: alice, platform: "x", platformUserId: "alice", isPrimary: 1 });
        await bobLeaves(alice, { bio: "Typed" });
        updateIdentity(x.id, { bio: "From X" }, ["bio"]);
        expect(shown(alice)).toMatchObject({ ...all(null), bio: "Typed" });
      });
    });

    it("a text of which nobody knows who wrote it stays with Alice", async () => {
      const alice = await create({});
      const { id } = putOnAlice(alice);
      db.update(contactIdentities).set({ bio: "Old" }).where(eq(contactIdentities.id, id)).run();
      await bobLeaves(alice, { bio: "Old" });
    });

    it("another account's own value is not replaced, and clearing it shows no old one", async () => {
      const alice = await create({});
      putOnAlice(alice);
      await edit(alice, { bio: "Typed" });
      await invokeAgentTool("upsert_contact_identity", { contactId: alice, platform: "x", platformUserId: "alice", isPrimary: true, bio: "From X" });
      await bobLeaves(alice, { bio: "From X" });
      await edit(alice, { bio: "" });
      expect(shown(alice)).toMatchObject(all(null));
    });
  });
});

describe.each(googleWays(google))("$way: a full name that Signals split (#767), with created values", ({ bring }) => {
  it("a new first name in Google changes that part of the name and none of the values", async () => {
    const id = await create({ name: "John Smith", ...CREATED, avatarUrl: AVATAR });
    for (let round = 1; round <= 2; round++) {
      expect(await bring({ given: "Jon", emails: [HOME], address: "Card City", id: "x" })).toMatchObject({ added: 0, updated: 1, errors: [] });
      expect(getContactById(id)).toMatchObject({ name: "Jon Smith", firstName: "Jon", lastName: "Smith" });
      expect(shown(id)).toEqual({ ...CREATED, resolvedAvatarUrl: AVATAR });
    }
    await edit(id, { bio: "Typed" });
    await bring({ given: "Jon", family: "Smythe", emails: [HOME], id: "x" });
    expect(getContactById(id)).toMatchObject({ name: "Jon Smythe", bio: "Typed", headline: CREATED.headline });
  });

  it("a guessed name that stays as it is leaves the values too", async () => {
    const id = await create({ name: "Nguyễn Văn Đức", ...CREATED });
    expect((await bring({ family: "Trần", emails: [HOME], id: "x" })).errors).toEqual([]);
    expect(getContactById(id)).toMatchObject({ name: "Nguyễn Văn Đức", ...CREATED });
  });
});
