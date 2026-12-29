import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { takeAccountOffContact } from "@/lib/db/queries/contact-profile-writes";
import { createContact, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, removeIdentityForContact, updateIdentity } from "@/lib/db/queries/identities";
import { contacts } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

const metadataOf = (id: string) => JSON.parse(db.select().from(contacts).where(eq(contacts.id, id)).get()!.metadata ?? "{}");
const contact = (name = "Ada Example") => createContact({ name }).id;
const account = (contactId: string, platform: "linkedin" | "x" = "linkedin") =>
  createIdentity({ contactId, platform, platformUserId: `${platform}-ada`, platformHandle: "ada_example" });
const LEFT = { linkedInAccountLeftAt: expect.any(Number) };

describe("the notes on a contact (#756)", () => {
  beforeEach(() => resetCoreTables());

  it("say when a LinkedIn account was removed, moved or turned into one elsewhere", () => {
    const ways: ((id: string, found: ReturnType<typeof account>) => unknown)[] = [
      (id, found) => removeIdentityForContact(id, found.id),
      (_, found) => takeAccountOffContact(found, "test"),
      (_, found) => updateIdentity(found.id, { platform: "bluesky", platformUserId: "ada.example" }),
      (_, found) => updateIdentity(found.id, { contactId: contact("Other Example") }),
      (id) => mergeContacts({ primaryContactId: contact("Other Example"), secondaryContactIds: [id] }),
    ];
    for (const leave of ways) {
      resetCoreTables();
      const id = contact();
      leave(id, account(id));
      expect(metadataOf(id)).toMatchObject(LEFT);
    }
  });

  it("say nothing about another account, or a LinkedIn account that stays", () => {
    const id = contact();
    const linkedIn = account(id);
    updateIdentity(linkedIn.id, { platformUserId: "ada-new", headline: "Founder" });
    removeIdentityForContact(id, account(id, "x").id);
    const merged = contact("Other Example");
    mergeContacts({ primaryContactId: id, secondaryContactIds: [merged] });
    expect(metadataOf(id)).not.toHaveProperty("linkedInAccountLeftAt");
    expect(metadataOf(merged)).not.toHaveProperty("linkedInAccountLeftAt");
  });

  it("stay through every write of the metadata, and Signals alone sets them", async () => {
    const id = contact();
    updateContact(id, { metadata: JSON.stringify({ topic: "AI", linkedInAccountLeftAt: 1, contactMergedInAt: 1 }) });
    expect(metadataOf(id)).toEqual({ topic: "AI" });

    removeIdentityForContact(id, account(id).id);
    mergeContacts({ primaryContactId: id, secondaryContactIds: [contact("Other Example")] });
    const { linkedInAccountLeftAt, contactMergedInAt } = metadataOf(id);
    const notes = { linkedInAccountLeftAt, contactMergedInAt };
    expect(notes).toEqual({ linkedInAccountLeftAt: expect.any(Number), contactMergedInAt: expect.any(Number) });
    const others = { linkedInAccountLeftAt: 1, contactMergedInAt: 1 };
    for (const metadata of ['{"topic":"Go"}', JSON.stringify(others), "[]", null]) {
      updateContact(id, { metadata });
      expect(metadataOf(id)).toMatchObject(notes);
    }
    const answer = await invokeAgentTool("enrich_contact", { contactId: id, metadata: { ...others, topic: "AI" } });
    expect(answer).toMatchObject({ fieldsUpdated: ["metadata"] });
    expect(metadataOf(id)).toMatchObject({ topic: "AI", ...notes });
  });

  it("say when another contact was merged in, beside what the merge brings", () => {
    const [id, bare] = [contact(), contact("Bare Example")];
    // The last contact brings a name and profile fields, which the merge writes to the same metadata.
    const full = createContact({ name: "Ada Example", lastName: "Example", metadata: JSON.stringify({ contactProfile: { bio: "Founder" } }) }).id;
    db.update(contacts).set({ firstName: null, lastName: null }).where(eq(contacts.id, id)).run();
    mergeContacts({ primaryContactId: id, secondaryContactIds: [bare, full], options: { dryRun: true } });
    expect(metadataOf(id)).not.toHaveProperty("contactMergedInAt");
    mergeContacts({ primaryContactId: id, secondaryContactIds: [bare, full] });
    expect(metadataOf(id)).toMatchObject({
      contactMergedInAt: expect.any(Number),
      contactProfile: { bio: "Founder" },
      filledByMerge: { lastName: { value: "Example" } },
    });
    expect(metadataOf(full)).not.toHaveProperty("contactMergedInAt");

    // The same merge again changes nothing.
    db.update(contacts).set({ metadata: '{"contactMergedInAt":5}' }).where(eq(contacts.id, id)).run();
    mergeContacts({ primaryContactId: id, secondaryContactIds: [bare, full, id, "missing"] });
    expect(metadataOf(id)).toEqual({ contactMergedInAt: 5 });
  });

  it("have the time of the write that makes unreadable metadata readable", () => {
    const [id, merged] = [contact(), contact("Other Example")];
    db.update(contacts).set({ metadata: "[]" }).run();
    removeIdentityForContact(id, account(id).id);
    expect(metadataOf(id)).toEqual([]);
    updateContact(id, { metadata: "{" });
    updateContact(id, { metadata: '{"topic":"AI"}' });
    const now = { linkedInAccountLeftAt: expect.any(Number), contactMergedInAt: expect.any(Number) };
    expect(metadataOf(id)).toEqual({ topic: "AI", ...now });
    mergeContacts({ primaryContactId: id, secondaryContactIds: [merged] });
    expect(metadataOf(merged)).toMatchObject(now);
  });
});
