import { expect, it } from "vitest";
import { db } from "@/lib/db/client";
import { contacts } from "@/lib/db/schema";
import { crowded, doubtful, random, store } from "@/test/duplicate-search/crowded";
import { findDuplicateContacts as oldSearch } from "@/test/duplicate-search/old-search";
import { searchDuplicates, type FindDuplicatesOptions } from "./detect";

/** Few names, addresses, handles and employers for many contacts, so that everything collides. */
it("finds the same groups as the search that compared every two contacts", async () => {
  const seen = { groups: 0, reasons: new Set<string>(), largest: 0 };
  // In the last one it matters which of two contacts outside the search comes first.
  const seeds = [...Array.from({ length: 24 }, (_, i) => i + 1), 2060].map((seed) => ({ seed, people: crowded }));
  for (const { seed, people } of [...seeds, ...seeds.map(({ seed }) => ({ seed, people: doubtful }))]) {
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
  }
  // Every rule had something to say, so the comparison says something too.
  expect(seen.reasons.size).toBeGreaterThanOrEqual(8);
  expect(seen.groups).toBeGreaterThan(1000);
  expect(seen.largest).toBeGreaterThan(10);
}, 60_000);
