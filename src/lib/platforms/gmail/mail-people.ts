import { isRoleAccountEmail } from "@/lib/contacts/dedupe/normalize";
import { createContact } from "@/lib/db/queries/contacts";
import type { CreationProvenance } from "@/lib/db/creation-provenance-input";
import { contactsWithChannel, createCardMatcher, personAt, type CardMatcher, type KnownContact, type MergedNames } from "@/lib/platforms/gmail/find-known-contact";
import { countFullWords, fullNameOf, hasFullName, hasRealName, isRealName, isSameName, namesFit } from "@/lib/platforms/gmail/same-person";
import { takeNameOf } from "@/lib/platforms/gmail/update-known-contact";

/**
 * A family or an assistant shares an address with a few people. An address with more names than this is
 * a list or a notification service that writes in the name of others, and every one of them would
 * become a contact.
 */
export const MAX_CONTACTS_PER_ADDRESS = 4;

/**
 * An address with more spellings than this counts like a shared mailbox before any two of them are
 * compared: comparing hundreds of names with each other would stop the whole app for minutes.
 */
export const MAX_NAMES_PER_ADDRESS = 50;

/**
 * An address from which a service writes in the name of many people, such as drive-shares-dm-noreply@ or
 * notifications@. `isRoleAccountEmail` doesn't know them, and the search for duplicates uses that one too.
 */
const NOTIFICATIONS =
  /noreply|donotreply|(?<![a-z])(?:no|do[-_.]?not)[-_.]reply|(?<![a-z])(?:notifications?|notify|alerts?|invitations?|newsletters?|digest|bounces?|mailer-daemon)(?![a-z])/i;
const isForManyPeople = (email: string) => isRoleAccountEmail(email) || NOTIFICATIONS.test(email.split("@")[0]!);

/** Whether two names in mail can be one person's. Unlike two cards, "Jane" and "Jane Hill" are usually the same one. */
const fit = (a: string, b: string) => a === b || namesFit({ name: a }, { name: b }) || namesFit({ name: b }, { name: a });

/**
 * The best name for a contact first: a first and a last name, then without a comma, then the shortest,
 * so without "via Docs". The rest only makes the choice independent of the order of the messages.
 */
const bestFirst = (names: string[]) =>
  [...names].sort(
    (a, b) =>
      Math.min(countFullWords(b), 2) - Math.min(countFullWords(a), 2) ||
      Number(a.includes(",")) - Number(b.includes(",")) ||
      a.length - b.length ||
      (a < b ? 1 : -1),
  );

/** Whether there are more people behind these names than `limit`, without comparing every pair of a long list. */
function areMoreThan(limit: number, names: string[]): boolean {
  const people: string[] = [];
  for (const name of bestFirst(names)) {
    if (people.some((one) => fit(one, name))) continue;
    people.push(name);
    if (people.length > limit) return true;
  }
  return people.length > limit;
}

/**
 * One name for each person. A short name that fits two different people, as J. Hill does Jane and John,
 * is nobody's. A first and a last name always say who it is: "Jane Hill via Docs" and "Jane Hill via Jira"
 * don't fit each other, but with Jane Hill there they are all her.
 */
function peopleIn(names: string[]): string[] {
  const clear = names.filter((name) => {
    if (countFullWords(name) > 1) return true;
    const fitting = names.filter((other) => fit(name, other));
    return fitting.every((a) => fitting.every((b) => fit(a, b)));
  });
  const people: string[] = [];
  for (const name of bestFirst(clear)) {
    if (!people.some((one) => fit(one, name))) people.push(name);
  }
  return people;
}

/** The contact a name at an address belongs to, null when nobody there has that name, undefined when it isn't clear. */
function whoIs(matcher: CardMatcher, email: string, name: string | null): KnownContact | null | undefined {
  const found = matcher.find(personAt({ name }, email));
  if (found.kind === "known") return found.contact;
  if (found.kind === "new") return null;
  // A contact that is known only by the address fits everybody, so it doesn't stand against somebody with a name.
  const named = isRealName(name) ? found.fitting.filter(matcher.isNamed) : [];
  return named.length === 1 ? named[0] : undefined;
}

/** `withKnownAddress`: how many of the added contacts have the address of another one, which may have been added with them. */
type Added = { added: number; named: number; withKnownAddress: number };

function addMissingAt(email: string, names: string[], provenance: CreationProvenance, merged?: MergedNames): Added {
  const known = contactsWithChannel("email", [email]);
  const real = names.filter(isRealName);
  const add = (name: string) => createContact({ name, email }, provenance);
  if (real.length > MAX_NAMES_PER_ADDRESS) {
    if (known.length > 0) return { added: 0, named: 0, withKnownAddress: 0 };
    add(bestFirst(real)[0]!);
    return { added: 1, named: 0, withKnownAddress: 0 };
  }

  const matcher = createCardMatcher(merged);
  const missing: string[] = [];
  const byContact = new Map<string, string[]>();
  for (const name of real) {
    const contact = whoIs(matcher, email, name);
    if (contact === null) missing.push(name);
    if (contact) byContact.set(contact.id, [...(byContact.get(contact.id) ?? []), name]);
  }

  // "J. Hill", "Jane" or a contact without a name can be any of several people. Then it is none of them.
  const toName: [KnownContact, string][] = [];
  for (const contact of known) {
    const claims = byContact.get(contact.id) ?? [];
    if (claims.length === 0) continue;
    if (hasFullName(contact)) {
      // It is only called like the address, so its first and last name can be shown from now on.
      if (!isRealName(contact.name)) toName.push([contact, fullNameOf(contact)]);
      continue;
    }
    const people = peopleIn(claims);
    if (people.length !== 1) {
      const contested = claims.filter((name) => claims.some((other) => !fit(name, other)));
      missing.push(...contested.filter((name) => !isSameName({ name }, contact, "accents count")));
      // Whoever sends a mail chooses the name in it, so it never replaces one that somebody gave the contact, not even "Hill".
    } else if (!hasRealName(contact)) toName.push([contact, people[0]!]);
  }

  const named = toName.filter(([contact, name]) => takeNameOf(contact, { name }, matcher.otherNames, { completes: false })).length;

  const limit = MAX_CONTACTS_PER_ADDRESS - known.length;
  // First without comparing every pair, because an address can have many names.
  const isCrowded = areMoreThan(limit, missing);
  const people = isCrowded ? [] : peopleIn(missing);
  const isSharedMailbox = isForManyPeople(email) || isCrowded || people.length > limit;
  if (known.length === 0 && (isSharedMailbox || real.length === 0)) {
    add(bestFirst(real)[0] ?? email);
    return { added: 1, named: 0, withKnownAddress: 0 };
  }
  const toAdd = isSharedMailbox ? [] : people;
  toAdd.forEach(add);
  return { added: toAdd.length, named, withKnownAddress: known.length > 0 ? toAdd.length : Math.max(toAdd.length - 1, 0) };
}

/**
 * Add the people who write from or get mail at an address and aren't in Signals yet (#766). `names` are
 * the different display names there. All of them are needed at once, so that the order of the messages
 * makes no difference.
 *
 * Who a name is can become clear only when somebody else was added: "Kim, Mary" could be Kim or Mary as
 * long as nobody else has these names. So it goes on until nothing changes; otherwise the next scan would.
 */
export function addPeopleAt(
  email: string,
  names: string[],
  provenance: CreationProvenance,
  merged?: MergedNames,
): Added {
  const total = { added: 0, named: 0, withKnownAddress: 0 };
  // Every round but the last adds or names somebody, so the limit is only there to be safe.
  for (let round = 0; round <= MAX_CONTACTS_PER_ADDRESS; round++) {
    const { added, named, withKnownAddress } = addMissingAt(email, names, provenance, merged);
    if (added + named === 0) break;
    total.added += added;
    total.named += named;
    total.withKnownAddress += withKnownAddress;
  }
  return total;
}

/**
 * Says which contact a name at an address is, once everybody there was added. Undefined when nobody has
 * that name, or when it could be more than one.
 */
export function createMailMatcher(merged?: MergedNames): (email: string, name: string | null) => string | undefined {
  const matcher = createCardMatcher(merged);
  const found = new Map<string, string | undefined>();
  return (email, name) => {
    const key = `${email}\n${name ?? ""}`;
    if (!found.has(key)) found.set(key, whoIs(matcher, email, name)?.id);
    return found.get(key);
  };
}
