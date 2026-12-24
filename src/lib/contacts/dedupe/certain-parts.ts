import { pauseCounter, type Paused } from "./in-slices";
import type { NameSet, NameSets } from "./known-names";
import { Linked } from "./linked";

/** The contacts that have one address, by their numbers: those of the search, the oldest first, and then the others. */
export type Address = { searched: number[]; others: number[] };

export interface Shared {
  /** The contacts of every account that several have, the oldest first. */
  accounts: { at: number }[][];
  addresses: Address[];
  namesOf: Map<number, NameSet>;
  /** How many contacts are in the search, and how many others have an address of theirs. */
  searched: number;
  others: number;
}

/** The units at an address, each with its first contact there. A unit is everybody with the same account. */
type AtAddress = Map<number, number>;

/** Finds the units at an address by their names, so that everybody with the same names is compared once. */
function byNames(units: AtAddress, namesOfUnit: Map<number, NameSet>): Map<NameSet, Set<number>> {
  const found = new Map<NameSet, Set<number>>();
  for (const unit of units.keys()) {
    const names = namesOfUnit.get(unit)!;
    const others = found.get(names);
    if (others) others.add(unit);
    else found.set(names, new Set([unit]));
  }
  return found;
}

/**
 * Says for contacts with something in common which of them are certainly one person: two contacts are
 * when `partOf` is the same for both.
 *
 * The same account is proof whatever the names are, so everybody with one is a unit. The same address
 * is proof only when the names fit. That can make a chain: a contact without a name fits Alice and
 * Bob. When not every two in a chain fit, only those stay together that fit the same others in it. So
 * the result doesn't depend on the order, and merging a part changes nothing for the rest.
 *
 * The numbers of the parts are in the order in which the chains are walked from the oldest contact on.
 * Between two parts the one with the lower number says first which contact stands for it.
 */
export function* findCertainParts(
  { accounts, addresses, namesOf, searched, others }: Shared,
  sets: NameSets,
): Paused<{ unitOf: (at: number) => number; partOf: (at: number) => number }> {
  const isTime = pauseCounter();

  const units = new Linked(searched + others);
  for (const facts of accounts) for (const { at } of facts) units.link(at, facts[0]!.at);
  const unitOf = (at: number) => units.rootOf(at);
  const namesIn = new Map<number, NameSet[]>();
  for (const [at, names] of namesOf) {
    const known = namesIn.get(unitOf(at));
    if (known) known.push(names);
    else namesIn.set(unitOf(at), [names]);
  }
  const namesOfUnit = new Map([...namesIn].map(([unit, names]) => [unit, names.length > 1 ? sets.together(names) : names[0]!]));
  yield;

  const unitsAt: AtAddress[] = [];
  const addressesOf = new Map<number, number[]>();
  for (const [address, members] of addresses.entries()) {
    const here: AtAddress = new Map();
    for (const at of [...members.searched, ...members.others]) if (!here.has(unitOf(at))) here.set(unitOf(at), at);
    unitsAt.push(here);
    for (const unit of here.keys()) {
      const known = addressesOf.get(unit);
      if (known) known.push(address);
      else addressesOf.set(unit, [address]);
    }
    if (isTime(here.size)) yield;
  }
  const waiting = unitsAt.map((here) => byNames(here, namesOfUnit));
  yield;

  /** The others at an address, numbered through all addresses. */
  const rowsAt: Map<number, number>[] = [];
  let rows = 0;
  for (const { others: here } of addresses) {
    rowsAt.push(new Map(here.map((at, i) => [at, rows + i])));
    rows += here.length;
    if (isTime(here.length)) yield;
  }
  /** The place of a pair in the order: the pairs of the search come first, and in them the older contacts. The others come by their row. */
  const placeOf = (a: number, b: number, address?: number) => {
    const [first, last] = a < b ? [a, b] : [b, a];
    return last < searched ? first * searched + last : searched ** 2 + rowsAt[address!]!.get(last)! * searched + first;
  };
  const firstPlace = new Map<number, number>();
  const have = (members: number[], address?: number) => {
    for (const at of members) {
      const other = at === members[0] ? members[1]! : members[0]!;
      firstPlace.set(unitOf(at), Math.min(firstPlace.get(unitOf(at)) ?? Infinity, placeOf(at, other, address) + (at < other ? 0 : 0.5)));
    }
  };
  for (const facts of accounts) have(facts.map(({ at }) => at));
  for (const [address, { searched: here, others: more }] of addresses.entries()) {
    if (here.length > 1) have(here);
    for (const at of more) if (here.length > 0) have([here[0]!, at], address);
    if (isTime(here.length + more.length)) yield;
  }

  // Walks every chain from its first unit on. Whoever was reached waits nowhere any more.
  const walked = new Map<number, number>();
  const chains: number[][] = [];
  const reach = (unit: number) => {
    walked.set(unit, walked.size);
    for (const address of addressesOf.get(unit) ?? []) waiting[address]!.get(namesOfUnit.get(unit)!)?.delete(unit);
  };
  for (const [start] of [...firstPlace].sort(([, a], [, b]) => a - b)) {
    if (walked.has(start)) continue;
    const chain = [start];
    reach(start);
    // The chain grows while it is read.
    for (const unit of chain) {
      const next = new Map<number, number>();
      for (const address of addressesOf.get(unit) ?? []) {
        const mine = unitsAt[address]!.get(unit)!;
        for (const [names, there] of waiting[address]!) {
          if (there.size === 0) waiting[address]!.delete(names);
          else if (yield* sets.compare(namesOfUnit.get(unit)!, names)) {
            for (const other of there) {
              const at = unitsAt[address]!.get(other)!;
              // Nobody asked about two contacts that are both not in the search.
              if (Math.min(mine, at) >= searched) continue;
              next.set(other, Math.min(next.get(other) ?? Infinity, placeOf(mine, at, address)));
              if (isTime()) yield;
            }
          }
          if (isTime()) yield;
        }
      }
      for (const [other] of [...next].sort(([, a], [, b]) => a - b)) {
        chain.push(other);
        reach(other);
      }
    }
    chains.push(chain);
    if (isTime()) yield;
  }

  /** What a unit fits in its chain, the same text for the same others. */
  const fitting = new Map<number, string>();
  for (const [at, chain] of chains.entries()) {
    const alike = new Map<NameSet, number[]>();
    for (const unit of chain) {
      const names = namesOfUnit.get(unit)!;
      const known = alike.get(names);
      if (known) known.push(unit);
      else alike.set(names, [unit]);
    }
    for (const [names, same] of alike) {
      const isAlone = same.length > 1 && !(yield* sets.compare(names, names));
      const fits: number[] = [];
      for (const other of alike.keys()) {
        if (other === names || (yield* sets.compare(names, other))) fits.push(other.id);
        if (isTime()) yield;
      }
      for (const unit of same) fitting.set(unit, isAlone ? `unit ${unit}` : `${at}: ${fits.join()}`);
    }
  }

  const parts = new Linked(searched + others, units);
  for (const here of unitsAt) {
    const alike = new Map<string, number[]>();
    for (const [unit, at] of here) {
      const known = alike.get(fitting.get(unit)!);
      // The first of them is in the search if any is, and two others alone aren't linked.
      if (!known) alike.set(fitting.get(unit)!, [unit, at]);
      else if (known[1]! < searched) parts.link(unit, known[0]!);
      if (isTime()) yield;
    }
  }
  const number = new Map<number, number>();
  for (const [unit, at] of walked) number.set(parts.rootOf(unit), Math.min(number.get(parts.rootOf(unit)) ?? Infinity, at));
  return { unitOf, partOf: (at) => number.get(parts.rootOf(unitOf(at)))! };
}
