import { beforeEach, expect, it, vi } from "vitest";
import type { ContactWriteInput } from "@/lib/db/queries/contacts";
import { updateKnownContact } from "@/lib/platforms/gmail/update-known-contact";

/** The one stored contact. Without a database, so that thousands of names can be tried. */
const stored = vi.hoisted(() => ({ name: "", firstName: "" as string | null, lastName: "" as string | null }));
vi.mock("@/lib/db/client", () => ({ db: { transaction: (run: () => void) => run() } }));
vi.mock("@/lib/db/queries/contacts", () => ({
  getContactById: () => ({ ...stored }),
  updateContact: (_id: string, data: Partial<typeof stored>) => {
    for (const key of ["firstName", "lastName", "name"] as const) if (data[key] !== undefined) stored[key] = data[key]!;
    if (data.firstName !== undefined || data.lastName !== undefined) stored.name = `${stored.firstName} ${stored.lastName}`;
  },
}));

function nameAfter(known: typeof stored, card: Pick<ContactWriteInput, "name" | "firstName" | "lastName">): string {
  Object.assign(stored, known);
  updateKnownContact("contact", card as ContactWriteInput);
  return stored.name;
}

/** Short names that are inside each other, also with and without an accent. */
const NAMES = ["Li", "Lin", "An", "Ann", "Anna", "Jo", "Joan", "Đo", "Do"];
const others = (...used: string[]) => NAMES.filter((name) => !used.includes(name));

beforeEach(() => {
  Object.assign(stored, { name: "", firstName: null, lastName: null });
});

it("a shown name that isn't both parts replaces only what changed, for every pair of short names", () => {
  const forms: [form: (first: string, last: string) => string, sameTwice: boolean][] = [
    [(first, last) => `${first} ${last} Jr.`, true],
    [(first, last) => `Dr. ${first} Q. ${last}`, true],
    // With the family name first, two equal names can't be told apart.
    [(first, last) => `${last}, ${first} Jr.`, false],
  ];
  const wrong: string[] = [];
  let tried = 0;
  for (const first of NAMES) for (const last of NAMES) for (const newFirst of NAMES) for (const newLast of NAMES) {
    // One name, or both without a space, is not both parts. "Ann" is also An and Nn written together.
    const shownNames = [newFirst, newLast, newFirst + newLast, newLast + newFirst, others(newFirst, newLast)[0]!];
    for (const [form, sameTwice] of forms) {
      if (first === last && !sameTwice) continue;
      for (const shown of shownNames) {
        const name = nameAfter({ name: form(first, last), firstName: first, lastName: last }, { name: shown, firstName: newFirst, lastName: newLast });
        tried++;
        if (name !== form(newFirst, newLast)) wrong.push(`${form(first, last)} + ${shown} (${newFirst}, ${newLast}) = ${name}`);
      }
    }
  }
  expect(tried).toBeGreaterThan(90_000);
  expect(wrong.slice(0, 20), `${wrong.length} of ${tried}`).toEqual([]);
});

it("a shown name with both parts in words of their own arrives as it is, for every pair of short names", () => {
  for (const first of NAMES) for (const last of NAMES) {
    for (const shown of [`${first} ${last}`, `${last}, ${first}`, `Dr. ${first} (Q) ${last}`]) {
      expect(nameAfter({ name: "Eve Moss Jr.", firstName: "Eve", lastName: "Moss" }, { name: shown, firstName: first, lastName: last })).toBe(shown);
    }
  }
});

it.each([
  // Stored name, first, last; what the card shows, first, last; the full name afterwards.
  ["Mary Ann Lee", "Mary Ann", "Lee", "Mia", "Mary Ann", "Ann", "Mary Ann Ann"],
  ["Mary Ann Lee", "Mary Ann", "Lee", "Mia", "Mary", "Lee", "Mary Ann Lee"],
  ["Ann Smith-Jones Jr.", "Ann", "Smith-Jones", "Annie", "Ann", "Smith", "Ann Smith-Jones Jr."],
  ["Ann Smith-Jones Jr.", "Ann", "Smith-Jones", "Annie", "Ann", "King", "Ann King Jr."],
  // Li, Wu and Chen: the new first name is the old last name.
  ["Li Wu Jr.", "Li", "Wu", "Zed", "Wu", "Chen", "Wu Chen Jr."],
  // Nothing on the card contradicts the stored name.
  ["John Smith Jr.", "John", "Smith Jr.", "John Smith", "John", "Smith", "John Smith Jr."],
  ["Mary Ann Lee Jr.", "Mary", "Ann Lee Jr.", "Mary Ann Lee", "Mary Ann", "Lee", "Mary Ann Lee Jr."],
  ["Mary Ann Lee Jr.", "Mary", "Ann Lee Jr.", "Mia", "Mary Ann", "Lee", "Mary Ann Lee Jr."],
  ["Mary Ann Lee Jr.", "Mary", "Ann Lee Jr.", "Mary Ann King", "Mary Ann", "King", "Mary Ann King"],
  ["Mary Ann Lee Jr.", "Mary", "Ann Lee Jr.", "Mary Ann", "Mary Ann", undefined, "Mary Ann Lee Jr."],
  ["John Smith Jr.", null, null, "John Smith", "John", "Smith", "John Smith Jr."],
  ["Li Wu", null, null, "Li, Li", "Li", "Li", "Li, Li"],
  ["李伟明", "伟明", "李", "李伟", "伟", "李", "李伟明"],
  ["李伟明", "李伟明", null, "伟明", "伟明", undefined, "李伟明"],
  ["王小伟", "王小伟", null, "王伟", "伟", "王", "王小伟"],
  ["王伟", "王伟", null, "小王", "伟", "王", "王伟"],
  ["김철수", "김철수", null, "철수", "철수", "김", "김철수"],
  ["李 伟明 Sr.", "李", "伟明 Sr.", "Zed", "李", "伟", "李 伟明 Sr."],
  ["Ann", "Ann", null, "Annie", "Ann", "Ann", "Ann Ann"],
  ["John Smith", null, null, "Dr. John Smith", "John", "Smith", "Dr. John Smith"],
  ["Lin Hill", null, null, "Li Hill", "Li", "Hill", "Li Hill"],
  ["Smith, John Jr.", "John", "Smith", "Johnny", "John", "King", "King, John Jr."],
  ["James", "James", "James", "Jim", "James", "King", "James King"],
  ["James Jr.", "James", "James", "Jim", "John", "James", "James Jr."],
  ["Smith", null, "Smith", "Johnny", "John", "Smyth", "John Smyth"],
  ["Maria Rossi Bianchi", "Maria", "Bianchi", "Mia", "Maria", "Rossi", "Maria Rossi Bianchi"],
  ["John - Smith", "John", "Smith", "Johnny", "Jack", "Smith", "Jack - Smith"],
  // One word never counts for both parts: "Lin" has the letters of "Li", but not Li's name.
  ["Li Wu Jr.", "Li", "Wu", "Lin", "Li", "Lin", "Li Lin Jr."],
  ["Li Wu Jr.", "Li", "Wu", "Chen", "Li", "Chen", "Li Chen Jr."],
  ["Li Wu Jr.", "Li", "Wu", "Li", "Li", "Li", "Li Li Jr."],
  ["Li Wu Jr.", "Li", "Wu", "Lin, Li", "Li", "Lin", "Lin, Li"],
  ["Jo Hill Jr.", "Jo", "Hill", "Joan", "Joan", "Jo", "Joan Jo Jr."],
  ["Đỗ Hà Jr.", "Đỗ", "Hà", "Đỗ", "Đỗ", "Đ", "Đỗ Đ Jr."],
  ["Maria Anna Rossi", "Maria", "Rossi", "Mia R.", "Mary", "Rossi", "Mary Anna Rossi"],
  ["Maria Anna Rossi", "Maria", "Rossi", "Mia", "Mary", "Bianchi", "Mary Anna Bianchi"],
  ["伟 李", "伟", "李", "王伟", "伟", "王", "王伟"],
  ["伟 李", "伟", "李", "王小伟", "伟", "王", "王小伟"],
  // Only a first name on the card.
  ["John Smith Jr.", "John", "Smith", "Johnny", "Johnny", undefined, "Johnny Smith Jr."],
  ["Maria Anna Rossi", "Maria", "Rossi", "Mary", "Mary", undefined, "Mary Anna Rossi"],
  // The old part isn't a word of the full name.
  ["Johnny Smith Jr.", "John", "Smith", "Jack", "Jack", undefined, "Johnny Smith Jr."],
  ["王伟", "伟", "王", "偉", "偉", undefined, "王伟"],
  ["Dr. Strange", null, null, "Stephen", "Stephen", undefined, "Dr. Strange"],
])("%s (%s, %s) and a card %s (%s, %s) give %s", (name, firstName, lastName, shown, first, last, expected) => {
  expect(nameAfter({ name, firstName, lastName }, { name: shown, firstName: first, lastName: last })).toBe(expected);
});
