import { and, eq, gte, lt, or, sql } from "drizzle-orm";
import { parseContactAliases } from "@/lib/contact-aliases";
import { foldLatinLetters } from "@/lib/contacts/dedupe/normalize";
import { db } from "@/lib/db/client";
import type { ChannelType } from "@/lib/db/channel-types";
import { listChannelsByNormalizedValue, listContactChannels } from "@/lib/db/queries/contact-channels";
import { resolveProfileValues } from "@/lib/db/identity-profile-values";
import { takeAccountOffContact } from "@/lib/db/queries/contact-profile-writes";
import { getContactById, getContactsByIds, isContactArchived, parseName } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { contactIdentities, contacts } from "@/lib/db/schema";
import type { ContactIdentity, NewContactIdentity } from "@/lib/db/types";
import { fullNameOf, hasFullName, hasRealName, haveSameWords, isRealName, isSameName, isSameWord, namesFit, readName, saysLess, spellingKey, withoutPartner, withoutTextBehindComma, type PersonName } from "@/lib/platforms/gmail/same-person";
import { takeoutNameKey } from "@/lib/platforms/gmail/takeout-parse";

export type KnownContact = NonNullable<ReturnType<typeof getContactById>>;

/**
 * What says who a Google card is, from a file or from the contact sync. Somebody who comes with a name
 * and an address in another way is looked up in the same way, as `personAt`.
 */
export interface CardOwner {
  /** The id Signals remembers the card by. Empty when it isn't a Google card. */
  id: string;
  /**
   * A card without an id of its own gets one made of its address. Everybody with that address has the
   * same one, so it doesn't say whose card it is.
   */
  idIsAddress: boolean;
  name: PersonName;
  emails: string[];
  phones: string[];
  /** Only on a card with neither an id of its own nor an email address in the first place. */
  match?: { names: string[]; phones: string[] };
}

/** The remembered card as the import and the sync write it. */
export type CardAccount = Omit<NewContactIdentity, "id" | "contactId" | "platformUserId">;

export type FoundContact =
  /**
   * `seen` is the name the card had when Signals last put it on this contact, and `isFromCard` says
   * that the contact's full name is the one the card had then. `keepsName`: the card stays here from an
   * earlier version, or the contact was renamed in Signals, so it doesn't say what the contact is called.
   */
  | { kind: "known"; contact: KnownContact; seen?: PersonName; isFromCard?: boolean; keepsName?: boolean }
  /** `knownAddress`: another contact already has an email address of the card. */
  | { kind: "new"; knownAddress: boolean }
  /** `fitting`: the contacts whose names fit, when none of them is clearly the one. */
  | { kind: "unclear"; fitting: KnownContact[] };

/** Somebody who comes with a name and an address, but not from Google. */
export const personAt = (name: PersonName, email: string | null | undefined): CardOwner => ({
  id: "",
  idIsAddress: false,
  name,
  emails: email ? [email] : [],
  phones: [],
});

/** Every contact that isn't archived and has one of these phone numbers or email addresses. With `sharedOnly`, a private one doesn't count. */
export function contactsWithChannel(type: ChannelType, values: string[], sharedOnly = false): KnownContact[] {
  const ids = values.flatMap((value) =>
    value.trim() ? listChannelsByNormalizedValue(type, value).flatMap(({ scope, contactId }) => (sharedOnly && scope !== "shared" ? [] : [contactId])) : [],
  );
  return getContactsByIds([...new Set(ids)]).filter((contact) => !isContactArchived(contact.metadata));
}

/** With several to choose from there is none: a duplicate is better than an overwritten person. */
function theOnly<T>(found: T[]): T | undefined {
  return found.length === 1 ? found[0] : undefined;
}

/**
 * The contact a Google card without an email address or an id of its own belongs to: the full name
 * and one phone number are both equal, and no other contact has both.
 */
function findContactByNameAndPhone(match: { names: string[]; phones: string[] }) {
  const names = new Set(match.names);
  return theOnly(contactsWithChannel("phone", match.phones).filter((contact) => names.has(takeoutNameKey(contact.name))));
}

/** The remembered card with this id, whoever has it. */
function rememberedCard(id: string): ContactIdentity | undefined {
  if (!id) return undefined;
  return db
    .select()
    .from(contactIdentities)
    .where(and(eq(contactIdentities.platform, "gmail"), eq(contactIdentities.platformUserId, id)))
    .get();
}

/** The remembered cards with this address or handle as their id: one has it alone, or with an "@" in front, the others with their contact behind a "#". */
function rememberedByAddress(id: string): ContactIdentity[] {
  const isShared = and(gte(contactIdentities.platformUserId, `${id}#`), lt(contactIdentities.platformUserId, `${id}$`));
  const found = db
    .select()
    .from(contactIdentities)
    .where(and(eq(contactIdentities.platform, "gmail"), or(eq(contactIdentities.platformUserId, id), isShared)))
    .all();
  // Asked on its own: with a second value above, SQLite goes through all "gmail" accounts.
  const withAt = rememberedCard(`@${id}`);
  return withAt ? [...found, withAt] : found;
}

export type ContactsByHandle = Map<string, string[]>;

/** Who has a "gmail" account with one of these addresses as its handle. That goes through all these accounts, so ask for many addresses at once. */
export function contactsByGmailHandle(addresses: string[]): ContactsByHandle {
  const found: ContactsByHandle = new Map();
  const sent = addresses.filter(isGmailAddress);
  if (sent.length === 0) return found;
  const isSent = sql`${contactIdentities.platformHandle} IN (SELECT value FROM json_each(${JSON.stringify(sent)}))`;
  for (const { contactId, handle } of db.select({ contactId: contactIdentities.contactId, handle: sql<string>`${contactIdentities.platformHandle}` })
    .from(contactIdentities).where(and(eq(contactIdentities.platform, "gmail"), isSent)).all()) {
    const holders = found.get(handle);
    if (holders) holders.push(contactId);
    else found.set(handle, [contactId]);
  }
  return found;
}

/**
 * Everybody who has an account with this address, or this handle, as its id, archived contacts included. An address also counts
 * when it is the handle next to an id of its own, such as Google's.
 */
export function holdersOfSharedId(id: string, byHandle = contactsByGmailHandle([id])): KnownContact[] {
  return getContactsByIds([...new Set([...rememberedByAddress(id).map((one) => one.contactId), ...(byHandle.get(id) ?? [])])]);
}

/** Somebody whom a previewed import will create, as far as the names are compared: with the first and last name that it will store. */
export const plannedContact = (id: string, name: string): KnownContact =>
  ({ id, name, ...parseName(name), aliases: [], metadata: null, createdSourceDetail: "create_contact" }) as unknown as KnownContact;

/** The id under which a contact has, or can get, the account with an address that several people can have. */
export function sharedAccountId(id: string, contactId: string): string {
  const remembered = rememberedByAddress(id);
  const here = remembered.find((identity) => identity.contactId === contactId);
  const isFree = !remembered.some((identity) => identity.platformUserId === id);
  return here?.platformUserId ?? (isFree ? id : `${id}#${contactId}`);
}

/** Whether the id of a "gmail" account is an email address, which several people can have. The import's own ids have a colon. */
export const isGmailAddress = (id: string): boolean => /^[^\s@:]+@[^\s@:#]+$/.test(id);

/** The names of all contacts that were merged into another one, by the contact that is left. */
function namesByMerge(): Map<string, string[]> {
  const into = sql<string | null>`CASE WHEN instr(${contacts.metadata}, '"mergedIntoContactId"') AND json_valid(${contacts.metadata}) THEN json_extract(${contacts.metadata}, '$.mergedIntoContactId') END`;
  const { id, name, firstName, lastName } = contacts;
  const merged = db.select({ id, name, firstName, lastName, into }).from(contacts).where(sql`${into} IS NOT NULL`).all();
  const next = new Map(merged.map((contact) => [contact.id, contact.into!]));
  const names = new Map<string, string[]>();
  for (const contact of merged) {
    const fullName = fullNameOf(contact);
    if (!isRealName(fullName)) continue;
    const passed = new Set<string>();
    let left = contact.id;
    while (next.has(left) && !passed.has(left)) {
      passed.add(left);
      left = next.get(left)!;
    }
    names.set(left, [...(names.get(left) ?? []), fullName]);
  }
  return names;
}

/**
 * The names of merged contacts, read when the first one is needed, because that goes through all contacts. Whoever looks up
 * many people one after the other uses one of these for all of them, and calls `forget` when somebody can have merged contacts.
 */
export function createMergedNames() {
  let names: Map<string, string[]> | undefined;
  return {
    of: (contactId: string): string[] => (names ??= namesByMerge()).get(contactId) ?? [],
    forget: (): void => {
      names = undefined;
    },
  };
}

export type MergedNames = ReturnType<typeof createMergedNames>;

/**
 * A contact as its names are compared. When a LinkedIn row made it, what stands behind a comma in its last name is no part of it, as
 * in the row: "Alice Hill, Realtor" is found again as Alice Hill. When somebody typed the name, "García López, Ana" can be Ana.
 */
function comparedName(contact: KnownContact): PersonName {
  const { name, firstName, lastName, createdSourceDetail } = contact;
  if (createdSourceDetail !== "import:linkedin_csv" || !firstName || !lastName?.includes(",") || name !== `${firstName} ${lastName}`) return contact;
  const last = withoutTextBehindComma(lastName);
  return { name: `${firstName} ${last}`, firstName, lastName: last };
}

/** Whether two cards have the same name, also when one of them shows less than its first and last name say. */
const haveOneName = (a: PersonName, b: PersonName) =>
  fullNameOf(a) === fullNameOf(b) ||
  isSameName(a, b, "accents count") ||
  isSameName(b, a, "accents count");

const addressKey = (email: string) => email.trim().toLowerCase();

function sharesChannel(card: CardOwner, contactId: string): boolean {
  return [...contactsWithChannel("email", card.emails), ...contactsWithChannel("phone", card.phones)].some(
    (contact) => contact.id === contactId,
  );
}

/**
 * What Signals keeps with a remembered card: the last name it had, or every name that came with an address, the
 * last one at the end. A card without a name leaves none, because it can be anybody's at that address.
 * `addedContact` is the id of the contact that the card added.
 */
type CardNames = { cardName?: PersonName; cardNames?: string[]; addedContact?: string };

export function savedNames(identity: Pick<ContactIdentity, "platformData"> | undefined): CardNames {
  try {
    const { cardName, cardNames, addedContact } = JSON.parse(identity?.platformData ?? "{}") as CardNames;
    return {
      cardName: cardName && typeof cardName === "object" && hasRealName(cardName) ? cardName : undefined,
      cardNames: Array.isArray(cardNames) ? cardNames.filter((name) => typeof name === "string") : undefined,
      addedContact: typeof addedContact === "string" ? addedContact : undefined,
    };
  } catch {
    return {};
  }
}

export function withNames(platformData: string | null | undefined, names: CardNames): string {
  let data: object = {};
  try {
    data = JSON.parse(platformData ?? "{}") as object;
  } catch {
    // Not readable, so there is nothing to keep.
  }
  return JSON.stringify({ ...data, ...names });
}

/** The names of all cards that are remembered on a contact. */
function rememberedNames(contactId: string): PersonName[] {
  return listIdentitiesByContact(contactId).flatMap((identity) => {
    if (identity.platform !== "gmail") return [];
    const { cardName, cardNames = [] } = savedNames(identity);
    return [...(cardName ? [cardName] : []), ...cardNames.map((name) => ({ name }))];
  });
}

/** Small words of family names, and usual middle names in Vietnam: having one of them in common says nothing. */
const SMALL_WORDS = new Set(["al", "bin", "da", "de", "der", "di", "el", "la", "le", "thi", "van", "von"]);

/** Whether two names have the first or the last name in common, also in the other order or without accents. An initial says too little. */
function sharesFirstOrLastName(a: PersonName, b: PersonName): boolean {
  const [left, right] = [a, b].map((person) => {
    const { words } = readName(fullNameOf(person));
    return [words[0], words.at(-1)].filter((word): word is string => !!word && !/^[^\p{Script=Han}\p{Script=Hangul}]$/u.test(word) && !SMALL_WORDS.has(foldLatinLetters(word)));
  });
  return left!.some((word) => right!.some((other) => isSameWord(word, other)));
}

/**
 * Whether this card added the contact, or has the name of the card that did: Google can have two cards of one person. Only the
 * mark says it (`addedContact`). An earlier version could put the card of somebody else there, even in the import that added the
 * contact, and the account that added it can be gone since then. After a merge the mark has the id of the contact that is gone.
 */
function hasAdded(account: ContactIdentity, contact: KnownContact): boolean {
  const own = savedNames(account);
  if (own.addedContact === contact.id) return true;
  return listIdentitiesByContact(contact.id).some((identity) => {
    const { addedContact, cardName } = identity.platform === "gmail" ? savedNames(identity) : {};
    return addedContact === contact.id && !!cardName && !!own.cardName && fullNameOf(cardName) === fullNameOf(own.cardName);
  });
}

/** Whether two names differ only in the order of their words, as "Hill Robert" and "Robert Hill". The card then says which one is the first name. */
function isTurned(a: PersonName, b: PersonName): boolean {
  const [left, right] = [a, b].map((name) => readName(fullNameOf(name)).words);
  const sorted = (words: string[]) => [...words].sort().join(" ");
  return isSameName(a, b, "accents count") && left!.join(" ") !== right!.join(" ") && sorted(left!) === sorted(right!);
}

/** The names that somebody goes by, shown, in the fields and `more`, as words without capitals, accents, titles and suffixes. */
const namesAsWords = ({ name, firstName, lastName }: PersonName, more: (string | null)[] = []): string[][] =>
  [...new Set([name, [firstName, lastName].filter(isRealName).join(" "), ...more])].flatMap((one) => (isRealName(one) ? [readName(one).words.map(foldLatinLetters)] : []));

/** Whether two names can be one: the same words in any order and spelling, or one has only a part or an initial of the other. */
function canBeOneName(a: string[], b: string[]): boolean {
  const { left, right } = withoutPartner(a, b);
  return left.length === 0 || right.length === 0;
}

/** Everybody's names, with the id of the contact, the card or the account. Each stands at its words, and at the letters that they begin with. */
type NamesInUse = Map<string, { words: string[]; whose: string }[]>;
const isLetter = (word: string) => word.length === 1;

/** The names of all contacts, archived ones included, of these cards, and of all accounts: of remembered cards and LinkedIn rows, and as shown. */
function namesInUse(cards: CardOwner[]): NamesInUse {
  const inUse: NamesInUse = new Map();
  const add = (whose: string, person: PersonName, more?: (string | null)[]) => {
    for (const words of namesAsWords(person, more)) {
      for (const place of new Set(words.flatMap((word) => (isLetter(word) ? word : [spellingKey(word), `${word[0]}*`])))) {
        const there = inUse.get(place);
        if (there) there.push({ words, whose });
        else inUse.set(place, [{ words, whose }]);
      }
    }
  };
  const { id, name, firstName, lastName, aliases } = contacts;
  for (const one of db.select({ id, name, firstName, lastName, aliases }).from(contacts).all()) add(one.id, one, parseContactAliases(one.aliases));
  for (const one of cards) add(one.id, one.name);
  const { platform, platformUserId, platformData, displayName } = contactIdentities;
  const accounts = db.select({ id: contactIdentities.id, platform, platformUserId, platformData, displayName }).from(contactIdentities)
    .where(or(sql`${displayName} IS NOT NULL`, sql`instr(${platformData}, '"cardName')`)).all();
  for (const one of accounts) {
    const { cardName, cardNames = [] } = savedNames(one);
    add(one.platform === "gmail" ? one.platformUserId : one.id, cardName ?? {}, [...cardNames, one.displayName]);
  }
  return inUse;
}

/** Whether somebody else can have one of these names. Only names with a word in common are compared, or with a letter that can stand for one. */
const canBeSomebodyElses = (names: string[][], inUse: NamesInUse, own: Set<string>) =>
  names.some((words) =>
    words.flatMap((word) => (isLetter(word) ? [word, `${word}*`] : [spellingKey(word), word[0]!]))
      .some((place) => inUse.get(place)?.some((other) => !own.has(other.whose) && canBeOneName(words, other.words))));

/**
 * Finds the contacts that the cards of one import or sync belong to (#766). Two people can share an
 * email address, so an address alone never says who it is; the names have to fit too. `alsoThere` are more contacts with the
 * address of the card than the import itself looks at, or people who will have it when a previewed import runs. With `sharedOnly`,
 * whoever has the address only as a private one is left out.
 */
export function createCardMatcher(merged: MergedNames = createMergedNames(), alsoThere: KnownContact[] = [], sharedOnly = false) {
  const cardsByAddress = new Map<string, CardOwner[]>();
  const expected: CardOwner[] = [];
  /** The cards that have gone to a contact so far. */
  const cardsByContact = new Map<string, CardOwner[]>();
  /** Read once, for the first renamed contact, because that goes through everybody. Whom this import adds is in `expected`. */
  let inUse: NamesInUse | undefined;

  /**
   * The other names a contact goes by. Who was merged into it is the same person: the user said so.
   * Then its cards can have several names, and the contact has the name of the last one.
   */
  const otherNames = (contact: KnownContact): PersonName[] => {
    const names = merged.of(contact.id);
    return [
      ...[...contact.aliases, ...names].map((name) => ({ name })),
      ...(names.length > 0 ? rememberedNames(contact.id) : []),
    ];
  };
  /** All names of a contact. An address among them says nothing. */
  const namesOf = (contact: KnownContact) => [comparedName(contact), ...otherNames(contact)].filter(hasRealName);
  const isNamed = (contact: KnownContact) => namesOf(contact).length > 0;
  const isItsName = (card: PersonName, contact: KnownContact) =>
    namesOf(contact).some((name) => isSameName(card, name, "accents count"));

  /** After a merge of "Hill" and Alice Hill, "Hill" alone doesn't say whose contact it is: it isn't Bob Hill's. */
  const isOnlyPart = (name: PersonName, contact: KnownContact) => namesOf(contact).some((other) => saysLess(name, other));

  /** Only a contact that has no name at all fits everybody. */
  const fits = (card: PersonName, contact: KnownContact) => {
    const names = namesOf(contact);
    if (names.length === 0 || isItsName(card, contact)) return true;
    return names.some((name) => namesFit(card, name) && !isOnlyPart(name, contact));
  };

  /**
   * Whether a contact has this name, and not only one that fits several people, such as "Hill" or "E. Hill", or that fits
   * because somebody can have married: Elizabeth King isn't Elizabeth Hill here.
   */
  const hasNameOf = (card: PersonName, contact: KnownContact) =>
    isItsName(card, contact) ||
    namesOf(contact).some((name) => {
      const own = withoutPartner(readName(fullNameOf(card)).words, readName(fullNameOf(name)).words);
      return hasFullName(name) && namesFit(card, name) && (own.left.length === 0 || own.right.length === 0);
    });

  /** Whether a card was put on this contact before: by its own id, or with this name when its id is only the address. */
  const isRemembered = (card: CardOwner, contact: KnownContact) => {
    if (!card.idIsAddress) return rememberedCard(card.id)?.contactId === contact.id;
    const here = rememberedByAddress(card.id).find((identity) => identity.contactId === contact.id);
    return !!here && !!savedNames(here).cardNames?.some((name) => haveOneName(card.name, { name }));
  };

  /**
   * Version 0.2.44 took the same words in any order for one name, and put the card of Nguyễn Anh Hà on Nguyễn Hà Anh.
   * As long as Google doesn't change such a card, it stays where it is.
   */
  const staysHere = (card: CardOwner, contact: KnownContact) => {
    if (!hasRealName(card.name) || isItsName(card.name, contact)) return false;
    if (!namesOf(contact).some((name) => haveSameWords(card.name, name))) return false;
    const remembered = card.idIsAddress ? rememberedByAddress(card.id) : [rememberedCard(card.id)];
    const { cardName, cardNames = [] } = savedNames(remembered.find((one) => one?.contactId === contact.id));
    return [cardName, ...cardNames.map((name) => ({ name }))].some((name) => !!name && fullNameOf(name) === fullNameOf(card.name));
  };

  /**
   * Google has two cards with two names, such as Bob Hill and Bob Hill Jr., so they are two people. A
   * contact belongs to the one whose name it has, or else to the only one that was put on it before.
   * Otherwise it belongs to neither, so that the order of the cards makes no difference.
   */
  const isOfAnotherCard = (card: CardOwner, contact: KnownContact) => {
    if (!hasRealName(card.name) || staysHere(card, contact)) return false;
    const isItsOwn = isItsName(card.name, contact);
    if (!isItsOwn) {
      const addresses = listContactChannels(contact.id).filter((channel) => channel.channelType === "email");
      const keys = new Set([...card.emails, ...addresses.map((channel) => channel.value)].map(addressKey));
      const others = [...keys].flatMap((key) => cardsByAddress.get(key) ?? []);
      if (others.some((other) => isSameName(other.name, contact, "accents count"))) return true;
      const rivals = others.filter(
        (other) =>
          hasRealName(other.name) &&
          !haveOneName(card.name, other.name) &&
          (fits(other.name, contact) || isRemembered(other, contact)),
      );
      if (rivals.length > 0 && (!isRemembered(card, contact) || rivals.some((other) => isRemembered(other, contact)))) return true;
    }
    return (cardsByContact.get(contact.id) ?? []).some(
      (other) =>
        hasRealName(other.name) &&
        !haveOneName(card.name, other.name) &&
        !(isItsOwn && (isItsName(other.name, contact) || staysHere(other, contact))),
    );
  };

  /**
   * Whether a contact that was renamed in Signals can be somebody else than its card now: the names have nothing in common, the
   * contact has a card with another name, too, or another contact, card or account can have the new name. Then a second contact is better than an overwritten person.
   */
  const isSomebodyElse = (card: CardOwner, contact: KnownContact) => {
    if (!sharesFirstOrLastName(card.name, contact)) return true;
    if (rememberedNames(contact.id).some((name) => hasRealName(name) && !haveOneName(card.name, name))) return true;
    return canBeSomebodyElses(namesAsWords(contact, contact.aliases), (inUse ??= namesInUse(expected)), new Set([contact.id, card.id]));
  };

  /** Note which contact a card has gone to, so that a card with another name doesn't go there too. */
  const take = (card: CardOwner, contactId: string): void => {
    cardsByContact.set(contactId, [...(cardsByContact.get(contactId) ?? []), card]);
  };

  return {
    fits,
    take,
    otherNames,
    /** Whether any name of a contact is known, its own or another one. Only a contact without one fits everybody. */
    isNamed,
    isItsName,
    hasNameOf,

    /** Say which cards come with this one, before the first of them is looked up. */
    expect(cards: CardOwner[]): void {
      for (const card of cards) {
        expected.push(card);
        for (const key of new Set(card.emails.map(addressKey))) {
          cardsByAddress.set(key, [...(cardsByAddress.get(key) ?? []), card]);
        }
      }
    },

    find(card: CardOwner): FoundContact {
      const own = card.idIsAddress ? undefined : rememberedCard(card.id);
      const contact = own && getContactById(own.contactId);
      let renamed: FoundContact | undefined;
      if (contact && !isOfAnotherCard(card, contact)) {
        const seen = savedNames(own).cardName;
        const isFromCard = seen?.name === contact.name;
        // Renamed in Signals: the card is still the one that added the contact, with the name it had. After a merge the cards decide.
        const isSameCard = !!seen && hasRealName(card.name) && fullNameOf(seen) === fullNameOf(card.name);
        const isRenamed = isSameCard && fullNameOf(card.name) !== fullNameOf(contact) && !isTurned(card.name, contact) && merged.of(contact.id).length === 0 && hasAdded(own!, contact);
        if (fits(card.name, contact)) return { kind: "known", contact, seen, isFromCard, keepsName: isRenamed || undefined };
        if (staysHere(card, contact)) return { kind: "known", contact, seen, keepsName: true };
        // Renamed in Google: the contact still is called exactly like the card before, and has an address or a number of
        // it. A card that said less, such as "Hill" on Alice Hill, never said who it is, so it is looked up like a new one.
        const hadItsName = !!seen && (haveOneName(seen, { name: fullNameOf(contact) }) || isSameName(seen, contact, "accents count")) && !isOnlyPart(contact, contact);
        if (hadItsName && sharesChannel(card, contact.id)) return { kind: "known", contact, seen, isFromCard };
        if (isRenamed && !isSomebodyElse(card, contact)) renamed = { kind: "known", contact, seen, keepsName: true };
      }
      if (card.match) {
        const known = findContactByNameAndPhone(card.match);
        if (known) return { kind: "known", contact: known };
        if (card.emails.length === 0) return { kind: "new", knownAddress: false };
      }

      const remembered = card.idIsAddress ? rememberedByAddress(card.id) : [];
      const holders = remembered.map((identity) => identity.contactId);
      const withAddress = contactsWithChannel("email", card.emails, sharedOnly);
      const candidates = new Map([...withAddress, ...getContactsByIds(holders), ...alsoThere].map((one) => [one.id, one]));
      const isInUse = (one: KnownContact) => !isContactArchived(one.metadata);
      const fitting = [...candidates.values()].filter((one) => fits(card.name, one) || staysHere(card, one));
      const free = fitting.filter((one) => !isOfAnotherCard(card, one));
      if (free.length === 0) return renamed ?? { kind: "new", knownAddress: withAddress.length > 0 };
      // A remembered contact that was archived is still known, but one that is in use comes first. The contact of
      // another card counts here too: that it is taken doesn't make the one that is left over the right one.
      const possible = free.some(isInUse) ? fitting.filter(isInUse) : free;
      // With several, only the card's own name decides, never an initial, another spelling or who is left over.
      const named =
        theOnly(possible) ??
        theOnly(possible.filter((one) => isSameName(card.name, one, "as written"))) ??
        theOnly(possible.filter((one) => isSameName(card.name, one, "letters")));
      const found = named && free.includes(named) ? named : undefined;
      if (!found) return { kind: "unclear", fitting: possible };
      if (staysHere(card, found)) return { kind: "known", contact: found, keepsName: true };
      const here = remembered.find((identity) => identity.contactId === found.id);
      return { kind: "known", contact: found, isFromCard: !!here && savedNames(here).cardNames?.at(-1) === found.name };
    },

    /**
     * Remember which contact a card belongs to. A card with an id of its own that an earlier version
     * put on another contact moves away from there; what was typed there stays. An id that is only the address stays with the
     * first contact that got it; everybody else with that address gets it with the contact's id behind.
     *
     * Only the contact sync brings a known account up to date (`isSync`). A file changes nothing but the
     * name on it: the time of the last sync decides which account a profile value is shown from (#754). `isNew`: the card added the contact.
     */
    remember(card: CardOwner, contactId: string, data: CardAccount, { isSync = false, isNew = false } = {}): void {
      take(card, contactId);
      if (card.idIsAddress) {
        const name = fullNameOf(card.name);
        const remembered = rememberedByAddress(card.id);
        const here = remembered.find((identity) => identity.contactId === contactId);
        if (here) {
          const { cardNames = [] } = savedNames(here);
          if (!name || cardNames.at(-1) === name) return;
          const others = cardNames.filter((other) => other !== name);
          db.update(contactIdentities)
            .set({ platformData: withNames(here.platformData, { cardNames: [...others, name] }) })
            .where(eq(contactIdentities.id, here.id))
            .run();
          return;
        }
        createIdentity({
          ...data,
          platformData: withNames(data.platformData, { cardNames: name ? [name] : [] }),
          contactId,
          platformUserId: sharedAccountId(card.id, contactId),
        });
        return;
      }

      const existing = rememberedCard(card.id);
      const contact = getContactById(contactId);
      const isHere = existing?.contactId === contactId;
      // While the contact doesn't have the new name, or the card has none now, the old one stays: it is what the card is known by.
      const isNewName = hasRealName(card.name) && !(isHere && contact && !fits(card.name, contact));
      const cardName = isNewName ? card.name : isHere ? savedNames(existing).cardName : undefined;
      const platformData = withNames(isHere && !isSync ? existing.platformData : data.platformData, { cardName, addedContact: isNew ? contactId : isHere ? savedNames(existing).addedContact : undefined });
      if (isHere) {
        const { platformHandle, lastSyncedAt } = data;
        // Through the rule for profile values, which keeps the note of what was typed or cleared here (#754).
        const synced = { ...resolveProfileValues(existing, { platformData }), platformHandle, lastSyncedAt };
        db.update(contactIdentities)
          .set(isSync ? { ...synced, updatedAt: Math.floor(Date.now() / 1000) } : { platformData })
          .where(eq(contactIdentities.id, existing.id))
          .run();
        return;
      }
      if (existing) takeAccountOffContact(existing, "import:google_card");
      createIdentity({ ...data, platformData, contactId, platformUserId: card.id });
    },
  };
}

export type CardMatcher = ReturnType<typeof createCardMatcher>;
