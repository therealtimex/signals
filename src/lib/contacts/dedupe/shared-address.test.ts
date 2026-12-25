import { beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { db } from "@/lib/db/client";
import { createContact, getContactById, restoreContact } from "@/lib/db/queries/contacts";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createIdentity } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { contactChannels, contacts } from "@/lib/db/schema";
import { namesFit } from "@/lib/platforms/gmail/same-person";
import { findOutdatedGroups, needsOwnDecision } from "@/lib/workflows/dedupe-template";
import { resetCoreTables } from "@/test/db";
import { mergeContacts, ownNames, resolveSurvivingContactId } from "./merge";
import { buildDedupeReview } from "./review";
import { runDedupeMerge } from "./run-merge";
import { runScheduledDedupeMerge } from "./scheduled-merge";

/** What a contact can be called next to Alice Hill. Null is a contact that is named by its address. */
const NAMES = {
  same: "Alice Hill",
  reordered: "Hill, Alice",
  "with an accent": "Alicé Hill",
  initial: "A. Hill",
  "middle name": "Alice Mary Hill",
  nickname: "Ally Hill",
  "first name only": "Alice",
  "other person": "Bob Hill",
  "other person with the initial": "Anna Hill",
  nameless: "Unknown",
  "named by the address": null,
} as const;
type Kind = keyof typeof NAMES;
const KINDS = Object.keys(NAMES) as Kind[];
const HAVE_NO_NAME: Kind[] = ["nameless", "named by the address"];

type Added = { id: string; kind: Kind };
type Family = Added[];
let addresses = 0;

function add(kind: Kind, email: string, score = 0): Added {
  const { id } = createContact({ name: NAMES[kind] ?? email, email });
  db.update(contacts).set({ enrichmentScore: score }).where(eq(contacts.id, id)).run();
  return { id, kind };
}

const newAddress = () => `home${++addresses}@example.com`;

/** Contacts with one address of their own. The one at `richest` is the one a merge would keep. */
function family(kinds: Kind[], richest = 0): Family {
  const email = newAddress();
  return kinds.map((kind, at) => add(kind, email, at === richest ? 90 : 10));
}

const personName = (kind: Kind) => {
  const name = NAMES[kind] ?? "home@example.com";
  const [firstName, ...rest] = name.split(" ");
  return { name, firstName, lastName: rest.join(" ") };
};
/** "Alice" alone can be another Alice than Alice Hill. */
const isTooShort = (a: Kind, b: Kind) => a !== b && [a, b].includes("first name only");
const fit = (a: Kind, b: Kind) =>
  HAVE_NO_NAME.includes(a) || HAVE_NO_NAME.includes(b) || (!isTooShort(a, b) && (namesFit(personName(a), personName(b)) || namesFit(personName(b), personName(a))));

const isOne = (a: Added, b: Added) => resolveSurvivingContactId(a.id) === resolveSurvivingContactId(b.id);
const pairsOf = <T>(all: T[]) => all.flatMap((a, i) => all.slice(i + 1).map((b) => [a, b] as const));

/** The pairs of contacts that are one now although their names don't fit. */
const wronglyMerged = (families: Family[]) =>
  families.flatMap(pairsOf).filter(([a, b]) => isOne(a, b) && !fit(a.kind, b.kind)).map(([a, b]) => `${a.kind} = ${b.kind}`);

const state = (families: Family[]) => families.flat().map(({ id }) => getContactById(id)!.metadata);

/** Whether the groups reach from every contact of a family to every other one. */
function areConnected(members: Family, groups: { primaryContactId: string; secondaryContactIds: string[] }[]): boolean {
  const reached = new Set([members[0]!.id]);
  for (let round = 0; round < members.length; round++) {
    for (const group of groups) {
      const ids = [group.primaryContactId, ...group.secondaryContactIds];
      if (ids.some((id) => reached.has(id))) ids.forEach((id) => reached.add(id));
    }
  }
  return members.every(({ id }) => reached.has(id));
}

const triplesWith = (first: Kind) =>
  KINDS.slice(KINDS.indexOf(first)).flatMap((b) => KINDS.slice(KINDS.indexOf(b)).map((c) => [first, b, c]));

beforeEach(resetCoreTables);

describe("two contacts with one address", () => {
  const pairs = KINDS.flatMap((a, i) => KINDS.slice(i).map((b) => [a, b]));

  it("the schedule merges those whose names fit, and no others", async () => {
    const families = pairs.map((kinds) => family(kinds));
    await runScheduledDedupeMerge({ limit: 100 });
    const kept = families.filter(([a, b]) => !isOne(a!, b!)).map(([a, b]) => `${a!.kind} / ${b!.kind}`);
    expect(kept).toEqual(pairs.filter(([a, b]) => !fit(a!, b!)).map(([a, b]) => `${a} / ${b}`));
    expect(kept.length).toBeGreaterThan(15);
  });

  it("the panel and the agent tool show the others too, with the reason", async () => {
    const families = pairs.map((kinds) => family(kinds));
    const shown = (await buildDedupeReview({ tiers: [1], limit: 200 })).groups;
    const { candidates } = (await invokeAgentTool("find_duplicate_contacts", { tiers: [1], minConfidence: 0.8, limit: 200 })) as {
      candidates: { primaryContactId: string; tier: number; confidence: number; reason: string }[];
    };
    expect(shown).toHaveLength(pairs.length);
    expect(candidates.map(({ primaryContactId, tier, confidence, reason }) => ({ primaryContactId, tier, confidence, reason }))).toEqual(
      shown.map(({ primaryContactId, tier, confidence, reason }) => ({ primaryContactId, tier, confidence, reason })),
    );
    for (const [a, b] of families) {
      const group = shown.find(({ members }) => members.some(({ contactId }) => contactId === a!.id))!;
      expect(group.members.map(({ contactId }) => contactId).sort()).toEqual([a!.id, b!.id].sort());
      expect([a!.kind, b!.kind, group.tier, group.confidence, group.reason]).toEqual(
        fit(a!.kind, b!.kind)
          ? [a!.kind, b!.kind, 1, 1, "Shared normalized email address"]
          : [a!.kind, b!.kind, 1, 0.8, "Same email address, but the names differ"],
      );
      expect(needsOwnDecision(group)).toBe(!fit(a!.kind, b!.kind));
    }
  });
});

describe.each([0, 1, 2])("three contacts with one address, number %i has the most data", (richest) => {
  it.each(KINDS)("%s and any two others", async (first) => {
    const families = triplesWith(first).map((kinds) => family(kinds, richest));
    const shown = (await buildDedupeReview({ tiers: [1], limit: 1000 })).groups;
    for (const members of families) {
      expect([members.map(({ kind }) => kind), areConnected(members, shown)]).toEqual([members.map(({ kind }) => kind), true]);
      // Contacts of one kind are found together, whoever else has the address.
      for (const [a, b] of pairsOf(members)) {
        if (a.kind !== b.kind || HAVE_NO_NAME.includes(a.kind)) continue;
        const both = shown.filter((group) => [a.id, b.id].every((id) => group.members.some(({ contactId }) => contactId === id)));
        expect([a.kind, both.map(({ confidence }) => confidence)]).toEqual([a.kind, [1]]);
      }
    }

    await runScheduledDedupeMerge({ limit: 100 });
    expect(wronglyMerged(families)).toEqual([]);
    const before = state(families);
    expect(await runScheduledDedupeMerge({ limit: 100 })).toBeNull();
    expect(state(families)).toEqual(before);
  }, 60_000);

  it.each(KINDS)("%s and any other, and the third one comes after the first night", async (first) => {
    const families: Family[] = [];
    for (const [a, b, c] of triplesWith(first)) {
      for (const [early, late] of [[[a, b], c], [[a, c], b], [[b, c], a]] as [Kind[], Kind][]) {
        const members = family(early, richest);
        families.push([...members, { id: "", kind: late }]);
      }
    }
    // At most 100 groups a night.
    while (await runScheduledDedupeMerge({ limit: 100 })) expect(wronglyMerged(families.map((all) => all.slice(0, 2)))).toEqual([]);
    for (const members of families) {
      const survivor = getContactById(members[0]!.id)!;
      members[2] = add(members[2]!.kind, survivor.email!, richest === 2 ? 95 : 5);
    }
    while (await runScheduledDedupeMerge({ limit: 100 })) expect(wronglyMerged(families)).toEqual([]);
    expect(wronglyMerged(families)).toEqual([]);
  }, 60_000);
});

type Person = [name: string, firstName?: string, lastName?: string];
const confidences = async (people: [Person, Person]) => {
  resetCoreTables();
  for (const [name, firstName, lastName] of people) createContact({ name, firstName, lastName, email: "home@example.com" });
  return (await buildDedupeReview({ tiers: [1] })).groups.map(({ confidence }) => confidence);
};

describe("something speaks against one person", () => {
  const cases: [Person, Person, "certain" | "possible"][] = [
    [["Mr. Hill"], ["Mrs. Hill"], "possible"],
    [["Mr. Bob Hill"], ["Mrs. B. Hill"], "possible"],
    [["Mrs. Hill"], ["Bob Hill"], "possible"],
    [["Hill, Mrs."], ["Bob Hill"], "possible"],
    [["Mrs. Hill"], ["Mrs. Alice Hill"], "possible"],
    [["Mrs. Hill"], ["Hill"], "possible"],
    [["Dr. Alice Hill"], ["Alice Hill"], "certain"],
    [["Mrs. Alice Hill"], ["Alice Hill"], "possible"],
    [["Dr. Hill"], ["Alice Hill"], "possible"],
    [["Bob Hill"], ["Bob Hill Jr."], "possible"],
    [["Bob Hill"], ["Hill, Bob, Sr."], "possible"],
    [["John Hill"], ["John Hill III"], "possible"],
    [["Bob Hill Jr."], ["Bob Hill Junior"], "certain"],
    [["Bob Hill"], ["Bob Hill PhD"], "certain"],
    [["Alice & Bob Hill"], ["Alice Hill"], "possible"],
    [["Alice&Bob Hill"], ["Bob Hill"], "possible"],
    [["Alice and Bob Hill"], ["Alice Hill"], "possible"],
    [["Alice/Bob Hill"], ["Alice Hill"], "possible"],
    [["Mr. & Mrs. Hill"], ["Bob Hill"], "possible"],
    [["Alice & Bob Hill", "Alice & Bob", "Hill"], ["Alice Hill", "Alice", "Hill"], "possible"],
    [["Alice & Bob Hill"], ["Alice & Bob Hill"], "certain"],
    [["Alice Y Hill"], ["Alice Hill"], "certain"],
    [["Alexandra Anderson"], ["Alexandra Anderson"], "certain"],
    [["Maria Garcia"], ["Maria Lopez"], "possible"],
    [["Maria Garcia", "Maria", "Garcia"], ["Maria Lopez", "Maria", "Lopez"], "possible"],
    [["Maria", "Maria", "Garcia"], ["Maria Lopez"], "possible"],
    [["Maria Garcia"], ["Maria Garcia Lopez"], "possible"],
    [["Alice Hill"], ["Alice Hill-King"], "possible"],
    [["Mary Ann Lee"], ["MaryAnn Lee"], "certain"],
    [["Bob A. Hill"], ["Bob Andrew Hill"], "certain"],
    [["Nguyễn Văn Đức"], ["Duc Nguyen"], "certain"],
    // The shown and the entered name of one contact differ, but both contacts are the same.
    ...([
      ["Bob Hill Jr.", "Bob", "Hill"],
      ["Bob Hill", "Bob", "Hill Jr."],
      ["Bob", "Robert", "Hill"],
      ["Bobby Hill", "Robert", "Hill"],
      ["Acme / Alice Hill", "Alice", "Hill"],
      ["home@example.com", "Alice", "Hill"],
    ] satisfies Person[]).map((same): [Person, Person, "certain"] => [same, same, "certain"]),
    [["home@example.com", "Alice", "Hill"], ["Alice Hill"], "certain"],
    [["Bob Hill Jr.", "Bob", "Hill"], ["Bob Hill"], "possible"],
    [["Bob Hill Jr.", "Bob", "Hill"], ["Bob Hill Sr.", "Bob", "Hill"], "possible"],
    [["Bob", "Bob", "Hill Jr."], ["Bob", "Bob", "Hill"], "possible"],
    [["Maria", "Maria", "Garcia"], ["Maria", "Maria", "Lopez"], "possible"],
    [["Maria", "Maria", "Garcia"], ["Maria Lopez", "Maria", "Lopez"], "possible"],
  ];
  const isSame: [string, string][] = [
    ["ALICE HILL", "Hill, Alice"], ["Hill Alice", "Alice Hill"], ["José García", "Jose Garcia"], ["Prof. Alice Hill", "Alice Hill"], ["Alice Hill, PhD", "Alice Hill"],
    ["Alice Beth Hill", "Alice Hill"], ["Alice Beth Hill", "Alice B. Hill"], ["Hill, Alice Beth", "Alice Hill"], ["A. Hill", "Alice Hill"], ["John V. Hill", "John Hill"], ["John I Hill", "John Hill"],
    ["Mary-Ann Lee", "Mary Ann Lee"], ["Alice Hill-King", "Alice Hill King"], ["van Dijk, Jan", "Jan van Dijk"], ["van Dijk Jan", "Jan van Dijk"], ["José Ortega y Gasset", "Jose Ortega y Gasset"],
    ["Bob Hill Jnr", "Bob Hill, Jr."], ["Bob Hill 2nd", "Bob Hill II"], ["Mrs. Alice Hill", "Hill, Mrs. Alice"], ["Alice Hill \u{1F338}", "Alice Hill"],
    ["Nguyễn Văn Đức", "Đức Nguyễn"], ["Đức Văn Nguyễn", "Nguyễn Đức"], ["Đức Văn Nguyễn", "Nguyễn Văn Đức"], ["Đ. Nguyễn", "Nguyễn Đức"], ["Nguyễn Thị Minh Khai", "Khai Nguyễn"], ["Nguyễn Thị Minh Khai", "Nguyen Khai"], ["Nguyễn, Văn Đức", "Nguyễn Văn Đức"],
    ["王伟", "伟 王"], ["김민준", "민준 김"],
  ];
  const canBeAnother: [string, string][] = [
    ["Mrs. J. Hill", "John Hill"], ["Mrs. John Hill", "John Hill"], ["Mr. Bob Hill", "Bob Hill"], ["Miss Alice Hill", "Alice Hill"], ["Bob Hill Jnr", "Bob Hill"], ["Bob Hill Snr", "Bob Hill"], ["Bob Hill Jnr", "Bob Hill Snr"],
    ["Bob Hill 2nd", "Bob Hill"], ["Bob Hill 3rd", "Bob Hill"], ["Bob Hill V", "Bob Hill"], ["John Hill I", "John Hill"], ["Bob Jr. Hill", "Bob Hill"], ["Bob Jr.", "Bob Hill Jr."],
    ["João Silva Júnior", "João Silva"], ["João Silva Filho", "João Silva"], ["João Silva Neto", "João Silva"], ["João Neto", "João Silva Neto"],
    ...["e", "en", "och", "og", "i", "y", "and", "&", "+", "/", "-", "–", "|"].flatMap((and): [string, string][] => [[`Anna ${and} Marco Rossi`, "Anna Rossi"], [`Anna ${and} Marco Rossi`, "Marco Rossi"], [`Anna ${and} Marco Rossi`, "Anna Marco Rossi"]]),
    ["Alice, Bob Hill", "Alice Hill"], ["Alice, Bob Hill", "Bob Hill"], ["Alice, Bob Hill", "Alice Bob Hill"], ["Alice, Bob, Carl Hill", "Carl Hill"],
    ["Bob Hill Wife", "Bob Hill"], ["Wife Bob Hill", "Bob Hill"], ["Bob Hill Office", "Bob Hill"], ["Bob Hill - Office", "Bob Hill"], ["Bob Hill (Wife)", "Bob Hill"], ["Bob (Alice) Hill", "Bob Hill"], ["Bob Hill's wife", "Bob Hill"],
    ["Hill", "Alice Hill"], ["Dr. Hill", "Hill"], ["Dr. Alice Hill", "Prof. Alice Hill"], ["Alice & Bob Hill", "Alice & Hill"], ["Thomas Kay James", "James Kay Thomas"], ["Alice", "Alice Hill"], ["Alice H.", "Alice Hill"], ["Familie Hill", "Hill"], ["Alice de la Cruz", "Alice Cruz"], ["Mary Alice Hill", "Alice Mary Hill"], ["Jean-Luc Picard", "Jean Picard"],
    ["Nguyễn Văn", "Nguyễn Văn Đức"], ["Nguyễn Văn Đ.", "Đức Nguyễn"], ["Đ. Nguyễn", "Nguyễn Văn Đức"], ["Nguyễn Đ.", "Đức Nguyễn"], ["王明", "王小明"], ["Wang Xiao Ming", "Wang Ming"], ["Kim Min Jun", "Jun Kim"],
  ];
  /** Typed as one name, and with the first and last name entered. */
  const entered = (first: string, last: string): Person[] => [[`${first} ${last}`], [`${first} ${last}`, first, last], [last, first, last]];
  const isPartOfFirstName: [[string, string], [string, string]][] = [
    [["Anh Thu", "Nguyễn"], ["Anh", "Nguyễn"]], [["Hoàng Anh", "Nguyễn"], ["Hoàng", "Nguyễn"]], [["Lan Anh", "Trần"], ["Lan", "Trần"]], [["Min Jun", "Kim"], ["Min", "Kim"]],
    [["Ming Xiao", "Wang"], ["Ming", "Wang"]], [["Jia Hui", "Tan"], ["Jia", "Tan"]], [["Mary Ann", "Lee"], ["Mary", "Lee"]], [["Alice Mary", "Lee"], ["Alice", "Lee"]],
  ];
  for (const [[longer, last], [first]] of isPartOfFirstName) {
    for (const a of entered(longer, last)) for (const b of [...entered(first, last), [`${last} ${first}`] satisfies Person]) cases.push([a, b, "possible"]);
  }
  cases.push(
    ...([["Đức Văn Nguyễn", "Đức Nguyễn"], ["Đức Văn Nguyễn", "Nguyễn Đức"], ["Duc Van Nguyen", "Đức Nguyễn"], ["Lan Thị Hồ", "Lan Hồ"], ["Nguyễn Anh Thu", "Nguyễn Thu"], ["Nguyễn Thị Minh Mai", "Mai Nguyễn"], ["Bob Hill, Jr.", "Bob Hill Jr."], ["Hill, Alice", "Alice Hill"], ["Garcia Lopez, Maria", "Maria Garcia Lopez"]]
      .map(([a, b]): [Person, Person, "certain"] => [[a!], [b!], "certain"])),
    ...([["Đức Vân Nguyễn", "Đức Nguyễn"], ["Alice Hill, Bob", "Bob Hill"], ["Alice Hill, Bob", "Alice Hill"], ["Hill, Alice, Bob", "Alice Hill"], ["Hill, Alice, Bob", "Hill, Alice"], ["Hill, Alice, Bob", "Alice Bob Hill"],
      ["Nguyễn Đức, Nguyễn Lan", "Nguyễn Đức"], ["Nguyễn Đức, Nguyễn Lan", "Lan Nguyễn"], ["Nguyễn Đức Nguyễn Lan", "Nguyễn Lan"], ["Nguyễn Đức Trần Lan", "Nguyễn Lan"], ["Nguyễn Nguyễn Đức", "Nguyễn Đức"]]
      .map(([a, b]): [Person, Person, "possible"] => [[a!], [b!], "possible"])),
    [["Hill", "Bob"], ["Hill", "Alice"], "possible"],
    [["Hill", "Bob"], ["Hill", "Bob"], "certain"],
    [["Alice Hill", "Alice"], ["Alice Hill"], "certain"],
    ...isSame.map(([a, b]): [Person, Person, "certain"] => [[a], [b], "certain"]),
    ...canBeAnother.map(([a, b]): [Person, Person, "possible"] => [[a], [b], "possible"]),
    [["Mrs. Hill", "B.", "Hill"], ["Hill", "Bob", "Hill"], "possible"],
    [["Mrs. Hill", "Alice", "Hill"], ["Alice Hill"], "possible"],
    [["Hill", "Ann", "Lee"], ["Hill", "Mary Ann", "Lee"], "possible"],
    [["Mrs. Hill", "Alice", "Hill"], ["Mrs. Hill", "Alice", "Hill"], "certain"],
    [["Hill", "Alice", "Hill"], ["Alice Hill"], "certain"],
    [["Unknown"], ["Alice Hill"], "certain"],
  );
  it.each(cases)("%j and %j are a %s duplicate", async (a, b, expected) => {
    const confidence = expected === "certain" ? 1 : 0.8;
    for (const people of [[a, b], [b, a]] as [Person, Person][]) {
      expect(await confidences(people)).toEqual([confidence]);
      const { candidates } = (await invokeAgentTool("find_duplicate_contacts", { tiers: [1] })) as { candidates: { confidence: number }[] };
      expect(candidates.map((one) => one.confidence)).toEqual([confidence]);
      // What Merge all takes.
      const groups = (await buildDedupeReview({ tiers: [1, 2, 3] })).groups.filter((group) => !needsOwnDecision(group));
      expect(groups).toHaveLength(expected === "certain" ? 1 : 0);
      if (groups.length > 0) expect(await runDedupeMerge({ groups })).toMatchObject({ merged: 1 });
    }
    await confidences([a, b]);
    expect(await runScheduledDedupeMerge()).toEqual(expected === "certain" ? expect.anything() : null);
  });

  it("a short name still counts after its contact was merged into Alice Hill, so the next night finds nothing new", async () => {
    const email = "home@example.com";
    const [alice, hill, next] = ["Alice Hill", "Hill", "Alice Hill"].map((name) => createContact({ name, email }).id) as [string, string, string];
    createIdentity({ contactId: alice, platform: "x", platformUserId: "1", platformHandle: "hill" });
    createIdentity({ contactId: hill, platform: "x", platformUserId: "2", platformHandle: "hill" });
    await runScheduledDedupeMerge();
    expect(resolveSurvivingContactId(hill)).toBe(resolveSurvivingContactId(alice));
    expect(resolveSurvivingContactId(next)).not.toBe(resolveSurvivingContactId(alice));
    expect(await runScheduledDedupeMerge()).toBeNull();
  });
});

describe("aliases of a contact", () => {
  const OTHER_NAME = "Same email address, but an earlier or other name of one of them differs";
  const cases: [string, string | null, string, string | null, number, string][] = [
    ["home@example.com", "Bob Hill", "Alice Hill", null, 0.8, OTHER_NAME],
    ["Unknown", "Bob Hill", "Unknown", "Alice Hill", 0.8, OTHER_NAME],
    ["J. Hill", "Jane Hill", "John Hill", null, 0.8, OTHER_NAME],
    ["Robert Hill", "Bob", "Robert Hill", null, 0.8, OTHER_NAME],
    ["home@example.com", "Bob Hill", "Bob Hill", null, 1, "Shared normalized email address"],
    ["J. Hill", "Jane Hill", "Jane Hill", null, 1, "Shared normalized email address"],
    ["Alice Hill", "home@example.com", "Alice Hill", "Unknown", 1, "Shared normalized email address"],
    ["Alice Hill", "Alice", "Bob Hill", "Bob", 0.8, "Same email address, but the names differ"],
  ];
  const contact = (name: string, alias: string | null) =>
    createContact({ name, email: "home@example.com", ...(alias ? { aliases: JSON.stringify([alias]) } : {}) }).id;
  const found = async () => (await buildDedupeReview({ tiers: [1] })).groups.map(({ confidence, reason }) => [confidence, reason]);

  it.each(cases)("%s (also %s) and %s (also %s): %d", async (a, aliasOfA, b, aliasOfB, confidence, reason) => {
    for (const people of [[[a, aliasOfA], [b, aliasOfB]], [[b, aliasOfB], [a, aliasOfA]]] as [string, string | null][][]) {
      resetCoreTables();
      for (const [name, alias] of people) contact(name, alias);
      expect(await found()).toEqual([[confidence, reason]]);
    }
  });

  it("count after their contact was merged into another one", async () => {
    const [kept, between] = [contact("Unknown", null), contact("Unknown", "Bob Hill")];
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [between] });
    const alice = contact("Alice Hill", null);
    expect(await found()).toEqual([[0.8, OTHER_NAME]]);
    expect(await runScheduledDedupeMerge()).toBeNull();
    expect(resolveSurvivingContactId(alice)).toBe(alice);
  });
});

describe("an entered first name that the shown name leaves out", () => {
  const robert: Person = ["Müller", "Robert", "Müller"];
  const cases: [Person, Person, "one person" | "two people"][] = [
    [robert, ["Christine Müller"], "two people"],
    [robert, ["Christine Müller", "Christine", "Müller"], "two people"],
    [robert, ["Dr. Christine Müller"], "two people"],
    [["Lee", "Zoë", "Lee"], ["EMIL LEE"], "two people"],
    [["Hill", "Bob", "Hill"], ["Alice Hill PhD"], "two people"],
    [["Nguyễn", "Đức", "Nguyễn"], ["Nguyễn Văn Anh"], "two people"],
    [["Nguyễn", "Đức", "Nguyễn"], ["Anh Nguyễn"], "two people"],
    [robert, ["Robert Müller"], "one person"],
    [robert, ["Müller, Robert"], "one person"],
    [robert, ["R. Müller"], "one person"],
    [robert, ["Müller"], "two people"],
    [["Müller", "R.", "Müller"], ["Robert Müller"], "one person"],
    [["O'Brien", "Jon", "O'Brien"], ["John O'Brien"], "one person"],
    [["Mary-Ann Lee", "Mary-Ann", "Lee"], ["Mary Ann Lee"], "one person"],
    [["Nguyễn", "Đức", "Nguyễn"], ["Đức Nguyễn"], "one person"],
    [["Nguyễn", "Đức", "Nguyễn"], ["Nguyễn Đức"], "one person"],
    [["Dũng Nguyễn", "Dũng", "Nguyễn"], ["Nguyen Dung"], "one person"],
  ];
  it.each(cases)("%j and %j are %s", async (a, b, expected) => {
    expect([await confidences([a, b]), await confidences([b, a])]).toEqual(expected === "one person" ? [[1], [1]] : [[0.8], [0.8]]);
  });

  it("isn't one that a merge filled in", () => {
    const lee = createContact({ name: "Lee", email: "lee@example.com" });
    db.update(contacts).set({ firstName: null, lastName: null }).where(eq(contacts.id, lee.id)).run();
    const zoe = createContact({ name: "Z. Lee", firstName: "Zoë", lastName: "Lee", email: "lee@example.com" });
    mergeContacts({ primaryContactId: lee.id, secondaryContactIds: [zoe.id] });
    const row = (id: string) => db.select().from(contacts).where(eq(contacts.id, id)).get()!;
    expect(row(lee.id)).toMatchObject({ name: "Lee", firstName: "Zoë", lastName: "Lee" });
    expect(ownNames(row(lee.id), [row(zoe.id)])).toEqual([{ name: "Lee", firstName: "", lastName: "" }]);
  });
});

it("an agent is told to search again after a merge, because a second group can bring another person into the first", async () => {
  expect(AGENT_TOOLS.find_duplicate_contacts!.description).toContain("after a merge, call this again before you merge another group with one of its contacts");
  // Why: without a new search, Bob goes to Alice through the contact without a name.
  const [alice, nameless, bob] = family(["same", "nameless", "other person"]) as [Added, Added, Added];
  const { groups } = await buildDedupeReview({ tiers: [1] });
  expect(groups.map(({ confidence }) => confidence)).toEqual([0.8, 0.8, 0.8]);
  mergeContacts({ primaryContactId: alice.id, secondaryContactIds: [nameless.id] });
  expect((await buildDedupeReview({ tiers: [1] })).groups.map(({ members }) => members.map(({ contactId }) => contactId).sort())).toEqual([[alice.id, bob.id].sort()]);
});

it("counts who was merged into a contact through somebody else", async () => {
  const [alice] = [1, 2].map(() => createContact({ name: "Alice Hill", email: "home@example.com" }).id) as [string];
  const [between, bob] = ["Alice Hill", "Bob Hill"].map((name) => createContact({ name }).id) as [string, string];
  expect((await buildDedupeReview({ tiers: [1] })).groups.map(({ confidence }) => confidence)).toEqual([1]);
  mergeContacts({ primaryContactId: between, secondaryContactIds: [bob] });
  mergeContacts({ primaryContactId: alice, secondaryContactIds: [between] });
  expect((await buildDedupeReview({ tiers: [1] })).groups.map(({ confidence }) => confidence)).toEqual([0.8]);
});

describe("Merge all", () => {
  it("merges nobody whose names don't fit", async () => {
    const families = KINDS.map((kind) => family(["same", "other person", kind]));
    const all = (await buildDedupeReview({ tiers: [1, 2, 3], limit: 200 })).groups.filter((group) => !needsOwnDecision(group));
    // An earlier merge of the same batch doesn't stop a later one.
    expect(await runDedupeMerge({ groups: all })).toMatchObject({ failed: 0 });
    expect(wronglyMerged(families)).toEqual([]);
  });
});

describe("chains and accounts", () => {
  const account = (contact: Added, handle: string, id: string) =>
    createIdentity({ contactId: contact.id, platform: "x", platformUserId: id, platformHandle: handle });
  const groups = async () =>
    (await buildDedupeReview({ tiers: [1] })).groups.map(({ members, confidence, reason }) => [members.map(({ name }) => name).sort(), confidence, reason]);

  it("keeps the two Alices together and asks about Bob and the nameless contact one by one", async () => {
    family(["same", "same", "other person", "nameless"]);
    expect(await groups()).toEqual(
      expect.arrayContaining([
        [["Alice Hill", "Alice Hill"], 1, "Shared normalized email address"],
        [["Alice Hill", "Bob Hill"], 0.8, "Same email address, but the names differ"],
        [["Alice Hill", "Unknown"], 0.8, "Same email address, but one of them could also be another person"],
        [["Bob Hill", "Unknown"], 0.8, "Same email address, but one of them could also be another person"],
      ]),
    );
    expect(await groups()).toHaveLength(4);
  });

  it("finds the same groups whatever confidence is asked for", async () => {
    family(["same", "other person", "nameless"]);
    expect((await buildDedupeReview({ tiers: [1], minConfidence: 1 })).groups).toEqual([]);
  });

  it("doesn't join two people through a contact that has an address of each", async () => {
    const [one, two] = [newAddress(), newAddress()];
    const alice = add("same", one);
    const bob = add("other person", two);
    const between = createContact({ name: "Unknown", channels: [{ channelType: "email", value: one }, { channelType: "email", value: two }] });
    expect(await runScheduledDedupeMerge()).toBeNull();
    expect(await groups()).toHaveLength(2);
    expect(isOne(alice, bob) || isOne(alice, { id: between.id, kind: "nameless" })).toBe(false);
  });

  it("merges contacts with the same account whatever they are called, and nobody else with them", async () => {
    const [alice, bob, other] = family(["same", "other person", "same"]) as [Added, Added, Added];
    account(alice, "hill", "1");
    account(bob, "@Hill", "2");
    await runScheduledDedupeMerge();
    expect(isOne(alice, bob)).toBe(true);
    expect(isOne(alice, other)).toBe(false);
    expect(await runScheduledDedupeMerge()).toBeNull();
  });

  it("doesn't give Bob to a nameless contact that took over Alice the night before", async () => {
    const [nameless, alice] = family(["named by the address", "same"]) as [Added, Added];
    await runScheduledDedupeMerge();
    expect(isOne(nameless, alice)).toBe(true);
    expect(getContactById(nameless.id)!.name).toContain("@");

    const bob = add("other person", getContactById(nameless.id)!.name);
    expect(await runScheduledDedupeMerge()).toBeNull();
    expect(isOne(nameless, bob)).toBe(false);
    expect(await groups()).toEqual([[["Bob Hill", getContactById(nameless.id)!.name].sort(), 0.8, "Same email address, but an earlier or other name of one of them differs"]]);
  });

  it("doesn't take a last name that came from a merge for the contact's own", async () => {
    const [hill, initial] = ["Hill", "A. Hill"].map((name) => createContact({ name, email: "hill@example.com" }).id) as [string, string];
    mergeContacts({ primaryContactId: hill, secondaryContactIds: [initial] });
    expect(getContactById(hill)).toMatchObject({ name: "Hill", firstName: "Hill", lastName: "Hill" });

    const alice = createContact({ name: "Alice", email: "hill@example.com" });
    expect(await runScheduledDedupeMerge()).toBeNull();
    expect(resolveSurvivingContactId(alice.id)).toBe(alice.id);
  });

  it("remembers the first name behind an initial of a merged contact", async () => {
    const nameless = createContact({ name: "Unknown", email: "a@example.com" });
    const alice = createContact({ name: "A. Hill", firstName: "Alice", lastName: "Hill", email: "a@example.com" });
    mergeContacts({ primaryContactId: nameless.id, secondaryContactIds: [alice.id] });
    const anna = createContact({ name: "Anna Hill", email: "a@example.com" });
    expect(await runScheduledDedupeMerge()).toBeNull();
    expect(resolveSurvivingContactId(anna.id)).toBe(anna.id);
  });

  it("takes a last name for a name when nothing else is known", async () => {
    const email = newAddress();
    const [kim, hill] = ["Kim", "Hill"].map((lastName) => createContact({ name: "Unknown", lastName, email }).id) as [string, string];
    for (const id of [kim, hill]) db.update(contacts).set({ firstName: null }).where(eq(contacts.id, id)).run();
    expect(await groups()).toEqual([[["Unknown", "Unknown"], 0.8, "Same email address, but the names differ"]]);
  });

  it.each([null, "Unknown"])("notes from whom a merge took the first and last name, next to the first name %s", (firstName) => {
    const [nameless, alice] = family(["nameless", "same"]) as [Added, Added];
    db.update(contacts).set({ firstName }).where(eq(contacts.id, nameless.id)).run();
    mergeContacts({ primaryContactId: nameless.id, secondaryContactIds: [alice.id] });
    const lastName = { value: "Hill", from: alice.id };
    expect(JSON.parse(db.select().from(contacts).where(eq(contacts.id, nameless.id)).get()!.metadata!).filledByMerge).toEqual(
      firstName ? { lastName } : { firstName: { value: "Alice", from: alice.id }, lastName },
    );
  });

  it.each([null, "Unknown"])("still knows of Alice when she was restored, next to the first name %s", async (firstName) => {
    const [nameless, alice, bob] = family(["nameless", "same", "other person"]) as [Added, Added, Added];
    db.update(contacts).set({ firstName }).where(eq(contacts.id, nameless.id)).run();
    mergeContacts({ primaryContactId: nameless.id, secondaryContactIds: [alice.id] });
    restoreContact(alice.id);
    expect(await runScheduledDedupeMerge()).toBeNull();
    expect(isOne(nameless, bob)).toBe(false);
  });

  it("still knows of Alice when she was restored from a contact that was merged on", async () => {
    const [last, between, alice, bob] = family(["nameless", "nameless", "same", "other person"]) as [Added, Added, Added, Added];
    mergeContacts({ primaryContactId: between.id, secondaryContactIds: [alice.id] });
    mergeContacts({ primaryContactId: last.id, secondaryContactIds: [between.id] });
    restoreContact(alice.id);
    expect(await runScheduledDedupeMerge()).toBeNull();
    expect(isOne(last, bob)).toBe(false);
  });

  it.each(["same", "initial"] as const)("still knows of Alice when she and A. Hill were merged and one is restored: %s", async (restored) => {
    const [nameless, alice, initial, anna] = family(["nameless", "same", "initial", "other person with the initial"]) as [Added, Added, Added, Added];
    mergeContacts({ primaryContactId: nameless.id, secondaryContactIds: [alice.id, initial.id] });
    restoreContact((restored === "same" ? alice : initial).id);
    await runScheduledDedupeMerge();
    expect(isOne(nameless, anna)).toBe(false);
  });

  it("keeps a Bob who was merged into Robert by hand, and asks about the next Bob", async () => {
    const email = newAddress();
    const robert = createContact({ name: "Robert Hill", email });
    const bob = add("other person", email);
    mergeContacts({ primaryContactId: robert.id, secondaryContactIds: [bob.id] });
    expect(await runScheduledDedupeMerge()).toBeNull();
    expect(resolveSurvivingContactId(bob.id)).toBe(robert.id);
    expect(getContactById(robert.id)!.metadata).not.toContain("archived");

    add("other person", email);
    expect(await runScheduledDedupeMerge()).toBeNull();
    expect(await groups()).toEqual([[["Bob Hill", "Robert Hill"], 0.8, "Same email address, but the names differ"]]);
  });

  it("keeps two contacts apart that each took over the same two people, next to a nameless one", async () => {
    const email = newAddress();
    const both = [add("same", email), add("same", email)];
    for (const alice of both) mergeContacts({ primaryContactId: alice.id, secondaryContactIds: [add("other person", newAddress()).id] });
    const nameless = add("nameless", email, 90);
    const { groups } = await buildDedupeReview({ tiers: [1] });
    // Each of them can be the nameless one, but who knows which Alice or Bob the other one is.
    expect(groups).toHaveLength(3);
    expect(groups.map(({ confidence }) => confidence)).toEqual([0.8, 0.8, 0.8]);
    await runScheduledDedupeMerge({});
    expect(new Set([...both, nameless].map(({ id }) => resolveSurvivingContactId(id))).size).toBe(3);
  });

  it("asks about a tier 2 group too when it joins two people with one address", async () => {
    const org = createOrg({ name: "Acme", source: "test" });
    const [alice, bob] = family(["same", "other person"]) as [Added, Added];
    const both = createContact({ name: "Alice Bob Hill" });
    for (const { id } of [alice, bob, both]) createContactEmployment({ contactId: id, orgId: org.id, source: "test" });
    const joined = (await buildDedupeReview({ tiers: [1, 2] })).groups;
    expect(joined.map(({ members }) => members.length).sort()).toEqual([2, 3]);
    expect(joined.map(needsOwnDecision)).toEqual([true, true]);

    // Its other pairs have 0.95, but the group as a whole doesn't.
    expect((await buildDedupeReview({ tiers: [1, 2], minConfidence: 0.9 })).groups).toEqual([]);
    const secondAlice = createContact({ name: "Alice Hill", email: getContactById(alice.id)!.email! });
    const certain = (await buildDedupeReview({ tiers: [1, 2], minConfidence: 0.9 })).groups;
    expect(certain.map(({ tier, confidence, members }) => [tier, confidence, members.map(({ contactId }) => contactId).sort()])).toEqual([
      [1, 1, [alice.id, secondAlice.id].sort()],
    ]);
  });

  it.each(["same", "nameless"] as const)("asks for a new scan before Bob goes to a contact of a merged group: %s is kept", async (kept) => {
    const kinds: Kind[] = ["same", "nameless", "other person"];
    const [alice, nameless] = family(kinds, kinds.indexOf(kept)) as [Added, Added, Added];
    const groups = (await buildDedupeReview({ tiers: [1] })).groups;
    const has = (group: (typeof groups)[number], one: Added) => group.members.some(({ contactId }) => contactId === one.id);
    const merged = groups.find((group) => has(group, alice) && has(group, nameless))!;
    expect(merged.primaryContactId).toBe(kept === "same" ? alice.id : nameless.id);
    const others = groups.filter((group) => group !== merged);
    expect(others.length).toBeGreaterThan(0);
    expect(findOutdatedGroups(groups, (group) => group === merged)).toEqual(others);
  });

  it("knows of a Bob outside of the contacts it compares", async () => {
    const [alice, nameless, bob] = family(["same", "nameless", "other person"]) as [Added, Added, Added];
    const compared = [alice.id, nameless.id];
    expect((await buildDedupeReview({ contactIds: compared })).groups.map(({ confidence, members }) => [confidence, members.map(({ contactId }) => contactId).sort()])).toEqual([
      [0.8, [...compared].sort()],
    ]);
    db.delete(contactChannels).where(eq(contactChannels.contactId, bob.id)).run();
    expect((await buildDedupeReview({ contactIds: compared })).groups.map(({ confidence }) => confidence)).toEqual([1]);
  });

  it("compares contacts with more addresses than SQLite takes values", async () => {
    const [alice, bob] = family(["same", "other person"]) as [Added, Added];
    db.run(sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 33000)
      INSERT INTO contact_channels (id, contact_id, channel_type, value, value_normalized, is_primary, source, created_at, updated_at)
      SELECT 'many-' || i, ${alice.id}, 'email', 'many' || i || '@example.com', 'many' || i || '@example.com', 0, 'test', 1, 1 FROM n`);
    const outside = createContact({ name: "Unknown", email: "many33000@example.com" });
    expect((await buildDedupeReview({ tiers: [1], contactIds: [alice.id, bob.id] })).groups.map(({ confidence }) => confidence)).toEqual([0.8]);
    expect((await buildDedupeReview({ tiers: [1], contactIds: [alice.id, outside.id] })).groups.map(({ confidence }) => confidence)).toEqual([1]);
  });

  it("still merges any two contacts that somebody chose", () => {
    const [alice, bob] = family(["same", "other person"]) as [Added, Added];
    mergeContacts({ primaryContactId: alice.id, secondaryContactIds: [bob.id] });
    expect(isOne(alice, bob)).toBe(true);
  });
});
