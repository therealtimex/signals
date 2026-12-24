import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { db } from "@/lib/db/client";
import { createContact, deleteContact, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { contactChannels, contacts } from "@/lib/db/schema";
import { needsOwnDecision } from "@/lib/workflows/dedupe-template";
import { resetCoreTables } from "@/test/db";
import { findDuplicateContacts as oldSearch } from "@/test/duplicate-search/old-search";
import { search, searchDuplicates, type DuplicateCandidate } from "./detect";
import { readGroupStates } from "./group-state";
import { atOnce } from "./in-slices";
import { mergeContacts, resolveSurvivingContactId } from "./merge";
import { buildDedupeReview, review, type DedupeReviewGroup } from "./review";
import { runDedupeMerge } from "./run-merge";

const HOME = "home@example.com";
type Person = { id: string; name: string; email?: string; createdAt?: number; firstName?: string; lastName?: string; aliases?: string };

/** Many contacts at once; one by one they would take a minute. */
function add(people: Person[]): void {
  db.transaction((tx) => {
    for (let at = 0; at < people.length; at += 500) {
      const page = people.slice(at, at + 500);
      tx.insert(contacts).values(page.map(({ email: _, createdAt = 1000, ...one }) => ({ ...one, createdAt }))).run();
      const channels = page.filter(({ email }) => email).map(({ id, email }) => ({ id: `mail-${id}`, contactId: id, channelType: "email" as const, value: email!, valueNormalized: email!, source: "test" }));
      if (channels.length > 0) tx.insert(contactChannels).values(channels).run();
    }
  });
}
/** So many people with names that don't fit each other. */
const strangers = (count: number, email?: string, from = 0): Person[] =>
  Array.from({ length: count }, (_, i) => {
    const letters = [i + from, Math.floor((i + from) / 26), Math.floor((i + from) / 676)].map((n) => String.fromCharCode(97 + (n % 26))).join("");
    return { id: `s${i + from}`, name: `Q${letters}q Z${letters}z`, email };
  });
const twins = (email = "ann@example.com", createdAt = 2000): Person[] => ["ann1", "ann2"].map((id) => ({ id, name: "Ann Lee", email, createdAt }));
const membersOf = (groups: { members: { contactId: string }[] }[]) => groups.map(({ members }) => members.map(({ contactId }) => contactId).sort());

beforeEach(resetCoreTables);

describe("all contacts", () => {
  it("are compared, not only the oldest 5,000", async () => {
    add([...strangers(5200), ...twins()]);
    const { candidates, found, searched, notSearched } = await searchDuplicates();
    expect(membersOf(candidates)).toEqual([["ann1", "ann2"]]);
    expect([found, searched, notSearched]).toEqual([1, 5202, 0]);
  });

  it("are counted, and so are the groups that aren't shown", async () => {
    add(["a", "b", "c"].flatMap((id) => [1, 2].map((n) => ({ id: `${id}${n}`, name: "Ann Lee", email: `${id}@example.com` }))));
    const { candidates, found, searched } = await searchDuplicates({ tiers: [1], limit: 2 });
    expect([candidates.length, found, searched]).toEqual([2, 3, 6]);
  });

  it("other work runs in between, and the search ends when nobody wants it", async () => {
    add(strangers(3000, HOME));
    // Every step takes a whole slice by this clock, however fast the computer is.
    let time = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (time += 20));
    onTestFinished(() => clock.mockRestore());
    const stop = new AbortController();
    let turns = 0;
    const tick = () => (++turns === 3 ? stop.abort() : void setImmediate(tick));
    setImmediate(tick);
    await expect(searchDuplicates({}, stop.signal)).rejects.toThrow("aborted");
    expect(turns).toBe(3);
  });
});

describe("only the oldest contacts", () => {
  it("are compared, and the others are counted", async () => {
    add([...strangers(5), ...twins()]);
    const { candidates, searched, notSearched } = await searchDuplicates({ oldest: 5 });
    expect([candidates, searched, notSearched]).toEqual([[], 5, 2]);
  });

  it("a newer contact with the same address still counts", async () => {
    add([...twins(HOME), { id: "bob", name: "Bob Hill", email: HOME, createdAt: 3000 }, { id: "nameless", name: "Unknown", email: HOME, createdAt: 1000 }]);
    const { candidates } = await searchDuplicates({ tiers: [1], oldest: 3 });
    // The nameless one can be Bob too, who isn't in the search.
    expect(candidates.map(({ confidence }) => confidence)).toEqual([1, 0.8]);
    expect(membersOf(candidates)[0]).toEqual(["ann1", "ann2"]);
  });
});

describe("an address with very many contacts", () => {
  it.each([[200, 0], [201, 1]])("%i different names", async (names, leftOut) => {
    add([...strangers(names, HOME), ...twins()]);
    const result = await searchDuplicates({ tiers: [1] });
    expect(result.leftOut).toEqual({ addresses: leftOut, contacts: leftOut * names });
    if (leftOut) expect(result.found).toBe(1);
    else expect(result.candidates).toEqual(oldSearch({ tiers: [1] }));
    expect(membersOf(result.candidates)[0]).toEqual(["ann1", "ann2"]);
  });

  it("contacts without a name are one name", async () => {
    add([...strangers(199, HOME), ...["", "Unknown", "x@example.com"].map((name, i) => ({ id: `n${i}`, name, email: HOME }))]);
    expect((await searchDuplicates({ tiers: [1] })).leftOut.addresses).toBe(0);
    add([{ id: "one more", name: "Bob Hill", email: HOME }]);
    expect((await searchDuplicates({ tiers: [1] })).leftOut).toEqual({ addresses: 1, contacts: 203 });
  });

  it("a name counts once, however it is written and entered", async () => {
    const people = strangers(190, HOME);
    const again = people.flatMap(({ id, name, email }) => {
      const [firstName, lastName] = name.split(" ");
      return [{ id: `${id}-loud`, name: `${firstName}  ${lastName}`.toUpperCase(), email }, { id: `${id}-full`, name, email, firstName, lastName }];
    });
    add([...people, ...again]);
    const { candidates, leftOut } = await searchDuplicates({ tiers: [1], minConfidence: 1, limit: 200 });
    expect(leftOut.addresses).toBe(0);
    const groups = membersOf(candidates);
    expect(people.filter(({ id }) => !groups.some((ids) => [id, `${id}-loud`, `${id}-full`].every((one) => ids.includes(one))))).toEqual([]);
  });

  const withAlias = (count: number, name: string) => strangers(count, HOME).map((one) => ({ ...one, name, aliases: JSON.stringify([one.name]) }));

  it("aliases are no names of their own", async () => {
    // Nobody can be one person with another one of these, because the aliases differ.
    add([...withAlias(201, "Ann Lee"), { id: "bob1", name: "Bob Hill", email: HOME }, { id: "bob2", name: "Bob Hill", email: HOME }]);
    const { candidates, leftOut } = await searchDuplicates({ tiers: [1], minConfidence: 1 });
    expect([membersOf(candidates), leftOut.addresses]).toEqual([[["bob1", "bob2"]], 0]);
  });

  it.each([[400, 0], [401, 1]])("%i contacts of one name with an alias each", async (count, leftOut) => {
    add(withAlias(count, "Unknown"));
    const result = await searchDuplicates({ tiers: [1], limit: 1 });
    expect(result.leftOut).toEqual({ addresses: leftOut, contacts: leftOut * count });
  }, 30_000);

  it("names count that aren't in the search", async () => {
    add([...twins(HOME, 1), ...strangers(150, HOME), ...strangers(100, HOME, 150).map((one) => ({ ...one, createdAt: 5000 }))]);
    for (const part of [{ oldest: 152 }, { contactIds: ["ann1", "ann2"] }]) {
      expect(await searchDuplicates({ tiers: [1], ...part })).toMatchObject({ found: 0, leftOut: { addresses: 1, contacts: 252 } });
    }
  });

  it("one name on 3,000 contacts is one group", async () => {
    add(Array.from({ length: 3000 }, (_, i) => ({ id: `a${i}`, name: "Ann Lee", email: HOME })));
    const { candidates, leftOut } = await searchDuplicates({ tiers: [1] });
    expect([candidates.length, candidates[0]!.members.length, candidates[0]!.confidence, leftOut.addresses]).toEqual([1, 3000, 1, 0]);
  }, 30_000);

  it("15,000 names: the search ends, and the contacts are still found by everything else", async () => {
    add([...strangers(15_000, HOME), ...twins(), { id: "eve1", name: "Eve Dahl", email: HOME }, { id: "eve2", name: "Eva Dahl", email: HOME }]);
    for (const [i, contactId] of ["eve1", "eve2"].entries()) createIdentity({ contactId, platform: "x", platformUserId: `${i}`, platformHandle: "evedahl" });
    const { candidates, found, leftOut } = await searchDuplicates();
    expect(leftOut).toEqual({ addresses: 1, contacts: 15_002 });
    expect(found).toBe(2);
    expect(membersOf(candidates).sort()).toEqual([["ann1", "ann2"], ["eve1", "eve2"]]);
    expect(candidates.map(({ reason }) => reason).sort()).toEqual(["Shared normalized email address", "Shared platform handle on the same platform"]);
  }, 60_000);
});

describe("an address that too many names had, until a merge took one away", () => {
  const VERY_MANY = "none@example.com";
  /** The contact in the middle has that address too, and through it others who say that it can be somebody else. */
  const people = () => {
    add([...strangers(198, VERY_MANY), { id: "a", name: "Alice Beth Hill", email: "w@example.com" }, { id: "b", name: "Alice Hill", email: "w@example.com" },
      { id: "c", name: "Alice Hill", email: VERY_MANY }, { id: "e", name: "Alice Carl Hill", email: "u@example.com" }, { id: "zoe1", name: "Zoe Adler", email: VERY_MANY }, { id: "zoe2", name: "Z. Adler", email: VERY_MANY }]);
    db.insert(contactChannels).values([["b", VERY_MANY], ["c", "u@example.com"]].map(([contactId, value]) => ({ id: `more-${contactId}`, contactId: contactId!, channelType: "email" as const, value: value!, valueNormalized: value!, source: "test" }))).run();
    for (const contactId of ["zoe1", "zoe2"]) createIdentity({ contactId, platform: "x", platformUserId: contactId, platformHandle: "zoe" });
    // All of this was there long before.
    for (const table of [contacts, contactChannels]) db.update(table).set({ updatedAt: 1000 }).run();
  };
  const alice = { primaryContactId: "a", secondaryContactIds: ["b"] };
  const zoe = { primaryContactId: "zoe1", secondaryContactIds: ["zoe2"] };

  it("counts again for the next group", async () => {
    people();
    expect((await searchDuplicates({ tiers: [1], minConfidence: 1 })).candidates.map(({ confidence, members }) => [confidence, members.length])).toEqual([[1, 2], [1, 2], [1, 2]]);
    expect(await runDedupeMerge({ groups: [zoe, alice], foundWith: { tiers: [1] } })).toMatchObject({ groups: [{ ok: true }, { ok: false, errorCode: "group_changed" }] });
    // As a new search says.
    expect((await searchDuplicates({ tiers: [1], minConfidence: 1 })).leftOut.addresses).toBe(0);
    expect((await searchDuplicates({ tiers: [1] })).candidates.find(({ members }) => members.some(({ contactId }) => contactId === "a"))!.confidence).toBeLessThan(1);
  });

  it("stays out as long as there are too many", async () => {
    people();
    add([{ id: "one more", name: "Bob Hill", email: VERY_MANY }]);
    expect(await runDedupeMerge({ groups: [zoe, alice], foundWith: { tiers: [1] } })).toMatchObject({ merged: 2, failed: 0 });
  });
});

it.each([undefined, "Acme"])("10,000 contacts called LinkedIn Member are one group, employer %s", async (employer) => {
  add(Array.from({ length: 10_000 }, (_, i) => ({ id: `m${i}`, name: "LinkedIn Member" })));
  if (employer) {
    const { id: orgId } = createOrg({ name: employer, source: "test" });
    db.run(sql`INSERT INTO contact_employments (id, contact_id, org_id, is_current, source) SELECT 'job-' || id, id, ${orgId}, 1, 'test' FROM contacts`);
  }
  const { candidates, found } = await searchDuplicates({ tiers: [1, 2] });
  expect([found, candidates[0]!.members.length, candidates[0]!.confidence]).toEqual([1, 10_000, employer ? 0.95 : 0.85]);
});

describe("a contact that changes during the search", () => {
  const people = () => ["Ann Lee", "Ann Lee", "Bo Dahl", "Bo Dahl"].map((name, i) => createContact({ name, email: `p${i >> 1}@example.com` }).id);
  const change = {
    deleted: ([, gone]: string[]) => deleteContact(gone!),
    merged: ([kept, gone]: string[]) => mergeContacts({ primaryContactId: kept!, secondaryContactIds: [gone!] }),
  };

  it.each([
    ["deleted", "search"],
    ["merged", "search"],
    ["deleted", "review"],
    ["merged", "review"],
  ] as const)("is left out when it is %s in any pause of the %s", (what, where) => {
    let pauses = Infinity;
    for (let at = 0; at < pauses; at++) {
      resetCoreTables();
      const ids = people();
      const work: Generator<void, { found: number; groups?: DuplicateCandidate[]; candidates?: DuplicateCandidate[] }, void> = where === "search" ? search({}) : review({});
      let step = work.next();
      let done = 0;
      while (!step.done) {
        if (done++ === at) change[what](ids);
        step = work.next();
      }
      pauses = done;
      expect([at, membersOf(step.value.groups ?? step.value.candidates!), step.value.found]).toEqual([at, [[ids[2]!, ids[3]!].sort()], 1]);
    }
    expect(pauses).toBeGreaterThan(8);
  });

  it.each([
    ["name", { name: "Bob Hill", firstName: "Bob", lastName: "Hill" }],
    ["alias", { aliases: JSON.stringify(["Bob Hill"]) }],
  ])("isn't merged as the one it was when it gets a new %s in any pause of the review", async (what, change) => {
    let pauses = Infinity;
    for (let at = 0; at < pauses; at++) {
      resetCoreTables();
      const [alice, nameless] = ["Alice Hill", "Unknown"].map((name) => createContact({ name, email: HOME }).id) as [string, string];
      const work = review({});
      let step = work.next();
      let done = 0;
      while (!step.done) {
        if (done++ === at) updateContact(nameless, change);
        step = work.next();
      }
      pauses = done;
      const { groups } = step.value;
      // Whoever is shown has the name of the comparison.
      if (what === "name") for (const { members, confidence } of groups) expect(members.some(({ name }) => name === "Bob Hill")).toBe(confidence < 1);
      const clear = groups.flatMap((group) => (needsOwnDecision(group) ? [] : [{ ...group, isClear: true }]));
      if (clear.length > 0) await runDedupeMerge({ groups: clear });
      expect([at, resolveSurvivingContactId(alice), resolveSurvivingContactId(nameless)]).toEqual([at, alice, nameless]);
    }
    expect(pauses).toBeGreaterThan(8);
  });

  it("isn't on a card under its old name with the state of its new one, in any pause of the review and however sure the search is", () => {
    let pauses = Infinity;
    let shown = 0;
    for (let at = 0; at < pauses; at++) {
      resetCoreTables();
      const both = ["Alice Hill", "Alice Hill"].map((name) => createContact({ name, email: HOME }).id);
      const work = review({ tiers: [1] });
      let step = work.next();
      let done = 0;
      while (!step.done) {
        if (done++ === at) updateContact(both[1]!, { name: "Alice Mary Hill", firstName: "Alice Mary", lastName: "Hill" });
        step = work.next();
      }
      pauses = done;
      const { groups, found } = step.value;
      expect([at, found, groups.some(needsOwnDecision)]).toEqual([at, groups.length, false]);
      const [stateNow] = atOnce(readGroupStates([both]));
      for (const { members, state } of groups) {
        shown += 1;
        if (state === stateNow) expect([at, members.find(({ contactId }) => contactId === both[1])?.name]).toEqual([at, "Alice Mary Hill"]);
      }
    }
    expect(pauses).toBeGreaterThan(8);
    expect(shown).toBeGreaterThan(0);
  });

  const uncertain: [string, (nameless: string) => void][] = [
    ["loses the address", (nameless) => db.delete(contactChannels).where(eq(contactChannels.contactId, nameless)).run()],
    ["gets another alias", (nameless) => updateContact(nameless, { aliases: JSON.stringify(["Carl Moss"]) })],
    ["gets another name", (nameless) => updateContact(nameless, { name: "Bob Hill", firstName: "Bob", lastName: "Hill" })],
    ["takes somebody over", (nameless) => mergeContacts({ primaryContactId: nameless, secondaryContactIds: [createContact({ name: "Carl Moss" }).id] })],
    ["gets an account of the other one", (nameless) => createIdentity({ contactId: nameless, platform: "x", platformUserId: "2", platformHandle: "alice" })],
  ];
  // When something else is written first, all is compared a second time, and the change can come then too.
  const cases = uncertain.flatMap(([what, change]) => [false, true].map((isBusy) => ({ what, change, isBusy })));
  it.each(cases)("isn't on a card to decide about as the one it was when it $what in any pause of the review, other writes: $isBusy", ({ what, change, isBusy }) => {
    let pauses = Infinity;
    let shown = 0;
    for (let at = 0; at < pauses; at++) {
      resetCoreTables();
      const [alice, nameless, bob] = ["Alice Hill", "Unknown", "Bob Hill"].map((name) => createContact({ name, email: HOME }).id) as [string, string, string];
      createIdentity({ contactId: alice, platform: "x", platformUserId: "1", platformHandle: "alice" });
      const work = review({ tiers: [1] });
      let step = work.next();
      let done = 0;
      while (!step.done) {
        if (isBusy && done === 0) updateContact(bob, { headline: "New" });
        if (done++ === at) change(nameless);
        step = work.next();
      }
      pauses = done;
      expect([at, step.value.found]).toEqual([at, step.value.groups.length]);
      const cardOf = (groups: DedupeReviewGroup[]) => groups.find(({ members }) => members.length === 2 && [alice, nameless].every((id) => members.some(({ contactId }) => contactId === id)));
      const card = cardOf(step.value.groups);
      if (!card || !needsOwnDecision(card)) continue;
      // Either it is what a new search shows now, or its state is an older one, and the merge refuses it.
      if (atOnce(readGroupStates([[alice, nameless]]))[0] !== card.state) continue;
      shown += 1;
      const now = cardOf(atOnce(review({ tiers: [1] })).groups);
      expect({ at, reason: card.reason, confidence: card.confidence, state: card.state }).toEqual({ at, reason: now?.reason, confidence: now?.confidence, state: now?.state });
    }
    expect(pauses).toBeGreaterThan(8);
    if (what === "gets another alias") expect(shown).toBeGreaterThan(0);
  });

  it("the other cards to decide about stay when something is written all the time", () => {
    const [alice] = ["Alice Hill", "Bob Hill"].map((name) => createContact({ name, email: HOME }).id);
    const work = review({ tiers: [1] });
    let step = work.next();
    for (let n = 0; !step.done; n++, step = work.next()) updateContact(alice!, { headline: `Headline ${n}` });
    expect([step.value.groups.length, step.value.found]).toEqual([1, 1]);
  });
});

it("the panel shows a group with more contacts than SQLite takes values", async () => {
  add([...Array.from({ length: 33_000 }, (_, i) => ({ id: `a${i}`, name: "Ann Lee", email: HOME })), ...twins()]);
  const { groups, found } = await buildDedupeReview({ tiers: [1] });
  expect([groups.map(({ members }) => members.length).sort(), found]).toEqual([[2, 33_000], 2]);
  expect(groups.flatMap(({ members }) => members).filter(({ email }) => !email)).toEqual([]);
}, 30_000);
