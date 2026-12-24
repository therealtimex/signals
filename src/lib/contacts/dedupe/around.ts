import type { FindDuplicatesOptions } from "./detect";
import { findExactMatches } from "./exact-matches";
import { pauseCounter, type Paused } from "./in-slices";
import { Linked } from "./linked";
import { readAccountHolders, readFacts, readNewHolders, type ContactFacts } from "./scan-facts";

/** Says with whom some contacts have to be compared. Reads what is new each time it is asked. */
export type Around = (contactIds: string[]) => Paused<string[]>;

/** What links two contacts: the kind, how it is named in a key, and its values. */
const linksOf = ({ emailKeys, handleKeys, claimKeys }: ContactFacts) => [["address", emailKeys], ["handle", handleKeys], ["account", claimKeys]] as const;

const isOlder = (a: ContactFacts, b: ContactFacts) => a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.contactId < b.contactId);

/**
 * Says for some contacts which ones have to be compared together with them to get the same groups as
 * from a search of all: everybody with a shared address or account, also through others. So it matters
 * who shares an account with somebody who only has the same address. With `oldest` only the contacts of
 * such a search are given, because it knew the others by their address alone.
 *
 * Who is linked to whom is read once, because that takes a while for many contacts. Each time it is
 * asked, it reads what the contacts have by now, and who else has got it since. Somebody who isn't
 * linked any more is still given, which changes no group.
 */
export function* findAround({ oldest = Infinity }: Pick<FindDuplicatesOptions, "oldest">): Paused<Around> {
  const isTime = pauseCounter();
  const since = Math.floor(Date.now() / 1000);
  const { all } = yield* readFacts(new Set([1]));
  // It takes the addresses away that too many names have. They link nobody.
  yield* findExactMatches(all, true);

  const linked = new Linked(all.length);
  const firstWith = new Map<string, number>();
  for (const fact of all) {
    for (const [kind, values] of linksOf(fact)) {
      for (const value of values) {
        const key = `${kind} ${value}`;
        const first = firstWith.get(key);
        if (first === undefined) firstWith.set(key, fact.at);
        else linked.link(fact.at, first);
      }
    }
    if (isTime()) yield;
  }

  const around = new Map<number, string[]>();
  for (const { at, contactId } of all.slice(0, oldest)) {
    const root = linked.rootOf(at);
    const others = around.get(root);
    if (others) others.push(contactId);
    else around.set(root, [contactId]);
    if (isTime()) yield;
  }
  const last = all[oldest - 1];
  const isSearched = (fact: ContactFacts) => !last || !isOlder(last, fact);

  return function* (contactIds) {
    const isTime = pauseCounter();
    const found: string[] = [];
    const known = new Set(contactIds);
    const newOnes = (ids: Iterable<string>) => [...ids].filter((id) => !known.has(id) && known.add(id));
    for (let next = contactIds; next.length > 0; ) {
      const keys = { address: new Set<string>(), handle: new Set<string>(), account: new Set<string>() };
      // First everybody who was linked already, because looking for new ones goes through all accounts.
      while (next.length > 0) {
        const roots = new Set<number>();
        for (const fact of (yield* readFacts(new Set([1]), { contactIds: next })).all) {
          if (!isSearched(fact)) continue;
          found.push(fact.contactId);
          for (const [kind, values] of linksOf(fact)) {
            for (const value of values) {
              keys[kind].add(value);
              const first = firstWith.get(`${kind} ${value}`);
              if (first !== undefined) roots.add(linked.rootOf(first));
            }
          }
          if (isTime()) yield;
        }
        next = newOnes([...roots].flatMap((root) => around.get(root) ?? []));
      }
      next = newOnes([...(yield* readNewHolders(keys.address, since)), ...(yield* readAccountHolders(keys.account, keys.handle))]);
    }
    return found;
  };
}
