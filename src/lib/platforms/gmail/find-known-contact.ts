import { and, eq, gte, lt, or, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import type { ChannelType } from "@/lib/db/channel-types";
import { listChannelsByNormalizedValue, listContactChannels } from "@/lib/db/queries/contact-channels";
import { takeAccountOffContact } from "@/lib/db/queries/contact-profile-writes";
import { getContactById, getContactsByIds, isContactArchived } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { contactIdentities, contacts } from "@/lib/db/schema";
import type { ContactIdentity, NewContactIdentity } from "@/lib/db/types";
import { fullNameOf, hasRealName, isRealName, isSameName, isSameWord, namesFit, type PersonName } from "@/lib/platforms/gmail/same-person";
import { nameWords, takeoutNameKey } from "@/lib/platforms/gmail/takeout-parse";

type KnownContact = NonNullable<ReturnType<typeof getContactById>>;

/** What says who a Google card is, from a file or from the contact sync. */
export interface CardOwner {
  /** The id Signals remembers the card by. */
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
   * that the contact's full name is the one the card had then.
   */
  | { kind: "known"; contact: KnownContact; seen?: PersonName; isFromCard?: boolean }
  /** `knownAddress`: another contact already has an email address of the card. */
  | { kind: "new"; knownAddress: boolean }
  | { kind: "unclear" };

/** Every contact that isn't archived and has one of these phone numbers or email addresses. */
function contactsWithChannel(type: ChannelType, values: string[]): KnownContact[] {
  const ids = values.flatMap((value) =>
    value.trim() ? listChannelsByNormalizedValue(type, value).map((channel) => channel.contactId) : [],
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
  return db
    .select()
    .from(contactIdentities)
    .where(and(eq(contactIdentities.platform, "gmail"), eq(contactIdentities.platformUserId, id)))
    .get();
}

/** The remembered cards with this address as their id: one has it alone, the others with their contact behind a "#". */
function rememberedByAddress(id: string): ContactIdentity[] {
  const isShared = and(gte(contactIdentities.platformUserId, `${id}#`), lt(contactIdentities.platformUserId, `${id}$`));
  return db
    .select()
    .from(contactIdentities)
    .where(and(eq(contactIdentities.platform, "gmail"), or(eq(contactIdentities.platformUserId, id), isShared)))
    .all();
}

/** The names of all contacts that were merged into another one, by the contact that is left. */
function namesByMerge(): Map<string, string[]> {
  const into = sql<string | null>`CASE WHEN json_valid(${contacts.metadata}) THEN json_extract(${contacts.metadata}, '$.mergedIntoContactId') END`;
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

/** Whether two cards have the same name, also when one of them shows less than its first and last name say. */
const haveOneName = (a: PersonName, b: PersonName) =>
  fullNameOf(a) === fullNameOf(b) ||
  isSameName(a, { name: fullNameOf(b) }, "accents count") ||
  isSameName(b, { name: fullNameOf(a) }, "accents count");

const wordsOf = (name: PersonName) => nameWords(fullNameOf(name)).split(" ").filter(Boolean);

const hasAll = (words: string[], wanted: string[]) => wanted.every((word) => words.some((other) => isSameWord(word, other)));

/**
 * Whether a card that went to a contact is somebody else's, now that it has a name the contact doesn't have.
 * "Hill" and "A. Hill" went to Alice Hill, but they never said that it is her: now they are Bob, or Anna Hill.
 */
function neverSaidWho(now: PersonName, before: PersonName, contact: PersonName): boolean {
  const [known, said] = [wordsOf(contact), wordsOf(before)];
  // By its full name alone, because a card with only the last name can have left a wrong first name (#767).
  if (known.length < 2 || namesFit(now, { name: fullNameOf(contact) })) return false;
  const isOpen = said.length === 1 || said.some((word) => /^[a-z]$/.test(word));
  if (isOpen && namesFit(now, before)) return true;
  const wasOnlyLastName = said.length === 1 && !before.firstName && (!!before.lastName || hasAll(nameWords(contact.lastName ?? "").split(" "), said));
  const first = now.firstName ?? (now.lastName ? undefined : now.name);
  return wasOnlyLastName && !!first && !hasAll(known, nameWords(first).split(" "));
}

const addressKey = (email: string) => email.trim().toLowerCase();

function sharesChannel(card: CardOwner, contactId: string): boolean {
  return [...contactsWithChannel("email", card.emails), ...contactsWithChannel("phone", card.phones)].some(
    (contact) => contact.id === contactId,
  );
}

/**
 * What Signals keeps with a remembered card: the last name it had, or every name that came with an address, the
 * last one at the end. A card without a name leaves none, because it can be anybody's at that address.
 */
type CardNames = { cardName?: PersonName; cardNames?: string[] };

function savedNames(identity: ContactIdentity): CardNames {
  try {
    const { cardName, cardNames } = JSON.parse(identity.platformData ?? "{}") as CardNames;
    return {
      cardName: cardName && typeof cardName === "object" && hasRealName(cardName) ? cardName : undefined,
      cardNames: Array.isArray(cardNames) ? cardNames.filter((name) => typeof name === "string") : undefined,
    };
  } catch {
    return {};
  }
}

function withNames(platformData: string | null | undefined, names: CardNames): string {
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

/**
 * Finds the contacts that the cards of one import or sync belong to (#766). Two people can share an
 * email address, so an address alone never says who it is; the names have to fit too.
 */
export function createCardMatcher() {
  const cardsByAddress = new Map<string, CardOwner[]>();
  /** The names of the cards that have gone to a contact so far. */
  const cardsByContact = new Map<string, PersonName[]>();
  let merged: Map<string, string[]> | undefined;

  /**
   * The other names a contact goes by. Who was merged into it is the same person: the user said so.
   * Then its cards can have several names, and the contact has the name of the last one.
   */
  const otherNames = (contact: KnownContact): PersonName[] => {
    merged ??= namesByMerge();
    const names = merged.get(contact.id) ?? [];
    return [
      ...[...contact.aliases, ...names].map((name) => ({ name })),
      ...(names.length > 0 ? rememberedNames(contact.id) : []),
    ];
  };
  /**
   * Only a contact that has no name at all fits everybody. An address among its other names says nothing, and
   * neither does one word that a longer name has too: a contact called "Hill" that Alice Hill was merged into isn't Bob Hill.
   */
  const fits = (card: PersonName, contact: KnownContact) => {
    const names = [contact, ...otherNames(contact)].filter(hasRealName);
    const words = names.map(wordsOf);
    const saysLess = ([word, ...more]: string[]) =>
      more.length === 0 && words.some((longer) => longer.length > 1 && longer.some((other) => isSameWord(word!, other)));
    return names.length === 0 || names.some((name, i) => !saysLess(words[i]!) && namesFit(card, name));
  };
  const isItsName = (card: PersonName, contact: KnownContact) =>
    [contact, ...otherNames(contact)].some((name) => isSameName(card, { name: fullNameOf(name) }, "accents count"));

  /** Whether a card was put on this contact before: by its own id, or with this name when its id is only the address. */
  const isRemembered = (card: CardOwner, contact: KnownContact) => {
    if (!card.idIsAddress) return rememberedCard(card.id)?.contactId === contact.id;
    const here = rememberedByAddress(card.id).find((identity) => identity.contactId === contact.id);
    return !!here && !!savedNames(here).cardNames?.some((name) => haveOneName(card.name, { name }));
  };

  /**
   * Google has two cards with two names, such as Bob Hill and Bob Hill Jr., so they are two people. A
   * contact belongs to the one whose name it has, or else to the only one that was put on it before.
   * Otherwise it belongs to neither, so that the order of the cards makes no difference.
   */
  const isOfAnotherCard = (card: CardOwner, contact: KnownContact) => {
    if (!hasRealName(card.name)) return false;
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
        hasRealName(other) &&
        !haveOneName(card.name, other) &&
        !(isItsOwn && isItsName(other, contact)),
    );
  };

  return {
    /** Say which cards come with this one, before the first of them is looked up. */
    expect(cards: CardOwner[]): void {
      for (const card of cards) {
        for (const key of new Set(card.emails.map(addressKey))) {
          cardsByAddress.set(key, [...(cardsByAddress.get(key) ?? []), card]);
        }
      }
    },

    find(card: CardOwner): FoundContact {
      const own = card.idIsAddress ? undefined : rememberedCard(card.id);
      const contact = own && getContactById(own.contactId);
      if (contact && !isOfAnotherCard(card, contact)) {
        const seen = savedNames(own).cardName;
        const isFromCard = seen?.name === contact.name;
        if (fits(card.name, contact)) return { kind: "known", contact, seen, isFromCard };
        // Renamed in Google: the contact still has the card's old name, and an address or a number of it.
        if (seen && fits(seen, contact) && !neverSaidWho(card.name, seen, contact) && sharesChannel(card, contact.id)) return { kind: "known", contact, seen, isFromCard };
      }
      if (card.match) {
        const known = findContactByNameAndPhone(card.match);
        if (known) return { kind: "known", contact: known };
        if (card.emails.length === 0) return { kind: "new", knownAddress: false };
      }

      const remembered = card.idIsAddress ? rememberedByAddress(card.id) : [];
      const holders = remembered.map((identity) => identity.contactId);
      const withAddress = contactsWithChannel("email", card.emails);
      const candidates = new Map([...withAddress, ...getContactsByIds(holders)].map((one) => [one.id, one]));
      const isInUse = (one: KnownContact) => !isContactArchived(one.metadata);
      const fitting = [...candidates.values()].filter((one) => fits(card.name, one));
      const free = fitting.filter((one) => !isOfAnotherCard(card, one));
      if (free.length === 0) return { kind: "new", knownAddress: withAddress.length > 0 };
      // A remembered contact that was archived is still known, but one that is in use comes first. The contact of
      // another card counts here too: that it is taken doesn't make the one that is left over the right one.
      const possible = free.some(isInUse) ? fitting.filter(isInUse) : free;
      // With several, only the card's own name decides, never an initial, another spelling or who is left over.
      const named =
        theOnly(possible) ??
        theOnly(possible.filter((one) => isSameName(card.name, one, "as written"))) ??
        theOnly(possible.filter((one) => isSameName(card.name, one, "letters")));
      const found = named && free.includes(named) ? named : undefined;
      if (!found) return { kind: "unclear" };
      const here = remembered.find((identity) => identity.contactId === found.id);
      return { kind: "known", contact: found, isFromCard: !!here && savedNames(here).cardNames?.at(-1) === found.name };
    },

    /**
     * Remember which contact a card belongs to. A card with an id of its own that an earlier version
     * put on another contact moves away from there; what was typed there stays. An id that is only the address stays with the
     * first contact that got it; everybody else with that address gets it with the contact's id behind.
     *
     * Only the contact sync brings a known account up to date (`isSync`). A file changes nothing but the
     * name on it: the time of the last sync decides which account a profile value is shown from (#754).
     */
    remember(card: CardOwner, contactId: string, data: CardAccount, isSync = false): void {
      cardsByContact.set(contactId, [...(cardsByContact.get(contactId) ?? []), card.name]);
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
        const isFree = !remembered.some((identity) => identity.platformUserId === card.id);
        createIdentity({
          ...data,
          platformData: withNames(data.platformData, { cardNames: name ? [name] : [] }),
          contactId,
          platformUserId: isFree ? card.id : `${card.id}#${contactId}`,
        });
        return;
      }

      const existing = rememberedCard(card.id);
      const contact = getContactById(contactId);
      const isHere = existing?.contactId === contactId;
      // While the contact doesn't have the new name, or the card has none now, the old one stays: it is what the card is known by.
      const isNewName = hasRealName(card.name) && !(isHere && contact && !fits(card.name, contact));
      const cardName = isNewName ? card.name : isHere ? savedNames(existing).cardName : undefined;
      const platformData = withNames(isHere && !isSync ? existing.platformData : data.platformData, { cardName });
      if (isHere) {
        const { platformHandle, lastSyncedAt } = data;
        db.update(contactIdentities)
          .set(isSync ? { platformHandle, platformData, lastSyncedAt, updatedAt: Math.floor(Date.now() / 1000) } : { platformData })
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
