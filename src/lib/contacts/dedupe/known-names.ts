import { isRealName, isSplitAtFirstSpace, namesFit, type PersonName } from "@/lib/platforms/gmail/same-person";
import { isClearlySame, isPartOf, readClearName, type ClearName } from "./clear-names";
import { atOnce, pauseCounter, type Paused } from "./in-slices";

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

/** The name of a contact as it is shown, in one form for each way to write it. Empty when it is none, such as "Unknown". */
export const shownName = (name: string | null | undefined): string => (isRealName(name) ? name!.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim() : "");

/** All names known of one contact, or of several with one account. Contacts with the same names have the same set. */
export type NameSet = {
  id: number;
  names: KnownName[] | null;
  /** The same for the same names in another case, or with the first and the last name entered too. */
  text: string;
};

/**
 * Compares sets of names, every two of them once, however many contacts have them. It takes every
 * name and not just one, because "A. Hill", who took over Alice Hill, isn't Anna Hill. No name at all
 * fits everybody, and null, when it can't be told who one of them is, nobody.
 */
export class NameSets {
  private readonly known = new Map<string, NameSet>();
  private readonly checked = new Map<number, boolean>();
  private readonly isTime = pauseCounter();

  of(names: PersonName[] | null): NameSet {
    return this.add(names?.flatMap(withRealName) ?? null, readKnownName);
  }

  together(sets: NameSet[]): NameSet {
    const names = new Map(sets.flatMap((set) => set.names ?? []).map((one) => [one.person, one]));
    return this.add(sets.some((set) => !set.names) ? null : [...names.keys()], (person) => names.get(person)!);
  }

  /** Whether two sets fit. It pauses too, because contacts with many merged ones have many names. */
  *compare(a: NameSet, b: NameSet): Paused<boolean> {
    const key = Math.min(a.id, b.id) * 2 ** 26 + Math.max(a.id, b.id);
    const known = this.checked.get(key);
    if (known !== undefined) return known;
    let isFit = !!a.names && !!b.names;
    for (const one of a.names ?? []) {
      for (const other of b.names ?? []) {
        if (!isFit) break;
        isFit = canBeOne(one, other);
        // Two names take longer than the other steps, about 0.1 ms.
        if (this.isTime(10)) yield;
      }
    }
    this.checked.set(key, isFit);
    return isFit;
  }

  /** The same without a pause, for sets that were mostly compared before. */
  fit(a: NameSet, b: NameSet): boolean {
    return atOnce(this.compare(a, b));
  }

  private add(people: PersonName[] | null, read: (person: PersonName) => KnownName): NameSet {
    const byKey = new Map(people?.map((one) => [JSON.stringify([one.name, one.firstName, one.lastName]), one]));
    const key = people ? [...byKey.keys()].sort().join() : "null";
    let set = this.known.get(key);
    if (!set) {
      const names = people && [...byKey.values()].map(read);
      const text = JSON.stringify(names && [...new Set(names.map(({ shown, entered }) => `${shown.text}\n${entered?.text ?? ""}`))].sort());
      this.known.set(key, (set = { id: this.known.size, names, text }));
    }
    return set;
  }
}

/** The name as it can be compared, or nothing when it is empty, "Unknown" or an email address. */
function withRealName({ name, firstName, lastName }: PersonName): PersonName[] {
  if (isRealName(name)) return [{ name, firstName, lastName }];
  const known = { firstName: isRealName(firstName) ? firstName : "", lastName: isRealName(lastName) ? lastName : "" };
  const full = [known.firstName, known.lastName].filter(Boolean).join(" ");
  return full ? [{ name: full, ...known }] : [];
}
