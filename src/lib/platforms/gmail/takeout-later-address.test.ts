import { beforeEach, describe, expect, it } from "vitest";
import { createContact, getContactById, listContacts } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { importTakeoutContacts } from "@/lib/platforms/gmail/takeout-import";
import { parseTakeoutContactsText } from "@/lib/platforms/gmail/takeout-parse";
import { resetCoreTables } from "@/test/db";

/** Cards whose only email address doesn't stand in the first place. */
const HOME = "home@example.com";
const vcard = (name: string, ...lines: string[]) =>
  ["BEGIN:VCARD", ...(name ? [`FN:${name}`] : []), ...lines, "item1.TEL:+1 202-555-0110", `item2.EMAIL;TYPE=INTERNET:Home@Example.com`, "END:VCARD"].join("\n");
const csv = (name: string) => `Name,E-mail 1 - Value,E-mail 2 - Value,Phone 1 - Value\n${name},,Home@Example.com,+1 202-555-0110`;

const FILES: [string, string, (name: string) => string][] = [
  ["vCard", "c.vcf", (name) => vcard(name)],
  ["vCard with an id", "c.vcf", (name) => vcard(name, `UID:${name}`)],
  ["CSV", "c.csv", csv],
];

beforeEach(resetCoreTables);

describe.each(FILES)("%s with the address in the second place", (_kind, fileName, file) => {
  const rows = (name: string) => parseTakeoutContactsText(file(name), fileName);
  const bring = (name: string) => importTakeoutContacts(rows(name));

  it("the address is kept, and the card finds its contact again", () => {
    for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
      expect(bring("Bob Hill")).toMatchObject({ ...result, skipped: 0, errors: [] });
      expect(listContacts({}).data).toMatchObject([{ name: "Bob Hill", email: HOME }]);
    }
  });

  it("the card finds the contact with this address and name, and nobody else's", () => {
    const [alice, bob] = ["Alice Hill", "Bob Hill"].map((name) => createContact({ name, email: HOME }).id);
    for (let round = 1; round <= 2; round++) expect(bring("Bob Hill")).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(getContactById(bob!)!.phone).toBe("+1 202-555-0110");
    expect(getContactById(alice!)!.phone).toBeNull();
    expect(bring("Carl Hill")).toMatchObject({ added: 1, addedWithKnownAddress: 1 });
  });

  it("a card without a name is called like its address", () => {
    for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
      expect(bring("")).toMatchObject({ ...result, skipped: 0, errors: [] });
      expect(listContacts({}).data).toMatchObject([{ name: HOME, email: HOME }]);
    }
  });

  it("the card keeps the id it had when the address wasn't read, and its contact gets the address", () => {
    const [row] = rows("Bob Hill");
    expect(row!.resourceId).toMatch(/^takeout:(Bob Hill|card-[0-9a-f]{64})$/);
    const { id } = createContact({ name: "Bob Hill" });
    createIdentity({ contactId: id, platform: "gmail", platformUserId: row!.resourceId, platformHandle: "Bob Hill" });
    expect(bring("Bob Hill")).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(getContactById(id)!.email).toBe(HOME);
    expect(listIdentitiesByContact(id)).toHaveLength(1);
  });
});

it("an address in the first place stays the main one and the id of the card", () => {
  const card = `BEGIN:VCARD\nFN:Bob\nitem2.EMAIL:two@example.com\nitem1.EMAIL:One@example.com\nEND:VCARD`;
  const file = "Name,E-mail 1 - Value,E-mail 2 - Value\nBob,One@example.com,two@example.com";
  for (const [text, name] of [[card, "c.vcf"], [file, "c.csv"]] as const) {
    const [row] = parseTakeoutContactsText(text, name);
    expect(row).toMatchObject({ resourceId: "takeout:one@example.com", email: "one@example.com", emails: ["one@example.com", "two@example.com"] });
    expect(row!.match).toBeUndefined();
  }
});
