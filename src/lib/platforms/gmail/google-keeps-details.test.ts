import { beforeEach, describe, expect, it, vi } from "vitest";
import { createContactChannel, listContactChannels } from "@/lib/db/queries/contact-channels";
import { createContactEmployment, listContactEmployments } from "@/lib/db/queries/contact-employments";
import { createContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { ensureOrgByName } from "@/lib/db/queries/orgs";
import { db } from "@/lib/db/client";
import { platformAccounts } from "@/lib/db/schema";
import type { SyncResult } from "@/lib/platforms/adapter";
import type { GooglePerson } from "@/lib/platforms/gmail/client";
import { importTakeoutContacts } from "@/lib/platforms/gmail/takeout-import";
import { parseTakeoutContactsText } from "@/lib/platforms/gmail/takeout-parse";
import { syncContactsFromGmail } from "@/lib/platforms/sync-gmail-contacts";
import { resetCoreTables } from "@/test/db";

const google = vi.hoisted(() => ({ people: [] as unknown[] }));
vi.mock("@/lib/platforms/gmail/client", () => ({
  getGoogleContacts: vi.fn(async () => ({ connections: google.people })),
}));

const EMAIL = "ada@example.com";
const PHONE = "+1 202-555-0101";
const SECOND_PHONE = "+1 202-555-0102";
const GOOGLE_ID = "c1";

/** What one Google card says; a missing key is a value the card doesn't have. */
type Card = {
  /** The full name as Google shows it, when it is more than the first and last name. */
  display?: string;
  given?: string;
  family?: string;
  email?: string;
  phone?: string;
  company?: string;
  title?: string;
};

/** The card in a Google Contacts export, read by the real parser. */
async function importFile(card: Card): Promise<SyncResult> {
  const text = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `UID:${GOOGLE_ID}`,
    ...(card.display ? [`FN:${card.display}`] : []),
    ...(card.given || card.family ? [`N:${card.family ?? ""};${card.given ?? ""};;;`] : []),
    ...(card.email ? [`EMAIL:${card.email}`] : []),
    ...(card.phone ? [`TEL:${card.phone}`] : []),
    ...(card.company || card.title ? [`ORG:${card.company ?? ""};${card.title ?? ""}`] : []),
    "END:VCARD",
  ].join("\r\n");
  return importTakeoutContacts(parseTakeoutContactsText(text, "contacts.vcf"));
}

async function syncPerson(person: Omit<GooglePerson, "resourceName">): Promise<SyncResult> {
  google.people = [{ resourceName: `people/${GOOGLE_ID}`, ...person }];
  return syncContactsFromGmail("google-account");
}

/** The card as the People API answers it: a field without a value is left out. */
async function syncAccount(card: Card): Promise<SyncResult> {
  return syncPerson({
    ...(card.given || card.family
      ? {
          names: [
            {
              displayName: card.display ?? [card.given, card.family].filter(Boolean).join(" "),
              givenName: card.given,
              familyName: card.family,
            },
          ],
        }
      : {}),
    ...(card.email ? { emailAddresses: [{ value: card.email }] } : {}),
    ...(card.phone ? { phoneNumbers: [{ value: card.phone }] } : {}),
    ...(card.company || card.title ? { organizations: [{ name: card.company, title: card.title }] } : {}),
  });
}

/** A contact with everything filled, and the identity that makes its Google account known. */
function filledContact(googleUserId: string | null): string {
  const contact = createContact({
    name: "Ada Lovelace",
    firstName: "Ada",
    lastName: "Lovelace",
    email: EMAIL,
    phone: PHONE,
    company: "Acme",
    title: "CTO",
  });
  createIdentity({
    contactId: contact.id,
    platform: googleUserId ? "gmail" : "linkedin",
    platformUserId: googleUserId ?? "ada-lovelace",
    platformHandle: EMAIL,
    headline: "CTO at Acme",
    bio: "Writes about engines.",
    location: "London",
    websiteUrl: "https://ada.example.com",
    avatarUrl: "https://images.example.com/ada.png",
    isPrimary: 1,
  });
  return contact.id;
}

function addPhone(contactId: string, value: string): void {
  createContactChannel({ contactId, channelType: "phone", value, source: "test" });
}

/** Everything of the contact that a Google card could take away. */
function details(contactId: string) {
  const contact = getContactById(contactId)!;
  return {
    name: contact.name,
    firstName: contact.firstName,
    lastName: contact.lastName,
    email: contact.email,
    phone: contact.phone,
    company: contact.company,
    title: contact.title,
    headline: contact.headline,
    bio: contact.bio,
    location: contact.location,
    website: contact.website,
    avatarUrl: contact.avatarUrl,
    channels: listContactChannels(contactId)
      .map((channel) => `${channel.channelType} ${channel.value}${channel.isPrimary ? " (main)" : ""}`)
      .sort(),
    jobs: listContactEmployments(contactId)
      .map((job) => `${job.title}${job.isCurrent ? " (current)" : ""}`)
      .sort(),
  };
}

const WAYS = [
  { way: "file import, known Google account", bring: importFile, googleUserId: `takeout:${GOOGLE_ID}` },
  { way: "file import, known email address", bring: importFile, googleUserId: null },
  { way: "contact sync, known Google account", bring: syncAccount, googleUserId: GOOGLE_ID },
  { way: "contact sync, known email address", bring: syncAccount, googleUserId: null },
];

beforeEach(() => {
  resetCoreTables();
  db.insert(platformAccounts)
    .values({ id: "google-account", platform: "gmail", displayName: "Test Google", authType: "oauth" })
    .onConflictDoNothing()
    .run();
});

describe.each(WAYS)("$way: a value the Google card doesn't have changes nothing", ({ bring, googleUserId }) => {
  async function expectUnchangedTwice(contactId: string, card: Card): Promise<void> {
    const before = details(contactId);
    for (let round = 1; round <= 2; round++) {
      expect(await bring(card)).toMatchObject({ added: 0, updated: 1, errors: [] });
      expect(details(contactId), `after round ${round}`).toEqual(before);
    }
  }

  it("a card with only a name and an email address", async () => {
    await expectUnchangedTwice(filledContact(googleUserId), { given: "Ada", family: "Lovelace", email: EMAIL });
  });

  it("the same for a contact with two phone numbers", async () => {
    const contactId = filledContact(googleUserId);
    addPhone(contactId, SECOND_PHONE);
    await expectUnchangedTwice(contactId, { given: "Ada", family: "Lovelace", email: EMAIL });
  });

  // From here on the cards have the phone number, so each test fails only for the value it names.
  it("a card without a name keeps the name", async () => {
    await expectUnchangedTwice(filledContact(googleUserId), { email: EMAIL, phone: PHONE });
  });

  it("a card with only a first name keeps the last name", async () => {
    await expectUnchangedTwice(filledContact(googleUserId), { given: "Ada", email: EMAIL, phone: PHONE });
  });

  it("a card with the company but no job title keeps the title", async () => {
    await expectUnchangedTwice(filledContact(googleUserId), {
      given: "Ada",
      family: "Lovelace",
      email: EMAIL,
      phone: PHONE,
      company: "Acme",
    });
  });

  it("a card without a company keeps every current job", async () => {
    const contactId = filledContact(googleUserId);
    createContactEmployment({
      contactId,
      orgId: ensureOrgByName("Initech", "test").id,
      title: "Advisor",
      isCurrent: true,
      source: "test",
    });
    await expectUnchangedTwice(contactId, { given: "Ada", family: "Lovelace", email: EMAIL, phone: PHONE });
  });

  it("a new company without a job title leaves the old title with the old job", async () => {
    const contactId = filledContact(googleUserId);
    await bring({ given: "Ada", family: "Lovelace", email: EMAIL, phone: PHONE, company: "Globex" });
    expect(details(contactId)).toMatchObject({ company: "Globex", title: null, jobs: ["CTO", "null (current)"] });
  });

  it("values the card has still arrive", async () => {
    const contactId = filledContact(googleUserId);
    const card = {
      given: "Augusta",
      family: "King",
      email: EMAIL,
      phone: "+1 202-555-0103",
      company: "Globex",
      title: "VP Engineering",
    };
    expect(await bring(card)).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(details(contactId)).toMatchObject({
      name: "Augusta King",
      firstName: "Augusta",
      lastName: "King",
      email: EMAIL,
      phone: "+1 202-555-0103",
      company: "Globex",
      title: "VP Engineering",
      channels: [`email ${EMAIL} (main)`, `phone ${PHONE}`, "phone +1 202-555-0103 (main)"].sort(),
      jobs: ["CTO", "VP Engineering (current)"],
    });
  });
});

describe.each([
  { way: "file import", bring: importFile },
  { way: "contact sync", bring: syncAccount },
])("$way: the same card again keeps the full name", ({ bring }) => {
  const names = () => listContacts({}).data.map((contact) => contact.name);

  it.each([
    { display: "John Smith Jr.", given: "John", family: "Smith" },
    { display: "Maria Anna Rossi", given: "Maria", family: "Rossi" },
    { display: "王伟", given: "伟", family: "王" },
  ])("$display", async (name) => {
    for (let round = 1; round <= 3; round++) {
      await bring({ ...name, email: EMAIL });
      expect(names(), `after round ${round}`).toEqual([name.display]);
    }
    // A name that did change arrives, and in full.
    for (let round = 1; round <= 2; round++) {
      await bring({ given: name.given, family: "King", display: `${name.given} van King`, email: EMAIL });
      expect(names()).toEqual([`${name.given} van King`]);
    }
  });

  it("a name changed in Signals only", async () => {
    await bring({ display: "John Smith", given: "John", family: "Smith", email: EMAIL });
    updateContact(listContacts({}).data[0]!.id, { name: "Johnny Smith" });
    await bring({ display: "John Smith", given: "John", family: "Smith", email: EMAIL });
    expect(names()).toEqual(["Johnny Smith"]);
  });

  it("a contact typed in Signals with the same full name", async () => {
    createContact({ name: "John Smith Jr.", email: EMAIL });
    await bring({ display: "John Smith Jr.", given: "John", family: "Smith", email: EMAIL });
    await bring({ display: "John Smith Jr.", given: "John", family: "Smith", email: EMAIL });
    expect(names()).toEqual(["John Smith Jr."]);
  });

  // A card with only a first or only a last name changes that part and keeps the rest.
  it.each([
    ["John Smith Jr.", "John", "Smith", { given: "Johnny" }, "Johnny Smith Jr."],
    ["John Smith Jr.", "John", "Smith", { family: "King" }, "John King Jr."],
    ["Maria Anna Rossi", "Maria", "Rossi", { given: "Mary" }, "Mary Anna Rossi"],
    ["John Smith", "John", "Smith", { given: "Johnny" }, "Johnny Smith"],
    ["James James", "James", "James", { family: "King" }, "James King"],
    // The stored name already says it, in a longer form.
    ["John Smith Jr.", "John", "Smith Jr.", { family: "Smith" }, "John Smith Jr."],
    ["Mary Ann Lee", "Mary Ann", "Lee", { given: "Mary" }, "Mary Ann Lee"],
    // The old part isn't a word of the full name.
    ["Johnny Smith Jr.", "John", "Smith", { given: "Jack" }, "Johnny Smith Jr."],
    ["王伟", "伟", "王", { given: "偉" }, "王伟"],
    // The missing part is added to a name that was only the other one.
    ["John", "John", null, { family: "Smith" }, "John Smith"],
    ["Dr. Strange", null, null, { given: "Stephen" }, "Dr. Strange"],
  ] as const)("%s (%s, %s) and a card with only %j", async (name, firstName, lastName, card, expected) => {
    const { id } = createContact({ name, email: EMAIL });
    updateContact(id, { firstName, lastName });
    updateContact(id, { name });
    for (let round = 1; round <= 2; round++) {
      expect(await bring({ ...card, email: EMAIL })).toMatchObject({ added: 0, updated: 1, errors: [] });
      expect(names(), `after round ${round}`).toEqual([expected]);
    }
    expect(getContactById(id)).toMatchObject({
      firstName: "given" in card ? card.given : firstName,
      lastName: "family" in card ? card.family : lastName,
    });
  });

  // A card that has both parts but shows less than both changes only these parts too.
  it.each([
    // Typed as one name, so the stored last name is "Smith Jr.".
    ["John Smith Jr.", null, { display: "Johnny", given: "John", family: "Smith" }, "John Smith Jr."],
    ["John Doe Jr.", "Doe", { display: "Johnny", given: "John", family: "Smith" }, "John Smith Jr."],
    ["John Doe Jr.", "Doe", { display: "John", given: "John", family: "Smith" }, "John Smith Jr."],
    ["Maria Anna Rossi", "Rossi", { display: "Mia R.", given: "Mary", family: "Rossi" }, "Mary Anna Rossi"],
    ["Maria Anna Rossi", "Rossi", { display: "Mia", given: "Mary", family: "Bianchi" }, "Mary Anna Bianchi"],
    ["Jon", null, { display: "Johnny", given: "John", family: "Smith" }, "John Smith"],
    // One word never counts for both parts: "Lin" has the letters of "Li", but not Li's name.
    ["Li Wu Jr.", "Wu", { display: "Lin", given: "Li", family: "Lin" }, "Li Lin Jr."],
    ["Li Wu Jr.", "Wu", { display: "Chen", given: "Li", family: "Chen" }, "Li Chen Jr."],
    ["Ann Lee Sr.", "Lee", { display: "Anna", given: "Ann", family: "Anna" }, "Ann Anna Sr."],
    ["Jo Hill Jr.", "Hill", { display: "Joan", given: "Joan", family: "Jo" }, "Joan Jo Jr."],
    ["An Vo Jr.", "Vo", { display: "Anna", given: "An", family: "Na" }, "An Na Jr."],
    ["Đỗ Hà Jr.", "Hà", { display: "Đỗ", given: "Đỗ", family: "Đ" }, "Đỗ Đ Jr."],
    ["Li Wu Jr.", "Wu", { display: "Lin", given: "Wu", family: "Li" }, "Wu Li Jr."],
    ["Li Wu Jr.", "Wu", { display: "Li", given: "Li", family: "Li" }, "Li Li Jr."],
    ["はな 山 様", "山", { display: "はなこ", given: "はな", family: "なこ" }, "はな なこ 様"],
    // The same name in other letters: accents written as two characters, or another case.
    ["Hạ Đỗ Jr.", "Đỗ", { display: "Hạ Đỗ".normalize("NFD"), given: "Hạ".normalize("NFD"), family: "Đỗ".normalize("NFD") }, "Hạ Đỗ Jr."],
    ["john smith jr.", "smith", { display: "John Smith", given: "John", family: "Smith" }, "John Smith jr."],
    // Typed as one name: the stored last name is "Smith Jr." or "Anna Rossi", and nothing changed in Google.
    ["John Smith Jr.", null, { display: "John Smith", given: "John", family: "Smith" }, "John Smith Jr."],
    ["Maria Anna Rossi", null, { display: "Maria Rossi", given: "Maria", family: "Rossi" }, "Maria Anna Rossi"],
    ["Mary Ann Lee Jr.", null, { display: "Mary Ann Lee", given: "Mary Ann", family: "Lee" }, "Mary Ann Lee Jr."],
    ["John Smith Jr.", null, { display: "John King", given: "John", family: "King" }, "John King"],
    // The family name in front: the stored first name is "Nguyễn" and the last name "Văn Đức".
    ["Nguyễn Văn Đức", null, { given: "Đức" }, "Nguyễn Văn Đức"],
    ["Nguyễn Văn Đức", null, { family: "Nguyễn" }, "Nguyễn Văn Đức"],
    ["Nguyễn Văn Đức", null, { display: "Đức", given: "Đức", family: "Nguyễn" }, "Nguyễn Văn Đức"],
    ["Nguyễn Văn Đức", null, { display: "Đức Nguyễn", given: "Đức", family: "Nguyễn" }, "Nguyễn Văn Đức"],
    ["Nguyễn Văn Đức", null, { display: "Nguyễn Đức", given: "Đức", family: "Nguyễn" }, "Nguyễn Văn Đức"],
    // A name that did change: the first word is replaced, because it is stored as the first name.
    ["Nguyễn Văn Đức", null, { given: "Dũng" }, "Dũng Văn Đức"],
    ["Nguyễn Văn Đức", null, { display: "Dũng Nguyễn", given: "Dũng", family: "Nguyễn" }, "Dũng Nguyễn"],
    ["王伟", null, { given: "伟" }, "王伟"],
    ["王小伟", null, { display: "王伟", given: "伟", family: "王" }, "王小伟"],
    ["王伟", null, { display: "小王", given: "伟", family: "王" }, "王伟"],
    ["김철수", null, { given: "철수" }, "김철수"],
    // Each part in a word of its own, or both written together: the card's full name.
    ["Li Wu Jr.", "Wu", { display: "Lin, Li", given: "Li", family: "Lin" }, "Lin, Li"],
    ["伟 李", "李", { display: "王伟", given: "伟", family: "王" }, "王伟"],
    ["伟 李", "李", { display: "王小伟", given: "伟", family: "王" }, "王小伟"],
  ] as const)("%s (last name %s) and a card %j", async (name, lastName, card, expected) => {
    createContact({ name, email: EMAIL, ...(lastName ? { firstName: name.split(" ")[0], lastName } : {}) });
    for (let round = 1; round <= 2; round++) {
      await bring({ ...card, email: EMAIL });
      expect(names(), `after round ${round}`).toEqual([expected]);
    }
  });

  it.each([[{ given: "Đức" }], [{ family: "Nguyễn" }]])("a name typed with the family name in front stays when the card has only %j first and both later", async (card) => {
    createContact({ name: "Nguyễn Văn Đức", email: EMAIL });
    await bring({ ...card, email: EMAIL });
    await bring({ display: "Đức Nguyễn", given: "Đức", family: "Nguyễn", email: EMAIL });
    expect(listContacts({}).data).toMatchObject([{ name: "Nguyễn Văn Đức", firstName: "Đức", lastName: "Nguyễn" }]);
  });

  it("emptied first and last name fields are filled again", async () => {
    const { id } = createContact({ name: "Ada Lovelace", email: EMAIL });
    updateContact(id, { firstName: null, lastName: null });
    await bring({ given: "Ada", family: "Lovelace", email: EMAIL });
    expect(getContactById(id)).toMatchObject({ name: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace" });

    updateContact(id, { firstName: null, lastName: null });
    updateContact(id, { name: "Ada Lovelace Jr." });
    await bring({ given: "Ada", family: "Lovelace", email: EMAIL });
    expect(getContactById(id)).toMatchObject({ name: "Ada Lovelace Jr.", firstName: "Ada", lastName: "Lovelace" });
  });
});

describe.each(WAYS.filter((way) => way.googleUserId))("$way", ({ bring, googleUserId }) => {
  it("a card without an email address keeps it, and a new one arrives", async () => {
    const contactId = filledContact(googleUserId);
    const before = details(contactId);
    await bring({ given: "Ada", family: "Lovelace", phone: PHONE });
    await bring({ given: "Ada", family: "Lovelace", phone: PHONE });
    expect(details(contactId)).toEqual(before);

    await bring({ given: "Ada", family: "Lovelace", email: "ada.new@example.com", phone: PHONE });
    expect(details(contactId).channels).toEqual(
      [`email ${EMAIL}`, "email ada.new@example.com (main)", `phone ${PHONE} (main)`].sort(),
    );
  });
});

describe("file import: the full name of a card that doesn't write one", () => {
  it.each([
    ["vCard", "contacts.vcf", ["BEGIN:VCARD", "N:Nguyen;Lan;Thi;Dr.;Jr.", `EMAIL:${EMAIL}`, "END:VCARD"]],
    [
      "CSV",
      "contacts.csv",
      [
        "First Name,Middle Name,Last Name,Name Prefix,Name Suffix,E-mail 1 - Value",
        `Lan,Thi,Nguyen,Dr.,Jr.,${EMAIL}`,
      ],
    ],
  ])("%s, twice", (_format, fileName, lines) => {
    for (let round = 1; round <= 2; round++) {
      expect(importTakeoutContacts(parseTakeoutContactsText(lines.join("\n"), fileName)).errors).toEqual([]);
      expect(listContacts({}).data).toMatchObject([
        { name: "Dr. Lan Thi Nguyen Jr.", firstName: "Lan", lastName: "Nguyen", email: EMAIL },
      ]);
    }
  });
});

describe("contact sync: empty and blank values in Google's answer are no values", () => {
  it.each([
    ["known Google account", GOOGLE_ID],
    ["known email address", null],
  ])("%s", async (_name, googleUserId) => {
    const contactId = filledContact(googleUserId);
    const before = details(contactId);
    for (const blank of ["", "  "]) {
      const result = await syncPerson({
        names: [{ displayName: blank, givenName: blank, familyName: blank }],
        // The main address is blank; the second one is what an unknown account is found by.
        emailAddresses: [{ value: blank, metadata: { primary: true } }, { value: EMAIL }],
        phoneNumbers: [{ value: blank }],
        organizations: [{ name: blank, title: blank }],
      });
      expect(result).toMatchObject({ added: 0, updated: 1, errors: [] });
      expect(details(contactId)).toEqual(before);
    }
  });
});
