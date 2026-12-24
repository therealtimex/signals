import { isRealName, isSplitAtFirstSpace, namesFit, type PersonName } from "@/lib/platforms/gmail/same-person";
import { isClearlySame, isPartOf, readClearName, type ClearName } from "@/lib/contacts/dedupe/clear-names";

/** Two contacts with the same account or handle, or with the same email address. */
export interface SharedClaim {
  a: string;
  b: string;
  by: "account" | "address";
}

/** A name of a contact as it is compared: the shown name, and the entered one when that isn't only the shown one split in two. */
interface KnownName {
  person: PersonName;
  shown: ClearName;
  entered: ClearName | null;
  /** Those of the two that count: "Hill" doesn't next to the entered name Alice Hill. */
  telling: ClearName[];
}

function readKnownName(person: PersonName): KnownName {
  // A first name alone counts too: two contacts shown as Hill can be Bob and Alice.
  const parts = isSplitAtFirstSpace(person) ? "" : [person.firstName, person.lastName].filter(isRealName).join(" ");
  const shown = readClearName(person.name ?? "");
  const entered = parts ? readClearName(parts) : null;
  if (!entered || isPartOf(entered, shown)) return { person, shown, entered, telling: [shown] };
  return { person, shown, entered, telling: isPartOf(shown, entered) ? [entered] : [shown, entered] };
}

/**
 * Whether two names can be one person's. The imports take a contact shown as "Müller" for any of the
 * Müllers, but a merge is for good. So every name has to be clearly the same as every one of the other
 * contact, unless both contacts have the same shown and the same entered name.
 */
function canBeOne(a: KnownName, b: KnownName): boolean {
  const isSame = a.shown.text === b.shown.text && a.entered?.text === b.entered?.text;
  if (!isSame && !a.telling.every((mine) => b.telling.every((theirs) => isClearlySame(mine, theirs)))) return false;
  return namesFit(a.person, b.person) || namesFit(b.person, a.person);
}

/**
 * Whether two contacts can be one person by all names known of them: their own, and those of the
 * contacts that were merged into them. A contact without any fits everybody, and one of which `namesOf`
 * can't tell who it is (null) fits nobody. It takes every name and not just one, because "A. Hill",
 * who took over Alice Hill, isn't Anna Hill.
 */
export function createNameCheck(namesOf: (contactId: string) => PersonName[] | null): (a: string, b: string) => boolean {
  const known = new Map<string, KnownName[] | null>();
  const checked = new Map<string, boolean>();
  const realNames = (id: string) => {
    if (!known.has(id)) known.set(id, namesOf(id)?.flatMap((person) => withRealName(person).map(readKnownName)) ?? null);
    return known.get(id)!;
  };
  return (a, b) => {
    const key = a < b ? `${a} ${b}` : `${b} ${a}`;
    if (!checked.has(key)) {
      const [mine, theirs] = [realNames(a), realNames(b)];
      checked.set(key, !!mine && !!theirs && mine.every((one) => theirs.every((other) => canBeOne(one, other))));
    }
    return checked.get(key)!;
  };
}

/** The name as it can be compared, or nothing when it is empty, "Unknown" or an email address. */
function withRealName({ name, firstName, lastName }: PersonName): PersonName[] {
  if (isRealName(name)) return [{ name, firstName, lastName }];
  const known = { firstName: isRealName(firstName) ? firstName : "", lastName: isRealName(lastName) ? lastName : "" };
  const full = [known.firstName, known.lastName].filter(Boolean).join(" ");
  return full ? [{ name: full, ...known }] : [];
}

/** Puts everything that is linked, also through others, into one group. */
export function groupLinked<T>(all: Iterable<T>, links: Iterable<readonly [T, T]>): T[][] {
  const linked = new Map<T, T[]>([...all].map((one) => [one, []]));
  for (const [a, b] of links) {
    linked.get(a)!.push(b);
    linked.get(b)!.push(a);
  }
  const groups: T[][] = [];
  const seen = new Set<T>();
  for (const start of linked.keys()) {
    if (seen.has(start)) continue;
    seen.add(start);
    const group = [start];
    // The group grows while it is read.
    for (const one of group) {
      for (const next of linked.get(one)!) {
        if (seen.has(next)) continue;
        seen.add(next);
        group.push(next);
      }
    }
    groups.push(group);
  }
  return groups;
}

/**
 * Says for contacts with something in common which of them are certainly one person: two contacts are
 * when the returned function gives the same part for both.
 *
 * The same account is proof whatever the names are. The same address is proof only when the names fit.
 * That can make a chain: a contact without a name fits Alice and Bob. When not every two in a chain
 * fit, only those stay together that fit the same others in it. So the result doesn't depend on the
 * order, and merging a part changes nothing for the rest.
 */
export function findCertainParts(claims: SharedClaim[], fits: (a: string, b: string) => boolean): (contactId: string) => number {
  const contacts = new Set(claims.flatMap(({ a, b }) => [a, b]));
  const byAccount = claims.flatMap(({ a, b, by }) => (by === "account" ? [[a, b] as const] : []));
  // One unit is everybody with the same account.
  const units = groupLinked(contacts, byAccount);
  const unitOf = new Map(units.flatMap((unit) => unit.map((id) => [id, unit] as const)));

  const unitsFit = (left: string[], right: string[]) => left === right || left.every((a) => right.every((b) => fits(a, b)));
  const links = claims.flatMap(({ a, b, by }) => {
    const [left, right] = [unitOf.get(a)!, unitOf.get(b)!];
    return by === "address" && left !== right && unitsFit(left, right) ? [[left, right] as const] : [];
  });

  const partOf = new Map<string, number>();
  let parts = 0;
  const keepTogether = (group: string[][]) => {
    parts += 1;
    for (const id of group.flat()) partOf.set(id, parts);
  };
  const fitsInChain = new Map<string[], string>();
  for (const chain of groupLinked(units, links)) {
    for (const unit of chain) {
      fitsInChain.set(unit, chain.map((other) => (unitsFit(unit, other) ? "1" : "0")).join(""));
    }
    if (chain.every((unit) => !fitsInChain.get(unit)!.includes("0"))) {
      keepTogether(chain);
      continue;
    }
    const inChain = new Set(chain);
    const alike = links.filter(([left, right]) => inChain.has(left) && fitsInChain.get(left) === fitsInChain.get(right));
    groupLinked(chain, alike).forEach(keepTogether);
  }
  return (contactId) => partOf.get(contactId)!;
}
