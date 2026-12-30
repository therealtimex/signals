import { db } from "@/lib/db/client";
import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { getContactById, listContacts } from "@/lib/db/queries/contacts";
import { platformAccounts, syncCursors } from "@/lib/db/schema";
import type { SyncResult } from "@/lib/platforms/adapter";
import { importTakeoutContacts } from "@/lib/platforms/gmail/takeout-import";
import { parseTakeoutContactsText } from "@/lib/platforms/gmail/takeout-parse";
import { syncContactsFromGmail } from "@/lib/platforms/sync-gmail-contacts";
import { resetCoreTables } from "@/test/db";

/** What one Google card says; a missing key is a value the card doesn't have. */
export type GoogleCard = {
  /** The full name as Google shows it. */
  shown?: string;
  given?: string;
  family?: string;
  emails?: string[];
  phone?: string;
  company?: string;
  department?: string;
  title?: string;
  address?: string;
  /** The card's own id. A CSV file has none, whatever this says. */
  id?: string;
};

export type BringCards = (...cards: GoogleCard[]) => Promise<SyncResult>;

/** A text as a vCard writes it. */
const escaped = (text = "") => text.replace(/[\\,;:]/g, "\\$&");

function vcards(cards: GoogleCard[], withId: boolean): string {
  return cards
    .flatMap(({ shown, given = "", family = "", emails = [], phone, company, department, title, address, id }) => [
      "BEGIN:VCARD",
      "VERSION:3.0",
      ...(withId && id ? [`UID:${id}`] : []),
      ...(shown ? [`FN:${shown}`] : []),
      ...(given || family ? [`N:${family};${given};;;`] : []),
      ...emails.map((email) => `EMAIL:${email}`),
      ...(phone ? [`TEL:${phone}`] : []),
      ...(company || department ? [`ORG:${escaped(company)}${department ? `;${escaped(department)}` : ""}`] : []),
      ...(title ? [`TITLE:${escaped(title)}`] : []),
      ...(address ? [`ADR:;;${address};;;;`] : []),
      "END:VCARD",
    ])
    .join("\r\n");
}

function csv(cards: GoogleCard[]): string {
  const cell = (value = "") => `"${value.replaceAll('"', '""')}"`;
  return [
    "Name,First Name,Last Name,Organization Name,Organization Title,Organization Department,E-mail 1 - Value,E-mail 2 - Value,Phone 1 - Value,Address 1 - Formatted",
    ...cards.map(({ shown, given, family, emails = [], phone, company, department, title, address }) =>
      [shown, given, family, company, title, department, emails[0], emails[1], phone, address].map(cell).join(","),
    ),
  ].join("\r\n");
}

/** The People API's answer: a field without a value is left out. */
function people(cards: GoogleCard[]): unknown[] {
  return cards.map(({ shown, given, family, emails, phone, company, department, title, address, id }, place) => ({
    resourceName: `people/${id ?? `c${place}`}`,
    ...(shown || given || family
      ? { names: [{ ...(shown ? { displayName: shown } : {}), ...(given ? { givenName: given } : {}), ...(family ? { familyName: family } : {}) }] }
      : {}),
    ...(emails ? { emailAddresses: emails.map((value) => ({ value })) } : {}),
    ...(phone ? { phoneNumbers: [{ value: phone }] } : {}),
    ...(company || department || title
      ? { organizations: [{ ...(company ? { name: company } : {}), ...(department ? { department } : {}), ...(title ? { title } : {}) }] }
      : {}),
    ...(address ? { addresses: [{ formattedValue: address }] } : {}),
  }));
}

/**
 * The ways a Google card reaches Signals, through the real parser, import and sync. `google` is the
 * test file's own fake of the People API: `vi.mock("@/lib/platforms/gmail/client", …)`.
 */
export function googleWays(google: { people: unknown[] }): { way: string; bring: BringCards; hasOwnId: boolean }[] {
  const file = async (text: string, name: string) => importTakeoutContacts(parseTakeoutContactsText(text, name));
  return [
    { way: "vCard with ids", hasOwnId: true, bring: (...cards) => file(vcards(cards, true), "contacts.vcf") },
    { way: "vCard without ids", hasOwnId: false, bring: (...cards) => file(vcards(cards, false), "contacts.vcf") },
    { way: "CSV", hasOwnId: false, bring: (...cards) => file(csv(cards), "contacts.csv") },
    {
      way: "contact sync",
      hasOwnId: true,
      bring: (...cards) => {
        google.people = people(cards);
        return syncContactsFromGmail("google-account");
      },
    },
  ];
}

export function resetGoogleTables(): void {
  resetCoreTables();
  db.delete(syncCursors).run();
  db.insert(platformAccounts)
    .values({ id: "google-account", platform: "gmail", displayName: "Test Google", authType: "oauth" })
    .onConflictDoNothing()
    .run();
}

/** Everything of one contact that a card of somebody else could change. */
export function contactState(id: string) {
  const { name, firstName, lastName, company, title, email, phone } = getContactById(id)!;
  const channels = listContactChannels(id)
    .map((channel) => `${channel.channelType} ${channel.value}${channel.isPrimary ? " (main)" : ""}`)
    .sort();
  return { name, firstName, lastName, company, title, email, phone, channels };
}

/** Every contact as "name, company". */
export function namesAndCompanies(): string[] {
  return listContacts({ pageSize: 200 })
    .data.map((contact) => `${contact.name}, ${contact.company}`)
    .sort();
}
