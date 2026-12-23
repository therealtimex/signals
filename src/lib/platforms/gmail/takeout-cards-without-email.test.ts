import { beforeEach, describe, expect, it } from "vitest";
import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { archiveContact, createContact, getContactById, listContacts } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { importTakeoutContacts } from "@/lib/platforms/gmail/takeout-import";
import { parseTakeoutContactsText } from "@/lib/platforms/gmail/takeout-parse";
import { resetCoreTables } from "@/test/db";

/** A card without an email address and without an id of its own. */
type Card = { name: string; phones?: string[]; note?: string };

const BOB: Card = { name: "Bob Stone", phones: ["+1 202-555-0110"] };
const CAROL: Card = { name: "Carol Hill", phones: ["+1 202-555-0111"] };
const DAN: Card = { name: "Dan Reed", phones: ["+1 202-555-0112"] };
const NAME_ONLY: Card = { name: "Eve Moss", note: "Met at the fair" };

function split(name: string): [given: string, family: string] {
  const [given, ...family] = name.split(" ");
  return [given!, family.join(" ")];
}

function vcard(cards: Card[]) {
  const text = cards.flatMap(({ name, phones = [], note }) => {
    const [given, family] = split(name);
    return [
      "BEGIN:VCARD",
      "VERSION:3.0",
      `FN:${name}`,
      `N:${family};${given};;;`,
      ...phones.map((phone) => `TEL;TYPE=CELL:${phone}`),
      ...(note ? [`NOTE:${note}`] : []),
      "END:VCARD",
    ];
  });
  return parseTakeoutContactsText(text.join("\r\n"), "contacts.vcf");
}

function csv(cards: Card[]) {
  const lines = cards.map(({ name, phones = [], note = "" }) =>
    [name, ...split(name), "", phones[0] ?? "", phones[1] ?? "", note].join(","),
  );
  const header = "Name,Given Name,Family Name,E-mail 1 - Value,Phone 1 - Value,Phone 2 - Value,Notes";
  return parseTakeoutContactsText([header, ...lines].join("\n"), "contacts.csv");
}

/** Every contact with its phone numbers. */
function people(): string[] {
  return listContacts({ pageSize: 100 })
    .data.map((contact) => [contact.name, ...listContactChannels(contact.id).map((c) => c.value).sort()].join(" | "))
    .sort();
}

const line = ({ name, phones = [] }: Card) => [name, ...phones].join(" | ");

beforeEach(() => {
  resetCoreTables();
});

describe.each([
  { format: "vCard", file: vcard, firstPlace: 0 },
  { format: "CSV", file: csv, firstPlace: 1 },
])("$format: a card without an email address is recognized by its content, never by its place", ({ file, firstPlace }) => {
  const bring = (...cards: Card[]) => importTakeoutContacts(file(cards));

  it("two files with another person in the same place give two contacts", () => {
    expect(bring(BOB)).toMatchObject({ added: 1, updated: 0, errors: [] });
    expect(bring(CAROL)).toMatchObject({ added: 1, updated: 0, errors: [] });
    expect(people()).toEqual([line(BOB), line(CAROL)]);
  });

  it("a new card in front of the others changes nobody", () => {
    bring(BOB, CAROL, NAME_ONLY);
    expect(bring(DAN, BOB, CAROL, NAME_ONLY)).toMatchObject({ added: 1, updated: 3, errors: [] });
    expect(people()).toEqual([line(BOB), line(CAROL), line(DAN), line(NAME_ONLY)]);
  });

  it("the same file again adds nobody", () => {
    expect(bring(BOB, CAROL, NAME_ONLY)).toMatchObject({ added: 3, updated: 0, errors: [] });
    expect(bring(BOB, CAROL, NAME_ONLY)).toMatchObject({ added: 0, updated: 3, errors: [] });
    expect(people()).toEqual([line(BOB), line(CAROL), line(NAME_ONLY)]);
  });

  it("the same name with another phone number, and the same number with another name, are other people", () => {
    const namesake: Card = { name: BOB.name, phones: ["+1 202-555-0113"] };
    // The accents make these two names, and families share a number.
    const mother: Card = { name: "Đỗ Hà", phones: ["+1 202-555-0114"] };
    const daughter: Card = { name: "Đỗ Hạ", phones: ["+1 202-555-0114"] };
    const all = [BOB, namesake, mother, daughter];
    expect(bring(...all)).toMatchObject({ added: 4, updated: 0, errors: [] });
    expect(bring(...all)).toMatchObject({ added: 0, updated: 4, errors: [] });
    expect(people()).toEqual(all.map(line).sort());
  });

  it("family members with one phone number stay apart when they differ only in a middle name or a suffix", () => {
    const phones = ["+1 202-555-0117"];
    const all: Card[] = ["Lan Thi Nguyen", "Lan Van Nguyen", "John Smith Jr.", "John Smith Sr.", "John Smith"].map((name) => ({ name, phones }));
    // Each one alone and twice, so that a shortened name would show up as somebody else.
    for (const card of [...all, ...all]) expect(bring(card).errors).toEqual([]);
    expect(people()).toEqual(all.map(line).sort());
  });

  it("without a phone number, a card that says something else is another contact", () => {
    bring(NAME_ONLY);
    expect(bring({ ...NAME_ONLY, note: "Neighbour" })).toMatchObject({ added: 1, updated: 0, errors: [] });
  });

  it("a card with one more phone number is still the same person", () => {
    bring(BOB);
    const both = { ...BOB, phones: ["+1 202-555-0115", BOB.phones![0]!] };
    expect(bring(both)).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(bring(both)).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(people()).toEqual([line({ ...both, phones: [...both.phones].sort() })]);
  });

  it("a contact typed in Signals with the same name and number gets the account", () => {
    const { id } = createContact({ name: "bob  stone", email: "bob@example.com", phone: "+1 (202) 555-0110" });
    expect(bring(BOB)).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(listIdentitiesByContact(id).map((identity) => identity.platform)).toEqual(["gmail"]);
    expect(listContacts({}).data).toMatchObject([{ id, name: "Bob Stone", email: "bob@example.com" }]);
  });

  it("a later card with only another one of the numbers is still the same person, and a relative stays", () => {
    const [second, third] = ["+1 202-555-0120", "+1 202-555-0121"] as const;
    const eve: Card = { name: "Eve Stone", phones: [second] };
    bring(eve);
    expect(bring({ ...BOB, phones: [BOB.phones![0]!, second] })).toMatchObject({ added: 1, updated: 0, errors: [] });
    expect(bring({ ...BOB, phones: [second] })).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(bring({ ...BOB, phones: [third] })).toMatchObject({ added: 1, updated: 0, errors: [] });
    expect(people()).toEqual([line({ ...BOB, phones: [BOB.phones![0]!, second] }), line({ ...BOB, phones: [third] }), line(eve)]);
  });

  it("the first number is the main one, and text without a digit is no number", () => {
    bring({ ...BOB, phones: ["n/a", BOB.phones![0]!] });
    expect(people()).toEqual([line(BOB)]);
    bring({ ...CAROL, phones: [CAROL.phones![0]!, "+1 202-555-0122"] });
    expect(listContacts({}).data.map((contact) => contact.phone).sort()).toEqual([BOB.phones![0], CAROL.phones![0]]);
  });

  it("with two contacts of the same name and number nobody is changed, and one contact is added once", () => {
    const [phone] = BOB.phones!;
    const ids = ["father@example.com", "son@example.com"].map((email) => createContact({ name: BOB.name, email, phone }).id);
    const before = ids.map((id) => getContactById(id));
    expect(bring(BOB)).toMatchObject({ added: 1, updated: 0, errors: [] });
    expect(bring(BOB)).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(ids.map((id) => getContactById(id))).toEqual(before);
    expect(people()).toEqual([line(BOB), ...["father", "son"].map((who) => `${BOB.name} | ${phone} | ${who}@example.com`)]);
  });

  it("an archived contact with the same name and number doesn't make it two", () => {
    archiveContact(createContact({ name: BOB.name, phone: BOB.phones![0] }).id, "test");
    const { id } = createContact({ name: BOB.name, phone: BOB.phones![0] });
    expect(bring(BOB)).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(listIdentitiesByContact(id)).toHaveLength(1);
  });

  it("an archived contact is not taken for the person", () => {
    archiveContact(createContact({ name: BOB.name, phone: BOB.phones![0] }).id, "test");
    expect(bring(BOB)).toMatchObject({ added: 1, updated: 0, errors: [] });
  });

  describe("contacts that an earlier version recognized by their place", () => {
    function storedByPlace(card: Card, place: number): string {
      const { id } = createContact({ name: card.name, phone: card.phones?.[0] });
      createIdentity({ contactId: id, platform: "gmail", platformUserId: `takeout:unknown-${place}`, platformHandle: card.name });
      return id;
    }

    it("aren't overwritten by the person who is in that place now", () => {
      storedByPlace(BOB, firstPlace);
      storedByPlace(NAME_ONLY, firstPlace + 1);
      expect(bring(CAROL, DAN)).toMatchObject({ added: 2, updated: 0, errors: [] });
      expect(people()).toEqual([line(BOB), line(CAROL), line(DAN), line(NAME_ONLY)]);
    });

    it("are found by name and phone number, from any place", () => {
      const id = storedByPlace(BOB, firstPlace);
      expect(bring(CAROL, BOB)).toMatchObject({ added: 1, updated: 1, errors: [] });
      expect(people()).toEqual([line(BOB), line(CAROL)]);
      expect(listIdentitiesByContact(id)).toHaveLength(2);
    });

    it("are added once more when the card has no phone number, and only once", () => {
      storedByPlace(NAME_ONLY, firstPlace);
      expect(bring(NAME_ONLY)).toMatchObject({ added: 1, updated: 0, errors: [] });
      expect(bring(NAME_ONLY)).toMatchObject({ added: 0, updated: 1, errors: [] });
      expect(people()).toEqual([line(NAME_ONLY), line(NAME_ONLY)]);
    });
  });
});

describe("the name of a card that has it only in parts", () => {
  const HEADER = "First Name,Middle Name,Last Name,Name Prefix,Name Suffix,Phone 1 - Value";
  const PHONE = "+1 202-555-0118";
  const FILES = [
    ["CSV", "c.csv", (middle: string, suffix: string) => `${HEADER}\nMaria,${middle},Rossi,,${suffix},${PHONE}`],
    ["vCard", "c.vcf", (middle: string, suffix: string) => `BEGIN:VCARD\nN:Rossi;Maria;${middle};;${suffix}\nTEL:${PHONE}\nEND:VCARD`],
    // FN leaves out what N has.
    ["vCard with a short FN", "c.vcf", (middle: string, suffix: string) =>
      `BEGIN:VCARD\nFN:Maria Rossi\nN:Rossi;Maria;${middle};;${suffix}\nTEL:${PHONE}\nEND:VCARD`],
  ] as const;

  it.each(FILES)("%s: a middle name and a suffix tell people apart", (_format, fileName, file) => {
    const bring = (middle: string, suffix: string) =>
      importTakeoutContacts(parseTakeoutContactsText(file(middle, suffix), fileName));
    for (const [middle, suffix] of [["Anna", ""], ["Elena", ""], ["", "Jr."], ["", "Sr."]] as const) {
      expect(bring(middle, suffix)).toMatchObject({ added: 1, updated: 0, errors: [] });
      expect(bring(middle, suffix)).toMatchObject({ added: 0, updated: 1, errors: [] });
    }
    expect(people()).toHaveLength(4);
  });

  it("a contact without the card's middle name is not taken for the person, the full name in another order is", () => {
    createContact({ name: "Maria Rossi", phone: PHONE });
    const { id } = createContact({ name: "伟 王", phone: PHONE });
    const cards = `BEGIN:VCARD\nFN:Maria Anna Rossi\nN:Rossi;Maria;Anna;;\nTEL:${PHONE}\nEND:VCARD\nBEGIN:VCARD\nFN:王伟\nN:王;伟;;;\nTEL:${PHONE}\nEND:VCARD`;
    expect(importTakeoutContacts(parseTakeoutContactsText(cards, "c.vcf"))).toMatchObject({ added: 1, updated: 1 });
    expect(listIdentitiesByContact(id)).toHaveLength(1);
  });
});

it.each([
  ["vCard", "c.vcf", (phone: string) => `BEGIN:VCARD\nFN:John Smith\nN:Smith;John;Q;;Jr.\nTEL:${phone}\nEND:VCARD`],
  ["CSV", "c.csv", (phone: string) =>
    `Name,First Name,Middle Name,Last Name,Name Suffix,Phone 1 - Value\nJohn Smith,John,Q,Smith,Jr.,${phone}`],
] as const)("%s: a contact typed as one name and found by all fields of a card keeps what the shown name leaves out", (_format, fileName, file) => {
  const [phone] = BOB.phones!;
  const { id } = createContact({ name: "John Q Smith Jr.", phone });
  for (let round = 1; round <= 2; round++) {
    expect(importTakeoutContacts(parseTakeoutContactsText(file(phone!), fileName))).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(getContactById(id)).toMatchObject({ name: "John Q Smith Jr.", firstName: "John", lastName: "Smith" });
  }
});

describe("the shown name and the name fields of one card", () => {
  const PHONE = "+1 202-555-0119";
  const bring = (fn: string, n: string) =>
    importTakeoutContacts(parseTakeoutContactsText(`BEGIN:VCARD\nFN:${fn}\nN:${n}\nTEL:${PHONE}\nEND:VCARD`, "c.vcf"));

  it.each([
    ["Nan Lee", "Ann Lee", "Lee;Nan;;;"],
    ["May Ng", "Amy Ng", "Ng;May;;;"],
    ["Ann Marie Lee", "Marie Ann Lee", "Lee;Ann;Marie;;"],
    ["Dan Vo", "Đan Vo", "Vo;Dan;;;"],
    ["Nancy Lee", "Ann Lee", "Lee;Nancy;;;"],
    ["An Jo", "Joan", "Jo;An;;;"],
    ["Li Wu Chen", "Li Li", "Chen;Li;Wu;;"],
    ["Li Wu", "Lin", "Lin;Li;;;"],
    ["Jo Hill", "Joan Hill", "Hill;Jo;;;"],
  ])("%s is not the person on a card that is shown as %s", (known, fn, n) => {
    const { id } = createContact({ name: known, phone: PHONE });
    const before = getContactById(id);
    expect(bring(fn, n)).toMatchObject({ added: 1, updated: 0, errors: [] });
    expect(getContactById(id)).toEqual(before);
  });

  it.each([
    ["Đức Văn Nguyễn", "Nguyễn Văn Đức", "Nguyễn;Đức;Văn;;"],
    ["Maria Anna Rossi", "Rossi, Maria Anna", "Rossi;Maria;Anna;;"],
    ["Dr. John Smith Jr.", "Dr. Smith, John, Jr.", "Smith;John;;Dr.;Jr."],
    ["伟 王", "王伟", "王;伟;;;"],
    ["Li Lin", "Lin", "Lin;Li;;;"],
    ["Li Li", "Li, Li", "Li;Li;;;"],
  ])("%s is the person on a card that is shown as %s", (known, fn, n) => {
    const { id } = createContact({ name: known, phone: PHONE });
    expect(bring(fn, n)).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(listIdentitiesByContact(id)).toHaveLength(1);
  });
});

/** Short names that are inside each other, also with and without an accent. */
const NAMES = ["Li", "Lin", "An", "Ann", "Anna", "Jo", "Joan", "Đo", "Do"];

it("a card is recognized by its name fields only when they have every word it shows, each as often", () => {
  const wrong: string[] = [];
  for (const first of NAMES) for (const middle of NAMES) for (const last of NAMES) {
    for (const shown of [first, last, last + first, first + last, `${first} ${first}`, `${last} ${last}`, `${last} ${first}`]) {
      const [row] = parseTakeoutContactsText(`BEGIN:VCARD\nFN:${shown}\nN:${last};${first};${middle};;\nTEL:+1 202-555-0130\nEND:VCARD`, "c.vcf");
      const made = `${first} ${middle} ${last}`.toLowerCase();
      const left = made.split(" ");
      const hasAll = shown.toLowerCase().split(" ").every((word) => {
        const at = left.indexOf(word);
        return at >= 0 && left.splice(at, 1).length > 0;
      });
      if (row!.match!.names.includes(made) !== hasAll) wrong.push(`${shown} (${first} ${middle} ${last})`);
    }
  }
  expect(wrong.slice(0, 20), `${wrong.length}`).toEqual([]);
});

describe("vCard phone numbers with a label of their own", () => {
  const card = (...lines: string[]) => ["BEGIN:VCARD", `FN:${BOB.name}`, ...lines, "item1.X-ABLabel:Boat", "END:VCARD"].join("\n");
  const bring = (...lines: string[]) => importTakeoutContacts(parseTakeoutContactsText(card(...lines), "c.vcf"));

  it.each(["item1.TEL", "ITEM12.TEL;TYPE=CELL"])("%s finds a known contact and is stored for a new one", (key) => {
    const { id } = createContact({ name: BOB.name, phone: BOB.phones![0] });
    expect(bring(`${key}:${BOB.phones![0]}`)).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(listIdentitiesByContact(id)).toHaveLength(1);
    resetCoreTables();
    bring(`${key}:${BOB.phones![0]}`);
    expect(people()).toEqual([line(BOB)]);
  });

  it("a plain number stays the main one", () => {
    bring("item1.TEL:+1 202-555-0123", `TEL:${BOB.phones![0]}`);
    expect(listContacts({}).data).toMatchObject([{ phone: BOB.phones![0] }]);
    expect(people()).toEqual([line({ ...BOB, phones: [BOB.phones![0]!, "+1 202-555-0123"] })]);
  });

  it("is also read on a card with an email address", () => {
    bring("EMAIL:bob@example.com", `item1.TEL:${BOB.phones![0]}`);
    expect(listContacts({}).data).toMatchObject([{ email: "bob@example.com", phone: BOB.phones![0] }]);
  });
});

it("a card with an email address or an id of its own is recognized as before", () => {
  const rows = parseTakeoutContactsText(
    ["BEGIN:VCARD", "UID:abc", "FN:Ada", "TEL:+1 202-555-0116", "END:VCARD", "BEGIN:VCARD", "FN:Ben", "EMAIL:Ben@example.com", "END:VCARD"].join("\n"),
    "contacts.vcf",
  );
  expect(rows.map((row) => [row.resourceId, row.match])).toEqual([
    ["takeout:abc", undefined],
    ["takeout:ben@example.com", undefined],
  ]);
});

it("a card's own id that reads like an old place is not used", () => {
  const { id } = createContact({ name: BOB.name, phone: BOB.phones![0] });
  createIdentity({ contactId: id, platform: "gmail", platformUserId: "takeout:unknown-1", platformHandle: BOB.name });
  const card = `BEGIN:VCARD\nUID:unknown-1\nFN:${CAROL.name}\nTEL:${CAROL.phones![0]}\nEND:VCARD`;
  expect(importTakeoutContacts(parseTakeoutContactsText(card, "c.vcf"))).toMatchObject({ added: 1, updated: 0 });
  expect(people()).toEqual([line(BOB), line(CAROL)]);
});
