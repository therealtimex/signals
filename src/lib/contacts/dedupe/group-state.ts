import { createHash } from "node:crypto";
import { parseContactAliases } from "@/lib/contact-aliases";
import { isSplitAtFirstSpace } from "@/lib/platforms/gmail/same-person";
import { pauseCounter, type Paused } from "./in-slices";
import { readFacts, readNames, withMerged, type NamedContact } from "./scan-facts";

const text = (value: string | null) => value?.trim() ?? "";
/** An import enters the first and the last name of "Alice Hill" too, which says nothing new. */
const entered = (one: NamedContact) => (isSplitAtFirstSpace(one) ? ["", ""] : [text(one.firstName), text(one.lastName)]);

/**
 * What says for each group that its contacts are one person, as a short text that is another one when it
 * has changed: every name known of them, who was merged into them, and the addresses and accounts that
 * several of them have. Nothing else counts, so a new company or picture doesn't change it.
 */
export function* readGroupStates(groups: string[][]): Paused<string[]> {
  const contactIds = [...new Set(groups.flat())];
  if (contactIds.length === 0) return groups.map(() => "");
  const facts = new Map((yield* readFacts(new Set([1]), { contactIds })).all.map((fact) => [fact.contactId, fact]));
  const { rows, merged } = yield* readNames(contactIds);
  const isTime = pauseCounter();
  const states: string[] = [];
  for (const ids of groups) {
    const names: string[][] = [];
    const owners = new Map<string, string[]>();
    for (const id of [...new Set(ids)].sort()) {
      const [fact, row] = [facts.get(id), rows.get(id)];
      if (!fact || !row) continue;
      names.push(withMerged(row, merged).map((one) => JSON.stringify([one.id, text(one.name), entered(one), parseContactAliases(one.aliases).sort()])).sort());
      for (const kind of ["emailKeys", "handleKeys", "claimKeys"] as const) {
        for (const value of fact[kind]) {
          const key = `${kind} ${value}`;
          const others = owners.get(key);
          if (others) others.push(id);
          else owners.set(key, [id]);
        }
      }
      if (isTime()) yield;
    }
    const shared = [...owners].flatMap((one) => (one[1].length > 1 ? [JSON.stringify(one)] : [])).sort();
    states.push(createHash("sha256").update(JSON.stringify([names, shared])).digest("hex"));
    yield;
  }
  return states;
}
