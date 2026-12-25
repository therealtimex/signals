import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { db } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { contacts } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { eventLoopTurn } from "@/test/event-loop-turn";
import { crowded, doubtful, random, repeated, store } from "@/test/duplicate-search/crowded";
import { findDuplicateContacts as oldSearch } from "@/test/duplicate-search/old-search";
import { searchDuplicates, type FindDuplicatesOptions } from "./detect";

/** Few names, addresses, handles and employers for many contacts, so that everything collides. */
it("finds the same groups as the search that compared every two contacts", async () => {
  const seen = { groups: 0, reasons: new Set<string>(), largest: 0 };
  // In the last one it matters which of two contacts outside the search comes first.
  const seeds = [...Array.from({ length: 24 }, (_, i) => i + 1), 2060].map((seed) => ({ seed, people: crowded }));
  for (const { seed, people } of [...seeds, ...[doubtful, repeated].flatMap((people) => seeds.map(({ seed }) => ({ seed, people })))]) {
    const r = random(seed * 7919);
    store(people(2 + r.below(seed % 10 === 0 ? 160 : 45), seed));
    const ids = db.select({ id: contacts.id }).from(contacts).all().map(({ id }) => id);
    const half = ids.filter(() => r.chance(0.5));
    const most = ids.filter(() => r.chance(0.7));
    const all: FindDuplicatesOptions[] = [
      {}, { tiers: [1] }, { tiers: [1], minConfidence: 1 }, { tiers: [2] }, { tiers: [3] }, { tiers: [1, 2], minConfidence: 0.86 },
      { minConfidence: 0.65 }, { minConfidence: 0.9 }, { contactIds: half }, { contactIds: most, tiers: [1], minConfidence: 0.8 }, { limit: 3 },
    ];
    for (const options of all) {
      const old = oldSearch({ limit: 1e6, ...options });
      const { candidates, found, leftOut } = await searchDuplicates({ limit: 1e6, ...options });
      expect({ seed, people: people.name, options, groups: candidates }).toEqual({ seed, people: people.name, options, groups: old });
      expect(leftOut).toEqual({ addresses: 0, contacts: 0 });
      if (!options.limit) expect(found).toBe(old.length);
      seen.groups += old.length;
      for (const { reason, members } of old) {
        seen.reasons.add(reason.replace(/[\d.]+/, "#"));
        seen.largest = Math.max(seen.largest, members.length);
      }
    }
    await eventLoopTurn();
  }
  // Every rule had something to say, so the comparison says something too.
  expect(seen.reasons.size).toBeGreaterThanOrEqual(8);
  expect(seen.groups).toBeGreaterThan(1000);
  expect(seen.largest).toBeGreaterThan(10);
});

/** Somebody called Ann Lee at Acme with these addresses, handles and an account number. */
type Ann = { emails?: string[]; handles?: string[]; number?: string; alias?: string };
const both: Ann = { emails: ["home@example.com"], handles: ["ann"] };
/** The third one differs from the first two in one thing, and only it is linked to the last one by its name and employer. */
const third: [string, Ann[]][] = [
  ["address", [both, both, { handles: ["ann"] }, { emails: ["home@example.com"] }]],
  ["handle", [both, both, { emails: ["home@example.com"] }, { handles: ["ann"] }]],
  ["account number", [{ emails: ["home@example.com"], number: "Same" }, { emails: ["home@example.com"], number: "SAME" }, { emails: ["home@example.com"], handles: ["ann"] }, { number: "same" }]],
  ["alias", [both, both, { ...both, alias: "Bob Hill" }, { emails: ["home@example.com"], handles: ["lee"] }]],
];
it.each(third)("compares the third contact too when it has another %s than the first two", async (what, anns) => {
  resetCoreTables();
  const { id: orgId } = createOrg({ name: "Acme", source: "test" });
  let user = 0;
  const add = (name: string, { emails = [], handles = [], number, alias }: Ann, at: number) => {
    const { id } = createContact({ name, aliases: alias && JSON.stringify([alias]) });
    db.update(contacts).set({ createdAt: 1000 + at }).where(eq(contacts.id, id)).run();
    for (const value of emails) createContactChannel({ contactId: id, channelType: "email", value, source: "test" });
    for (const platformHandle of handles) createIdentity({ contactId: id, platform: "x", platformUserId: `user-${user++}`, platformHandle });
    if (number) createIdentity({ contactId: id, platform: "linkedin", platformUserId: number });
    return id;
  };
  for (const [at, ann] of anns.entries()) createContactEmployment({ contactId: add("Ann Lee", ann, at), orgId, source: "test" });
  // Links the two handles of the last case.
  if (what === "alias") add("Carl Moss", { handles: ["ann", "lee"] }, 10);

  const { candidates } = await searchDuplicates({ tiers: [1, 2] });
  expect(candidates).toEqual(oldSearch({ tiers: [1, 2] }));
  expect(candidates.map(({ tier, confidence }) => [tier, confidence])).toEqual([[2, 0.95]]);
});
