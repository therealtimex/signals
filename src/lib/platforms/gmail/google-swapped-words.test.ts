import { beforeEach, describe, expect, it, vi } from "vitest";
import { createContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { listIdentitiesByContact } from "@/lib/db/queries/identities";
import { googleWays, resetGoogleTables, type GoogleCard } from "@/test/google-cards";
import { allNames, describeLongNames, wholeState, type Incoming } from "@/test/shared-address";
import { describeSwappedWords } from "@/test/swapped-words";

const google = vi.hoisted(() => ({ people: [] as unknown[] }));
vi.mock("@/lib/platforms/gmail/client", () => ({
  getGoogleContacts: vi.fn(async () => ({ connections: google.people })),
}));

for (const [place, { way, bring }] of googleWays(google).entries()) {
  const bringPeople = (...people: Incoming[]) =>
    bring(...people.map(({ name, given, family, email, company, account }) => ({ shown: name, given, family, emails: [email], company, id: account })));
  describeSwappedWords(way, { reset: resetGoogleTables, sends: { shown: true, parts: true }, share: { place, of: 4 }, bring: bringPeople });
  describeLongNames(way, bringPeople, resetGoogleTables);
}

const card = (given: string, extra: Partial<GoogleCard> = {}): GoogleCard => ({
  shown: `Nguyễn ${given}`,
  given,
  family: "Nguyễn",
  emails: ["home@family.example"],
  company: `Company of ${given}`,
  id: given,
  ...extra,
});
const [HA_ANH, ANH_HA] = [card("Hà Anh"), card("Anh Hà")];

describe.each(googleWays(google).filter(({ hasOwnId }) => hasOwnId))("$way: a name that Google corrects", ({ bring }) => {
  it.each(["Nguyễn Hà Anh", "Hà Anh Nguyễn"])("Hà Anh becomes Anh Hà, also on a contact typed as %s", async (typed) => {
    resetGoogleTables();
    const { id } = createContact({ name: typed, email: "home@family.example" });
    await bring(HA_ANH);
    expect(getContactById(id)).toMatchObject({ name: typed, firstName: "Hà Anh", lastName: "Nguyễn" });
    await bring({ ...ANH_HA, id: HA_ANH.id });
    expect(getContactById(id)).toMatchObject({ name: "Nguyễn Anh Hà", firstName: "Anh Hà", lastName: "Nguyễn" });
    expect(allNames()).toEqual(["Nguyễn Anh Hà"]);
  });
});

/** Version 0.2.44 put the card of Nguyễn Anh Hà on the contact Nguyễn Hà Anh. */
describe.each(googleWays(google))("$way: a card that is on a contact with its words in another order", ({ bring }) => {
  let id = "";
  beforeEach(async () => {
    resetGoogleTables();
    await bring(ANH_HA);
    id = listContacts({}).data[0]!.id;
    updateContact(id, { firstName: "Hà Anh", lastName: "Nguyễn" });
    updateContact(id, { name: "Nguyễn Hà Anh" });
  });

  it("stays there and renames nobody", async () => {
    await bring(ANH_HA);
    const before = wholeState(id);
    for (let round = 1; round <= 2; round++) {
      expect(await bring(ANH_HA)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(wholeState(id)).toEqual(before);
      expect(allNames()).toEqual(["Nguyễn Hà Anh"]);
    }
  });

  it.each([
    ["last", [ANH_HA, HA_ANH]],
    ["first", [HA_ANH, ANH_HA]],
  ])("stays there next to the card of the person herself, which comes %s", async (_place, cards) => {
    for (let round = 1; round <= 3; round++) {
      expect(await bring(...cards)).toEqual({ added: 0, updated: 2, skipped: 0, errors: [] });
      expect(allNames()).toEqual(["Nguyễn Hà Anh"]);
      expect(listIdentitiesByContact(id).length).toBeGreaterThan(0);
    }
  });

  it("is somebody else's once it gets another name", async () => {
    await bring(card("Bảo Châu", { id: ANH_HA.id }));
    expect(allNames()).toEqual(["Nguyễn Bảo Châu", "Nguyễn Hà Anh"]);
  });
});

/** Google splits a Vietnamese name at its last space and shows the last word first: Trần Ngọc Mai is Mai, Trần Ngọc there. */
const SPLIT_BY_GOOGLE = [
  ["Trần", "Ngọc", "Mai"],
  ["Lê", "Kim", "Yến"],
  ["Phạm", "Hồng", "Hà"],
  ["Đỗ", "Văn", "Khoa"],
  ["Phan", "Thu Bảo", "Vy"],
].flatMap(([family, middle, given]) =>
  [
    { typed: `${family} ${middle} ${given}`, firstName: undefined, lastName: undefined },
    { typed: `${family} ${middle} ${given}`, firstName: `${middle} ${given}`, lastName: family },
    { typed: `${family} ${middle} ${given}`, firstName: given, lastName: family },
    { typed: `${family} ${middle} ${given}`, firstName: `${family} ${middle}`, lastName: given },
    { typed: `${family}, ${middle} ${given}`, firstName: `${middle} ${given}`, lastName: family },
    { typed: `${middle} ${given} ${family}`, firstName: `${middle} ${given}`, lastName: family },
  ].map((stored) => ({ ...stored, family: family!, middle: middle!, given: given! })),
);

/** With the same whole first name a card fits next to another last name. Kim and Hồng can be family names, so Kim Yến Huỳnh is somebody else. */
const WITH_WHOLE_FIRST_NAME = SPLIT_BY_GOOGLE.filter(({ firstName, middle, given }) => firstName === `${middle} ${given}` && !["Kim", "Hồng"].includes(middle));

describe.each(googleWays(google))("$way: a name typed in Signals that Google splits in another place", ({ bring, hasOwnId }) => {
  const HOME = "home@family.example";
  const cardOf = (given: string, family: string): GoogleCard => ({ shown: `${given} ${family}`, given, family, emails: [HOME], id: "one" });
  const add = ({ typed, firstName, lastName }: (typeof SPLIT_BY_GOOGLE)[number]) => {
    resetGoogleTables();
    return createContact({ name: typed, firstName, lastName, email: HOME }).id;
  };
  /** The card goes to the only contact, also the second time and with another id, and leaves it with this name. */
  async function gives(id: string, card: GoogleCard, name: string, firstName = card.given, lastName = card.family): Promise<void> {
    for (const cardId of ["one", "one", "two", "one"]) {
      expect(await bring({ ...card, id: cardId })).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(getContactById(id)).toMatchObject({ name, firstName, lastName });
      expect(allNames()).toEqual([name]);
    }
  }

  it.each(SPLIT_BY_GOOGLE)("$typed with $firstName and $lastName stays", async (stored) => {
    const { typed, firstName, lastName, family, middle, given } = stored;
    await gives(add(stored), cardOf(given, `${family} ${middle}`), typed, firstName, lastName);
  });

  it.each(SPLIT_BY_GOOGLE.filter(({ typed, lastName, family }) => lastName === family && typed.startsWith(family)))(
    "$typed with $firstName and $lastName stays, also when Google splits it at the first space",
    async (stored) => {
      const { typed, firstName, lastName, family, middle, given } = stored;
      const [first, ...rest] = `${middle} ${given} ${family}`.split(" ");
      await gives(add(stored), cardOf(first!, rest.join(" ")), typed, firstName, lastName);
    },
  );

  it.each(WITH_WHOLE_FIRST_NAME)("$typed with $firstName and $lastName takes a new last name", async (stored) => {
    const { middle, given } = stored;
    const married = cardOf(`${middle} ${given}`, "Huỳnh");
    await gives(add(stored), married, married.shown!);
  });

  it.runIf(hasOwnId).each(SPLIT_BY_GOOGLE.filter(({ typed, family }) => typed.startsWith(family)))(
    "$typed with $firstName and $lastName still takes a new last name after it stayed",
    async (stored) => {
      const { typed, firstName, lastName, family, middle, given } = stored;
      const id = add(stored);
      await gives(id, cardOf(given, `${family} ${middle}`), typed, firstName, lastName);
      const married = { ...cardOf(given, `Huỳnh ${middle}`), id: "one" };
      for (let round = 1; round <= 2; round++) {
        expect(await bring(married)).toMatchObject({ added: 0, updated: 1 });
        expect(getContactById(id)).toMatchObject({ name: married.shown, firstName: married.given, lastName: married.family });
      }
      expect(allNames()).toEqual([married.shown]);
    },
  );

  it.runIf(hasOwnId).each(SPLIT_BY_GOOGLE.filter(({ firstName }) => !firstName))("$typed, typed as one name, takes a later correction of the first and last name in Google", async (stored) => {
    const { typed, family, middle, given } = stored;
    const id = add(stored);
    await gives(id, cardOf(given, `${family} ${middle}`), typed);
    const corrected = { ...cardOf(`${middle} ${given}`, family), id: "one" };
    expect(await bring(corrected)).toMatchObject({ added: 0, updated: 1 });
    expect(getContactById(id)).toMatchObject({ firstName: corrected.given, lastName: family });
    expect(allNames()).toHaveLength(1);
  });

  it.runIf(hasOwnId)("Văn Khoa Đỗ still takes a new name in Google after it stayed", async () => {
    const id = add({ typed: "Văn Khoa Đỗ", firstName: "Văn Khoa", lastName: "Đỗ", family: "Đỗ", middle: "Văn", given: "Khoa" });
    await gives(id, cardOf("Khoa", "Đỗ Văn"), "Văn Khoa Đỗ", "Văn Khoa", "Đỗ");
    expect(await bring({ ...cardOf("Khoa", "Huỳnh"), id: "one" })).toMatchObject({ added: 0, updated: 1 });
    expect(allNames()).toEqual(["Khoa Huỳnh"]);
  });
});
