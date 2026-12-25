import { describe, expect, it } from "vitest";
import { FAMILY_NAMES_IN_FRONT, isSameName, isSameWord, namesFit, VIETNAMESE_FAMILY_NAMES, type PersonName } from "@/lib/platforms/gmail/same-person";

type Person = { given: string; family: string; middle?: string; familyFirst?: boolean };

/** People with clearly different given names, some with the same family name, also family name first. */
const PEOPLE: Person[] = [
  { given: "Alice", family: "Hill", middle: "Jane" },
  { given: "Bob", family: "Hill", middle: "Lee" },
  { given: "Paul", family: "Hill" },
  { given: "Paula", family: "Hill" },
  { given: "An", family: "Hill" },
  { given: "Anh", family: "Hill" },
  { given: "Đức", family: "Nguyễn", middle: "Văn", familyFirst: true },
  { given: "Dũng", family: "Nguyễn", middle: "Văn", familyFirst: true },
  { given: "Hà", family: "Nguyễn", middle: "Thị", familyFirst: true },
  { given: "Hạ", family: "Nguyễn", middle: "Thị", familyFirst: true },
  { given: "伟", family: "王", familyFirst: true },
  { given: "芳", family: "王", familyFirst: true },
  { given: "민준", family: "김", familyFirst: true },
  { given: "서준", family: "김", familyFirst: true },
];

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D");
const isLatin = (text: string) => /^[\p{Script=Latin}\p{M} ]+$/u.test(text);
const typed = (name: string): PersonName => {
  const at = name.indexOf(" ");
  return at < 0 ? { name, firstName: name, lastName: "" } : { name, firstName: name.slice(0, at), lastName: name.slice(at + 1) };
};

/** How the contact can be stored. */
function storedForms({ given, family, middle = "", familyFirst }: Person): PersonName[] {
  const full = (familyFirst ? [family, middle, given] : [given, middle, family]).filter(Boolean).join(" ");
  const short = familyFirst ? `${family} ${given}` : `${given} ${family}`;
  const forms = [
    typed(full),
    typed(short),
    { name: full, firstName: given, lastName: family },
    { name: `${given} ${family}`, firstName: given, lastName: family },
    { name: `${family}, ${given}`, firstName: given, lastName: family },
    typed(isLatin(full) ? full.toUpperCase() : full),
    ...(isLatin(full) ? [typed(`${full} Jr.`), typed(`Dr. ${full}`)] : [typed(`${family}${given}`)]),
  ];
  return forms;
}

/** How Google can show the same person. */
function cardForms(person: Person): PersonName[] {
  const { given, family, middle = "", familyFirst } = person;
  const full = (familyFirst ? [family, middle, given] : [given, middle, family]).filter(Boolean).join(" ");
  return [
    { name: `${given} ${family}`, firstName: given, lastName: family },
    { name: full, firstName: given, lastName: family },
    { name: `${family}, ${given}`, firstName: given, lastName: family },
    { firstName: given, lastName: family },
    { name: given, firstName: given },
    { name: full },
    // The shown name can leave out the part that tells people apart.
    { name: family, firstName: given, lastName: family },
    // Google split a name with the family name in front at its last space.
    ...(familyFirst ? [{ name: full, firstName: [family, middle].filter(Boolean).join(" "), lastName: given }] : []),
  ];
}

const show = (name: PersonName) => `${name.name} (${name.firstName ?? "-"}, ${name.lastName ?? "-"})`;

describe("which card fits which contact, for every pair of people and every way to write them", () => {
  it("a card always fits its own person", () => {
    const wrong: string[] = [];
    let tried = 0;
    for (const person of PEOPLE) for (const stored of storedForms(person)) for (const card of cardForms(person)) {
      tried++;
      if (!namesFit(card, stored)) wrong.push(`${show(card)} and ${show(stored)}`);
    }
    expect(tried).toBeGreaterThan(700);
    expect(wrong.slice(0, 20), `${wrong.length} of ${tried}`).toEqual([]);
  });

  it.each(PEOPLE)("a card of $given $family never fits somebody else", (person) => {
    const wrong: string[] = [];
    let tried = 0;
    for (const other of PEOPLE) {
      if (person === other) continue;
      for (const stored of storedForms(other)) for (const card of cardForms(person)) {
        tried++;
        if (namesFit(card, stored)) wrong.push(`${show(card)} and ${show(stored)}`);
      }
    }
    expect(tried).toBeGreaterThan(600);
    expect(wrong.slice(0, 20), `${wrong.length} of ${tried}`).toEqual([]);
  });

  it("missing accents don't matter, on either side", () => {
    for (const person of PEOPLE.filter(({ given }) => isLatin(given) && plain(given) !== given)) {
      const without = { ...person, given: plain(person.given), family: plain(person.family), middle: plain(person.middle ?? "") };
      for (const stored of storedForms(without)) for (const card of cardForms(person)) expect(namesFit(card, stored), `${show(card)} and ${show(stored)}`).toBe(true);
      for (const stored of storedForms(person)) for (const card of cardForms(without)) expect(namesFit(card, stored), `${show(card)} and ${show(stored)}`).toBe(true);
    }
  });
});

const card = (firstName?: string, lastName?: string, name?: string): PersonName => ({
  name: name ?? [firstName, lastName].filter(Boolean).join(" "),
  firstName,
  lastName,
});

it.each([
  ["another family name", card("Alice", "King"), typed("Alice Hill")],
  ["another family name, with a middle name", card("Alice", "King"), typed("Alice Jane Hill")],
  ["an initial", card("J.", "Hill"), typed("Jane Hill")],
  ["a middle initial", card("Bob", "Hill", "Bob J. Hill"), typed("Bob Hill")],
  ["another spelling", card("Jon"), typed("John Smith")],
  ["another spelling of both", card("Sarah", "Smith"), typed("Sara King")],
  ["written together", card("MaryAnn", "Lee"), typed("Mary Ann Lee")],
  ["an apostrophe", card("Pat", "O'Brien"), typed("Pat OBrien")],
  ["a double name after a marriage", card("Ann", "Smith-Jones"), typed("Ann Smith")],
  ["no name on the card", { name: "home@example.com" }, typed("Alice Hill")],
  ["Google has no name", { name: "Unknown" }, typed("Alice Hill")],
  ["the address as the contact's name", card("Alice", "Hill"), typed("home@example.com")],
  ["only a family name on the card", card(undefined, "Nguyễn"), typed("Nguyễn Văn Đức")],
  ["only a family name in the contact", card("Bob", "Hill"), { name: "Hill", lastName: "Hill" }],
  ["only a first name on the card", card("Ada"), typed("Ada Lovelace")],
  ["only a first name in the contact", card("Ada", "Lovelace"), typed("Ada")],
  ["only a Vietnamese first name", card("Đức"), typed("Nguyễn Văn Đức")],
  ["a Vietnamese first name of two words", card("Hà Anh", "Nguyễn"), typed("Nguyễn Hà Anh")],
  ["Google's split at the last space", card("Nguyễn Văn", "Đức"), { name: "Nguyễn Văn Đức", firstName: "Đức", lastName: "Nguyễn" }],
  ["a middle name more", card("Mary", "Lee"), typed("Mary Ann Lee")],
  ["the family name in front without a comma", card("Bob", "Hill"), typed("Hill Bob")],
  ["the same with a family name of two words", card("Alice", "van Berg"), typed("van Berg Alice Ruth")],
  ["the same with a middle name more", card("Bob", "Hill"), typed("Hill Bob Andrew")],
  ["an initial Đ and no accents", card("Đ.", "Nguyen"), typed("Nguyen Duc")],
  ["an initial D and an accent", card("D.", "Nguyen"), typed("Nguyễn Đức")],
  ["a family name of two words, with a comma", { name: "Smith-Jones, Bob A." }, typed("Bob A. Smith-Jones")],
  ["a nickname with the first name behind it", card("Robert", "Hill", "Bob"), typed("Bob Hill")],
  ["an initial, in another order", card("J.", "Hill"), typed("Hill, Jane")],
  ["an initial, in another order without a comma", { name: "Hill J." }, typed("Jane Hill")],
  ["an initial and a middle name more", card("J.", "Hill"), typed("Jane Ann Hill")],
  ["an initial and the only name that is known", { name: "J. Hill" }, typed("Jane")],
  ["a middle initial and the middle name", { name: "Mary A. Lee" }, typed("Mary Ann Lee")],
  ["a middle initial, with the family name in front", { name: "Lee, Mary A." }, typed("Mary Ann Lee")],
  ["a middle initial and two middle names", { name: "Mary A. Lee" }, typed("Mary Ann Jo Lee")],
  ["two initials", { name: "J. P. Hill" }, typed("John Paul Hill")],
  ["an initial of a Vietnamese given name", card("Đ", "Nguyễn"), typed("Nguyễn Đức")],
  ["the same, entered separately", card("D", "Nguyen"), { name: "Nguyễn Văn Đức", firstName: "Đức", lastName: "Nguyễn" }],
  ["an initial of a Vietnamese middle name", { name: "Duc V. Nguyen" }, typed("Nguyễn Văn Đức")],
  ["the shown name has only an initial of the first name", card("Bob", "Hill", "B. Hill"), typed("Bob Hill")],
  ["only the full name was corrected, and the card has a middle name more", card("Alice", "Hill", "Alice Jane Hill"), { name: "Alice Hill", firstName: "Bob", lastName: "Hill" }],
  ["the same words with an initial that can be several names", card("Trần Thị", "B"), typed("Tran Thi B")],
  ["a Western middle name more, with a family name that is usual in Vietnam too", card("Mary Ann", "Lee"), card("Mary", "Lee")],
  ["an initial for the second word of a Vietnamese first name", card("Anh T.", "Nguyễn"), card("Anh", "Nguyễn")],
  ["a middle name behind a Vietnamese first name, typed as one", card("Đức", "Nguyễn"), typed("Đức Văn Nguyễn")],
  ["a first name that is a Vietnamese family name too", card("Hoàng", "Nguyễn"), typed("Nguyễn Hoàng")],
  ["three words with the family name behind, both typed as one", { name: "Hà Anh Nguyễn" }, typed("Nguyễn Hà Anh")],
  ["the same with a comma", { name: "Nguyễn, Hà Anh" }, typed("Hà Anh Nguyễn")],
  ["the same without accents", { name: "Ha Anh Nguyen" }, typed("Nguyễn Hà Anh")],
  ["Văn stays in the middle", { name: "Đức Văn Nguyễn" }, typed("Nguyễn Văn Đức")],
  ["a family name of two words that moved", card("Maria", "van Berg", "Maria van Berg"), typed("van Berg Maria")],
])("fits: %s", (_what, theCard, contact) => {
  expect(namesFit(theCard, contact)).toBe(true);
});

it.each([
  ["a short form", card("Robert", "Hill"), typed("Bob Hill")],
  ["the middle name of the contact", card("Robert", "Hill"), { name: "John Robert Hill", firstName: "John", lastName: "Hill" }],
  ["the second of two first names", card("Robert", "Hill"), { name: "John Robert Hill", firstName: "John Robert", lastName: "Hill" }],
  ["the second word of a typed name", card("Robert", "Hill"), typed("John Robert Hill")],
  ["the same with only the shown name", { name: "Robert Hill" }, typed("John Robert Hill")],
  ["the middle name of the card", card("John Robert", "Hill"), typed("Robert Hill")],
  ["the first name is the other's middle name, both ways", card("Robert", "Hill", "Robert Alice Hill"), { name: "Alice Robert Hill", firstName: "Alice", lastName: "Hill" }],
  ["a Vietnamese middle name", card("Hà", "Nguyễn"), { name: "Nguyễn Hà Anh", firstName: "Anh", lastName: "Nguyễn" }],
  ["the same, typed", card("Hà", "Nguyễn"), typed("Nguyễn Hà Anh")],
  ["the same with the family name in front", card("Hà", "Nguyễn", "Nguyễn Hà"), typed("Nguyễn Hà Anh")],
  ["the same with only a first name", card("Hà"), typed("Nguyễn Hà Anh")],
  ["the same with an initial for the first name", { name: "J. Paul Hill" }, typed("Paul Hill")],
  ["a middle name in the field for the last one", card("Anna", "Ruth Brown", "Anna Ruth Brown"), typed("Brown Ruth A.")],
  ["the first name is the other's last name", card("James"), typed("Alice James")],
  ["only another family name on the card", card(undefined, "Trần"), typed("Nguyễn Văn Đức")],
  ["only another family name in the contact", card("Alice", "King"), { name: "Hill", lastName: "Hill" }],
  ["an initial Đ and a D with accents", card("Đ.", "Nguyễn"), typed("Nguyễn Dũng")],
  ["two initials in another order, behind a family name of two words", { name: "Smith-Jones, L. K." }, { name: "Smith-Jones, K. L." }],
  ["a short form that is the beginning", card("Alexander", "Kim"), typed("Alex Kim")],
  ["another suffix", card("Bob", "Hill", "Bob Hill Sr."), typed("Bob Hill Jr.")],
  ["another middle name", card("John", "Hill", "John Adam Hill"), typed("John Brian Hill")],
  ["brothers whom Google split at the last space", card("Nguyễn Văn", "Dũng"), { name: "Nguyễn Văn Đức", firstName: "Nguyễn Văn", lastName: "Đức" }],
  ["father and daughter whom Google split at the space", card("王", "芳"), typed("王 伟")],
  ["a family name that Google took for the first name", card("王", "伟"), typed("芳 王")],
  ["an initial and another family name", card("J.", "King"), typed("John Smith")],
  ["a first name that is the other's last name", card("James", "Hill"), typed("Alice James")],
  ["an initial in the middle and another first name", card("Bob A", "Hill"), typed("Alice Hill")],
  ["the same with the initial in the last name", card("Bob", "A Hill"), typed("Alice Hill")],
  ["the same with only the shown name", { name: "Bob A Hill" }, typed("Alice Hill")],
  ["the same with the family name in front", { name: "Hill, Bob A" }, typed("Hill Alice")],
  ["the same the other way round", { name: "Alice Hill" }, typed("Bob A Hill")],
  ["two initials that cross", { name: "Bob A. Hill" }, typed("Alice B. Hill")],
  ["two initials that cross, in another order", { name: "Bob A. Hill" }, typed("Hill Alice B.")],
  ["an initial that is only the middle name", card("A.", "Hill"), typed("Bob Andrew Hill")],
  ["the same with a middle initial", card("A.", "Hill"), typed("Bob A. Hill")],
  ["the same with the family name in front", card("A.", "Hill"), typed("Hill Bob Andrew")],
  ["the same with two initials and the family name in front", { name: "J. A. Hill" }, typed("Hill A.")],
  ["the same with the middle name in full", { name: "Hill Alice" }, { name: "J. A. Hill", firstName: "J.", lastName: "Hill" }],
  ["the given name is the other's middle name", { name: "Bob A Hill" }, typed("Alice Bob Hill")],
  ["an initial on the card, but the first name is another one", card("Bob", "Hill", "B. Hill"), typed("Brian Hill")],
  ["the same with a middle name", card("Bob", "Hill", "B. Andrew Hill"), typed("Brian Andrew Hill")],
  ["the same in the contact", { name: "Brian Hill" }, { name: "B. Hill", firstName: "Bob", lastName: "Hill" }],
  ["the full name was corrected to one with an initial", card("Alice", "Hill"), { name: "Bob A Hill", firstName: "Alice", lastName: "Hill" }],
  ["the same initial and another family name", card("A.", "Hill"), typed("A. King")],
  ["a whole name in the field for the last one", { name: "Bob Hill", lastName: "Bob Hill" }, typed("Alice Hill")],
  ["only the full name was corrected", card("Bob", "Hill"), { name: "Alice Hill", firstName: "Bob", lastName: "Hill" }],
  ["the second first name, behind one that can be a family name", card("Kim", "Hill"), card("Lee Kim", "Hill")],
  ["the same with a comma", card("Kim", "Hill"), card("Lee Kim", "Hill", "Hill, Lee Kim")],
  ["the same, typed", card("Lee Kim", "Hill"), typed("Kim Hill")],
  ["the same with an initial", card("K.", "Hill"), card("Lee Kim", "Hill")],
  ["the same with an initial for the first one", card("L. Kim", "Hill"), card("Kim", "Hill")],
  ["the same with two initials that cross", card("Hà K.", "Lee"), card("Kim H.", "Lee")],
  ["two first names that change places", card("Kim Lee", "van Berg"), card("Lee Kim", "van Berg")],
  ["the same with a Vietnamese family name", { name: "Nguyễn Anh Hà" }, typed("Nguyễn Hà Anh")],
  ["the same with one of them behind the family name", card("Hà Anh", "Nguyễn"), { name: "Anh Nguyễn Hà" }],
  ["the same without accents", { name: "Nguyen Anh Ha" }, typed("Nguyễn Hà Anh")],
  ["the same with the family name behind", { name: "Robert Bob Hill" }, typed("Bob Robert Hill")],
  ["the same with three first names", { name: "Hill, Beth Mary Ann" }, typed("Mary Ann Beth Hill")],
  ["Anh and Anh Thu", card("Anh Thu", "Nguyễn", "Nguyễn Anh Thu"), card("Anh", "Nguyễn", "Nguyễn Anh")],
  ["the same, typed with the family name in front", card("Anh Thu", "Nguyễn"), typed("Nguyễn Anh")],
  ["the same, typed with the family name behind", card("Anh Thu", "Nguyễn"), typed("Anh Nguyễn")],
  ["the same with a comma", { name: "Nguyễn, Anh Thu" }, typed("Nguyễn Anh")],
  ["the same without accents", card("Anh Thu", "Nguyen"), card("Anh", "Nguyễn")],
  ["the same with a first name that is a family name too", card("Vũ Anh", "Nguyễn"), typed("Nguyễn Vũ")],
  ["Hoàng as the family name and as a middle name", card("Anh Trần", "Hoàng", "Anh Trần Hoàng"), typed("Trần Hoàng Anh")],
  ["Mai as the family name and as the first name", card("Trần Chi", "Mai", "Mai Trần Chi"), card("Chi Mai", "Trần")],
  // These can be the same person, and get an extra contact.
  ["a Vietnamese middle name in the field for the first name", card("Văn Đức", "Nguyễn", "Nguyễn Văn Đức"), typed("Nguyễn Đức")],
  ["a Western first name with a Vietnamese family name", card("John Brian", "Nguyen"), card("John", "Nguyen")],
])("doesn't fit: %s", (_what, theCard, contact) => {
  expect(namesFit(theCard, contact)).toBe(false);
});

it("brothers whose family name Google took for the first name never fit, for every family name on the list", () => {
  expect(FAMILY_NAMES_IN_FRONT.size).toBe(130);
  const wrong = [...FAMILY_NAMES_IN_FRONT].filter(
    (family) =>
      namesFit(card(`${family} Van`, "Dung"), typed(`${family} Van Duc`)) ||
      namesFit(card(family, "Dung"), typed(`${family} Duc`)),
  );
  expect(wrong).toEqual([]);
});

it.each(
  ("Nguyễn Trần Lê Phạm Huỳnh Hoàng Phan Vũ Võ Đặng Bùi Đỗ Hồ Ngô Dương Lý Phùng Vương Lưu Thái Quách Triệu Châu Hứa Nghiêm Tống Đàm La Kiều Từ " +
    "Yu Dong Cheng Yuan Pan Cai Jiang Shen Lu Wei Su Ye Du Wong Chan Cheung Leung Lau Tan Yoo Ryu Jeon Ko Moon Son Bae Baek Heo Nam Noh").split(" "),
)("the family name %s is on the list, also with accents", (family) => {
  expect(namesFit(card(`${family} Văn`, "Dũng"), typed(`${family} Văn Đức`))).toBe(false);
  expect(namesFit(card(family, "Dũng"), typed(`${family} Đức`))).toBe(false);
  expect(namesFit(card(`${family} Văn`, "Đức"), typed(`${family} Văn Đức`))).toBe(true);
});

it("only the last word of a first name counts, for every family name that is clearly Vietnamese", () => {
  expect([...VIETNAMESE_FAMILY_NAMES].filter((family) => !FAMILY_NAMES_IN_FRONT.has(family))).toEqual([]);
  const wrong = [...VIETNAMESE_FAMILY_NAMES].filter((family) => {
    const [anh, anhThu] = [card("Anh", family, `${family} Anh`), card("Anh Thu", family, `${family} Anh Thu`)];
    return namesFit(anh, anhThu) || namesFit(anhThu, anh) || !namesFit(anh, anh) || !namesFit(anhThu, anhThu);
  });
  expect(wrong).toEqual([]);
  for (const family of ["Lee", "Kim", "Mai", "Ha", "Ho", "Ly", "Hill"]) expect(namesFit(card("Mary Ann", family), card("Mary", family)), family).toBe(true);
});

describe("a title that is written in an unusual way", () => {
  // Read as one title, these two would be compared more strictly than before.
  it.each([
    [{ name: "Ana García López", firstName: "Ana", lastName: "García López" }, { name: "Prof. Dr. García López Ana", firstName: "Ana", lastName: "García López" }],
    [{ name: "Carla Moss Hill", firstName: "Carla", lastName: "Moss Hill" }, { name: "Moss Hill Carla, Ph.D.", firstName: "Carla", lastName: "Moss Hill" }],
  ])("doesn't make two of one person: %o", (one, other) => {
    expect(namesFit(one, other)).toBe(true);
    expect(namesFit(other, one)).toBe(true);
  });
});

describe("a comma behind a whole name", () => {
  const fitsBothWays = (a: PersonName, b: PersonName) => [namesFit(a, b), namesFit(b, a)];
  const alice = [{ name: "Alice Hill" }, typed("Alice Hill"), { name: "Alice Hill", firstName: "Alice", lastName: "Hill" }];
  const CREDENTIALS = ["CPA", "MBA, PMP", "Ph.D.", "Ph. D.", "CFA, CPA", "MD, FACP", "SHRM-CP", "MSc", "CPA MST", "CPA, Jr.", "M.D.", "J.D.", "P.E.", "R.N., B.S.N."];

  it.each(CREDENTIALS)("Alice Hill, %s is Alice Hill, and not Bob", (behind) => {
    for (const [first, others] of [["Alice", alice], ["Mr. Alice", alice]] as const) {
      for (const one of [{ name: `${first} Hill, ${behind}` }, typed(`${first} Hill, ${behind}`), { name: `${first} Hill, ${behind}`, firstName: first, lastName: `Hill, ${behind}` }]) {
        for (const other of others) expect(fitsBothWays(one, other), `${show(one)} and ${show(other)}`).toEqual([true, true]);
        for (const other of ["Bob Hill", "Bob Alice Hill", "Carl Moss"]) expect(fitsBothWays(one, typed(other)), `${show(one)} and ${other}`).toEqual([false, false]);
      }
    }
  });

  it.each([
    ["Hill, Alice", "Alice Hill"],
    ["Hill Moss, Alice", "Alice Hill Moss"],
    ["García López, Ana", "Ana García López"],
    ["García López, ANA", "Ana García López"],
    ["HILL MOSS, ALICE", "Alice Hill Moss"],
    ["van Berg, J.P.", "J.P. van Berg"],
  ])("%s still is %s", (one, other) => {
    expect(fitsBothWays({ name: one }, typed(other))).toEqual([true, true]);
    expect(fitsBothWays(typed(one), { name: other })).toEqual([true, true]);
  });

  it.each([
    ["Dr. GARCÍA LÓPEZ, ANA", "García López"],
    ["Mrs. MOSS HILL, CARLA", "Moss Hill"],
    ["García López, Ana", "García López"],
    ["GARCÍA LÓPEZ, ANA", "GARCÍA LÓPEZ"],
    ["García López, Ana", "García López, Juan"],
    ["van Berg, J.P.", "van Berg"],
    ["Hill Moss, JoAnn", "Hill Moss"],
    ["Bob Hill, Jr., CPA", "Bob Hill, Sr."],
    ["García López, ANA", "García López"],
    ["García López, ANA", "García López, JUAN"],
    ["Vega Ruiz, LUCÍA", "Vega Ruiz"],
    ["van Berg, AJ", "van Berg"],
    ["J.D. van Berg, CPA", "Dr. van Berg, J.P., CPA"],
    ["J.D. van Berg", "J.P. van Berg, Ph.D."],
    ["J.D. van Berg", "J.P. van Berg, J.D."],
    ["J.D. Hill, M.D.", "Hill, Moss, MBA"],
    ["García López, Ana María", "García López, María Ana"],
    ["Dr. García López, Ana María, CPA", "García López, María Ana, CPA"],
    ["J.D. van Berg, MBA", "J.P. van Berg Snr, Ph.D."],
    ["van Berg, J.D., Realtor", "J.P. van Berg, Realtor, Jr."],
    ["Dr. García López II, Realtor", "Ana García López, II, Realtor"],
    ["Hill, CPA", "Alice Hill"],
    ["García López, Ana", "López García, Ana"],
    ["García López, Ana María", "Lopez Garcia, Ana María"],
    ["Hill Moss, Bob, CPA", "Moss Hill, Bob"],
    ["García L., Ana", "L. García, Ana"],
    ["García López Ruiz, Ana", "Ruiz García López, Ana"],
    ["Ruiz G., Ana", "García López Ruiz, Ana"],
    ["García López, Ana, Jr.", "López García, Ana, Jr."],
    ["Robert Hill, Bob", "Hill Robert, Bob"],
    ["Hill Moss, Kim", "Moss Hill, Kim"],
    ["Kim Lee, Anna", "Lee Kim, Anna"],
    ["Moss Robert Alice, Kim", "Alice Robert Moss, Kim"],
    ["García López, Ana", "López García, Ana, II, CPA"],
    ["Bob C. Hill CPA", "Bob Andrew Hill, CPA"],
    ["Bob Andrew Hill; CPA", "Bob C. Hill, CPA"],
    ["Hill, Bob C. (cpa)", "Bob Andrew Hill, CPA"],
    ["Bob Hill Moss, CPA", "Bob Moss Hill CPA"],
    ["Dr. Hill Moss, Bob, Realtor", "Moss Hill, Bob, Realtor"],
    ["王伟明, CPA", "王明伟, CPA"],
    ["王伟明, CPA", "王明伟, M.D."],
    ["王伟明, Realtor", "王明伟, Realtor"],
    ["Bob Hill 2nd", "Bob Hill V"],
    ["Bob Hill IV, CPA", "Bob Hill V, CPA"],
    ["Hill, Bob V", "Bob Hill Snr, CPA"],
    ["Bob Hill the 2nd", "Bob Hill the Third"],
  ])("%s isn't %s", (one, other) => {
    expect(namesFit({ name: one }, typed(other))).toBe(false);
    expect(namesFit({ name: other }, typed(one))).toBe(false);
  });

  it.each([
    ["ALICE HILL, CPA", "Alice Hill"],
    ["Alice Hill, CPA", "Alice Hill, PMP"],
    ["Hill, Alice, CPA", "Alice Hill"],
    ["Alice Hill, C.P.A.", "Alice Hill"],
    ["Alice Hill, CPA/PMP", "Alice Hill"],
    ["Bob Hill Jr., CPA", "Bob Hill"],
    ["Bob Hill Jr., CPA", "Bob Hill Jr."],
    ["Bob Hill, CPA, Jr.", "Bob Hill Jr., CPA"],
    ["Hill, Bob Jr., CPA", "Bob Hill Jr., CPA"],
    ["Bob Hill 2nd, CPA", "Bob Hill II"],
    ["Bob Hill Snr", "Bob Hill Senior"],
    ["Hill, Vi Jr.", "Vi Hill"],
    ["Dr. Hill, Alice, CPA", "Alice Hill"],
    ["Prof. Dr. Hill, Alice", "Alice Hill, CPA"],
    ["Hill, Alice, Realtor", "Prof. Dr. Alice Hill Snr, Realtor"],
    ["García López, Ana, Realtor", "Ana García López, Realtor"],
    ["Garcia Lopez, Ana", "García López, Ana"],
    ["王伟明, CPA", "王伟明"],
    ["王伟明, CPA", "王伟明, M.D."],
    ["Bob V. Hill", "Bob Hill Jr."],
    ["Bob Hill V, CPA", "Bob Hill"],
    ["Bob Hill CPA", "Bob Hill, CPA"],
    ["Bob Hill, PMP®", "Bob Hill"],
    ["Bob Hill, CPA™ | CFA®", "Bob Hill"],
    ["Bob Hill - CPA", "Hill, Bob, CPA"],
    ["Hill, Alice, Jr., Realtor", "Alice Hill, Jr., Realtor"],
    ["Alice Hill, Realtor", "A. Hill, Realtor"],
    ["Alice Hill, Realtor", "Dr. Alice Beth Hill, Realtor"],
  ])("%s is %s", (one, other) => {
    expect(fitsBothWays({ name: one }, typed(other))).toEqual([true, true]);
    expect(fitsBothWays(typed(one), { name: other })).toEqual([true, true]);
  });

  // Father and son. In "Bob Hill Jr., CPA" the suffix stands in front of the comma.
  const GENERATIONS = [["Jr.", "Sr."], ["Junior", "Senior"], ["II", "III"], ["Jnr", "Snr"], ["2nd", "3rd"], ["Snr", "Jr."], ["II", "3rd"], ["VI", "III"]];
  it.each(GENERATIONS)("Bob Hill %s isn't Bob Hill %s when one of them or both have a credential", (one, other) => {
    for (const behind of ["CPA", "CFA, CPA", "MD, FACP", "Ph.D.", "M.D."]) {
      const forms = (suffix: string) => [`Bob Hill ${suffix}, ${behind}`, `Dr. Bob Hill ${suffix}, ${behind}`, `Bob Hill, ${suffix}, ${behind}`, `Bob Hill, ${behind}, ${suffix}`];
      const pairs = [...forms(one), `Bob Hill, ${one}`].flatMap((a) => [...forms(other), `Bob Hill, ${other}`].map((b) => [a, b] as const)).filter(([a, b]) => `${a}${b}`.includes(behind));
      for (const [a, b] of pairs) expect([fitsBothWays({ name: a }, typed(b)), fitsBothWays({ name: b }, typed(a))], `${a} and ${b}`).toEqual([[false, false], [false, false]]);
    }
  });

  it.each([["Snr", "Jr."], ["2nd", "Jr."], ["3rd", "II"], ["VI", "III"], ["Snr, CPA", "Jr."], ["3rd, CPA", "II"]])("Bob Hill %s isn't Bob Hill %s, in two forms", (one, other) => {
    expect(fitsBothWays({ name: `Bob Hill ${one}` }, typed(`Bob Hill ${other}`))).toEqual([false, false]);
    expect(fitsBothWays(typed(`Bob Hill ${one}`), { name: `Bob Hill ${other}` })).toEqual([false, false]);
  });

  it("the family name in front is no first name when a credential follows without a comma", () => {
    const moss = { name: "Hill Moss", firstName: "Hill", lastName: "Moss" };
    for (const name of ["Hill, Alice CPA", "Hill, CPA, Alice", "Hill, Bob - CPA"]) expect(namesFit(moss, typed(name)), name).toBe(false);
  });

  it("anything else can only stand there on the side where the first and last name are known separately", () => {
    const entered = { name: "Alice Hill", firstName: "Alice", lastName: "Hill" };
    expect(namesFit(entered, typed("Alice Hill, Realtor"))).toBe(false);
    expect(namesFit({ name: "García López", firstName: "García", lastName: "López" }, typed("García López, Ana"))).toBe(false);
    expect(namesFit({ ...entered, name: "Alice Hill, Acme Ltd." }, typed("Alice Hill"))).toBe(true);
    expect(namesFit({ name: "Bob Hill", firstName: "Bob", lastName: "Hill" }, typed("Alice Hill, Realtor"))).toBe(false);
  });
});

it("several titles in front are none of the name", () => {
  for (const title of ["Prof. Dr.", "Prof Dr", "Rev. Prof. Dr."]) {
    expect(namesFit({ name: `${title} Alice Hill` }, typed("Alice Hill")), title).toBe(true);
    expect(namesFit({ name: "Alice Hill" }, typed(`${title} Alice Hill`)), title).toBe(true);
    expect(namesFit({ name: `${title} Alice Hill` }, typed("Bob Hill")), title).toBe(false);
  }
});

it("words", () => {
  for (const [a, b] of [["jon", "john"], ["sara", "sarah"], ["erik", "eric"], ["phillip", "philip"], ["duc", "đức"], ["hoà", "hòa"]]) {
    expect([isSameWord(a!, b!), isSameWord(b!, a!)], `${a} ${b}`).toEqual([true, true]);
  }
  for (const [a, b] of [["an", "anh"], ["lin", "linh"], ["tan", "thanh"], ["hà", "hạ"], ["paul", "paula"], ["cang", "chang"], ["marie", "maria"]]) {
    expect([isSameWord(a!, b!), isSameWord(b!, a!)], `${a} ${b}`).toEqual([false, false]);
  }
});

describe("the same name", () => {
  const isSame = (theCard: PersonName, name: string) =>
    (["as written", "accents count", "letters"] as const).filter((how) => isSameName(theCard, { name }, how));

  it.each([
    ["in any order", card("Bob", "Hill"), "Hill, Bob", ["as written", "accents count", "letters"]],
    ["in other letters", card("Bob", "Hill"), "BOB HILL", ["accents count", "letters"]],
    ["without a title", card("Bob", "Hill"), "Dr. Bob Hill PhD", ["accents count", "letters"]],
    ["without accents", card("Đức", "Nguyễn"), "Nguyen Duc", ["letters"]],
    ["with a suffix", card("Bob", "Hill"), "Bob Hill Jr.", []],
    ["with the same suffix", card("Bob", "Hill", "Bob Hill Jr."), "Bob Hill Jr.", ["as written", "accents count", "letters"]],
    ["without the suffix of the card", card("Bob", "Hill", "Bob Hill Jr."), "Bob Hill", []],
    ["with a middle initial", card("Bob", "Hill"), "Bob J. Hill", []],
    ["an initial for the first name", card("J.", "Hill"), "Jane Hill", []],
    ["another spelling", card("Jon", "Hill"), "John Hill", []],
    ["the shown initial", card("Jane", "Hill", "J. Hill"), "J. Hill", ["as written", "accents count", "letters"]],
    ["the first name behind it", card("Jane", "Hill", "J. Hill"), "Jane Hill", ["as written", "accents count", "letters"]],
  ] as const)("%s", (_what, theCard, name, ways) => {
    expect(isSame(theCard, name)).toEqual(ways);
  });
});
