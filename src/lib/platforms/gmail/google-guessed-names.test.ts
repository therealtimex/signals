import { beforeEach, describe, expect, it, vi } from "vitest";
import { createContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { mapXUserToContact } from "@/lib/platforms/x/mappers";
import { googleWays, resetGoogleTables, type GoogleCard } from "@/test/google-cards";

const google = vi.hoisted(() => ({ people: [] as unknown[] }));
vi.mock("@/lib/platforms/gmail/client", () => ({
  getGoogleContacts: vi.fn(async () => ({ connections: google.people })),
}));

const HOME = "home@example.com";
type Names = Pick<GoogleCard, "shown" | "given" | "family">;
const card = (names: Names): GoogleCard => ({ ...names, emails: [HOME], id: "x" });

/** The rows of the issue: the name typed as one, what the card had, what is new, the correct name. */
const ROWS: [name: string, had: Names, has: Names, correct: string][] = [
  ["Nguyễn Văn Đức", { given: "Đức" }, { given: "Dũng" }, "Nguyễn Văn Dũng"],
  ["Nguyễn Văn Đức", { family: "Nguyễn" }, { family: "Trần" }, "Trần Văn Đức"],
  ["王 伟", { given: "伟" }, { given: "芳" }, "王 芳"],
  ["王 伟", { family: "王" }, { family: "李" }, "李 伟"],
  ["김 민준", { given: "민준" }, { given: "서준" }, "김 서준"],
];

/** How a contact with only a full name came to Signals. All of them store the same guessed parts. */
const SOURCES: [source: string, add: (name: string) => string][] = [
  ["typed or added by an agent", (name) => createContact({ name, email: HOME }).id],
  ["split by an earlier version", (name) => {
    const at = name.indexOf(" ");
    return createContact({ name, firstName: name.slice(0, at), lastName: name.slice(at + 1), email: HOME }).id;
  }],
  ["from X", (name) => createContact({ ...mapXUserToContact({ id: "1", name, username: "x" }), email: HOME }).id],
];

const nameOf = (id: string) => getContactById(id)!.name;

beforeEach(resetGoogleTables);

describe.each(googleWays(google))("$way: a full name that Signals split by a guess", ({ bring, hasOwnId }) => {
  describe.each(SOURCES)("%s", (_source, add) => {
    it.each(ROWS)("%s: a card with only a new name never makes a mix", async (name, _had, has, correct) => {
      const id = add(name);
      const before = getContactById(id)!;
      for (let round = 1; round <= 2; round++) {
        expect((await bring(card(has))).errors).toEqual([]);
        expect([name, correct]).toContain(nameOf(id));
      }
      // Without a sign which part it is, nothing of the name changes.
      expect(getContactById(id)).toMatchObject({ name, firstName: before.firstName, lastName: before.lastName });
    });

    it.each(ROWS)("%s: a card that had the old name before replaces that part", async (name, had, has, correct) => {
      const id = add(name);
      await bring(card(had));
      expect(nameOf(id)).toBe(name);
      for (let round = 1; round <= 2; round++) {
        await bring(card(has));
        // Another name is another person, unless the card has an id of its own and is known to be the same.
        expect(nameOf(id)).toBe(hasOwnId ? correct : name);
        expect(listContacts({}).data).toHaveLength(hasOwnId ? 1 : 2);
      }
    });

    it.each(ROWS)("%s: a card without a change leaves it as it is", async (name, had) => {
      const id = add(name);
      for (let round = 1; round <= 3; round++) {
        expect(await bring(card(had))).toMatchObject({ added: 0, updated: 1, errors: [] });
        expect(nameOf(id)).toBe(name);
      }
    });

    it.each([
      ["王 伟", "伟", "王"],
      ["김 민준", "민준", "김"],
      ["Đỗ Hà", "Hà", "Đỗ"],
      ["Nguyễn Văn Đức", "Đức", "Nguyễn"],
      ["John Smith", "John", "Smith"],
    ])("%s: a card with the first name %s and the last name %s leaves it as it is, however Google shows it", async (name, given, family) => {
      for (const shown of [undefined, `${given} ${family}`, `${family} ${given}`, `${family}, ${given}`]) {
        resetGoogleTables();
        const id = add(name);
        for (let round = 1; round <= 3; round++) {
          expect(await bring(card({ shown, given, family }))).toMatchObject({ added: 0, updated: 1, errors: [] });
          expect(getContactById(id), String(shown)).toMatchObject({ name, firstName: given, lastName: family });
        }
      }
    });

    it("John Smith with the new first name Jon becomes Jon Smith", async () => {
      const id = add("John Smith");
      for (let round = 1; round <= 2; round++) {
        expect(await bring(card({ given: "Jon" }))).toMatchObject({ added: 0, updated: 1, errors: [] });
        expect(getContactById(id)).toMatchObject({ name: "Jon Smith", firstName: "Jon", lastName: "Smith" });
      }
    });

    it("王小伟 Jr. and two cards: nothing is lost", async () => {
      const id = add("王小伟 Jr.");
      await bring(card({ shown: "伟", given: "伟" }));
      expect(nameOf(id)).toBe("王小伟 Jr.");
      await bring(card({ shown: "王, 伟", given: "伟", family: "王" }));
      expect(nameOf(id)).toBe("王小伟 Jr.");
      expect(listContacts({}).data).toHaveLength(1);
    });
  });

  it.each([
    [{ shown: "Smith John", given: "Smith", family: "John" }, { shown: "John Smith", given: "John", family: "Smith" }],
    [{ given: "Smith", family: "John" }, { given: "John", family: "Smith" }],
    [{ shown: "Rossi Anna Maria", given: "Rossi", family: "Anna Maria" }, { shown: "Anna Maria Rossi", given: "Anna Maria", family: "Rossi" }],
  ])("a card with first and last name the wrong way round that was corrected in Google: %o", async (wrong, right) => {
    await bring(card(wrong));
    for (let round = 1; round <= 2; round++) {
      expect(await bring(card(right))).toMatchObject({ added: 0, updated: 1, errors: [] });
      expect(listContacts({}).data).toMatchObject([
        { name: `${right.given} ${right.family}`, firstName: right.given, lastName: right.family },
      ]);
    }
  });

  it("a full name typed again in Signals after such a correction stays", async () => {
    const [wrong, right] = [{ given: "Smith", family: "John" }, { given: "John", family: "Smith" }];
    await bring(card(wrong));
    await bring(card(right));
    const { id } = listContacts({}).data[0]!;
    updateContact(id, { firstName: "Smith", lastName: "John" });
    for (let round = 1; round <= 2; round++) {
      await bring(card(right));
      expect(getContactById(id)).toMatchObject({ name: "Smith John", firstName: "John", lastName: "Smith" });
    }
  });

  it("a card that was corrected, changed back and corrected again: the full name follows each time", async () => {
    for (const [given, family] of [["Smith", "John"], ["John", "Smith"], ["Smith", "John"], ["John", "Smith"]] as const) {
      await bring(card({ given, family }));
      expect(listContacts({}).data).toMatchObject([{ name: `${given} ${family}`, firstName: given, lastName: family }]);
    }
  });

  it.runIf(hasOwnId)("names entered separately are never swapped", async () => {
    const { id } = createContact({ name: "Nguyễn Văn Đức", firstName: "Đức", lastName: "Nguyễn", email: HOME });
    await bring(card({ family: "Nguyễn" }));
    await bring(card({ family: "Trần" }));
    expect(getContactById(id)).toMatchObject({ name: "Trần Văn Đức", firstName: "Đức", lastName: "Trần" });

    updateContact(id, { firstName: "Kim", lastName: "Hill" });
    await bring(card({ family: "Hill" }));
    await bring(card({ family: "King" }));
    // "Kim Hill" could be a guess, so the first name must at least never be taken for the last one.
    expect(["Kim Hill", "Kim King"]).toContain(nameOf(id));
  });
});
