import { eq, and, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contacts, contactIdentities } from "@/lib/db/schema";
import type { ContactIdentity } from "@/lib/db/types";
import { takeAccountOffContact } from "@/lib/db/queries/contact-profile-writes";
import { createContact, getContactById, updateContact, recalcEnrichment } from "@/lib/db/queries/contacts";
import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import {
  createCardMatcher,
  personAt,
  savedNames,
  withNames,
  type CardMatcher,
  type CardOwner,
  type FoundContact,
  type KnownContact,
} from "@/lib/platforms/gmail/find-known-contact";
import { hasFullName, namesFit, withoutTextBehindComma, type PersonName } from "@/lib/platforms/gmail/same-person";
import { createCardJobs, type CardJobs } from "@/lib/platforms/gmail/card-jobs";
import { takeNameOf } from "@/lib/platforms/gmail/update-known-contact";
import type { SyncResult } from "@/lib/platforms/adapter";
import { projectOwnerConnectedTo } from "@/lib/graph/relationship-edges";
import { parseCsv } from "@/lib/platforms/csv-records";

/** Shape of a single row from LinkedIn's Connections CSV export. */
export interface LinkedInCsvRow {
  firstName: string;
  lastName: string;
  url: string;
  email: string;
  company: string;
  position: string;
  connectedOn: string;
}

/**
 * Parse a LinkedIn Connections CSV string into typed rows.
 *
 * LinkedIn exports clean UTF-8 CSVs with this header:
 *   First Name,Last Name,URL,Email Address,Company,Position,Connected On
 *
 * Read with the shared CSV reader (`parseCsv`), so a quoted field may span lines, as a multi-line
 * Position does. Handles an optional BOM and empty trailing lines.
 */
export function parseLinkedInCsv(text: string): LinkedInCsvRow[] {
  return readLinkedInCsv(text).rows;
}

/** The rows, and the lines of the file with a row that has something in it, but no name. */
export function readLinkedInCsv(text: string): { rows: LinkedInCsvRow[]; linesWithoutName: number[] } {
  // Whitespace-only lines are skipped, as when this read the file line by line.
  const records: string[][] = [];
  const lines: number[] = [];
  for (const { fields, line } of parseCsv(text).records) {
    if (fields.length === 1 && fields[0].trim().length === 0) continue;
    records.push(fields);
    lines.push(line);
  }
  const linesWithoutName: number[] = [];
  if (records.length < 2) return { rows: [], linesWithoutName }; // Need at least header + one data row

  // LinkedIn CSVs may have a "Notes:" preamble before the actual header.
  // Scan for the real header line containing "First Name".
  let headerLineIdx = 0;
  for (let i = 0; i < Math.min(records.length, 10); i++) {
    if (records[i].join(",").toLowerCase().includes("first name")) {
      headerLineIdx = i;
      break;
    }
  }

  // Parse header to discover column indices (LinkedIn may vary casing/order)
  const headerFields = records[headerLineIdx];
  const colMap = new Map<string, number>();
  for (let i = 0; i < headerFields.length; i++) {
    colMap.set(headerFields[i].trim().toLowerCase(), i);
  }

  // Map known column names
  const firstNameIdx = colMap.get("first name") ?? -1;
  const lastNameIdx = colMap.get("last name") ?? -1;
  const urlIdx = colMap.get("url") ?? -1;
  const emailIdx = colMap.get("email address") ?? -1;
  const companyIdx = colMap.get("company") ?? -1;
  const positionIdx = colMap.get("position") ?? -1;
  const connectedOnIdx = colMap.get("connected on") ?? -1;

  // Require at least firstName + lastName columns
  if (firstNameIdx === -1 || lastNameIdx === -1) {
    throw new Error("Invalid LinkedIn CSV: missing 'First Name' or 'Last Name' columns");
  }

  const rows: LinkedInCsvRow[] = [];
  for (let i = headerLineIdx + 1; i < records.length; i++) {
    const fields = records[i];
    const firstName = (fields[firstNameIdx] ?? "").trim();
    const lastName = (fields[lastNameIdx] ?? "").trim();

    // Skip rows with no name. LinkedIn CSVs sometimes have empty trailing rows: they are no rows at all.
    if (!firstName && !lastName) {
      if (fields.some((value) => value.trim())) linesWithoutName.push(lines[i]);
      continue;
    }

    rows.push({
      firstName,
      lastName,
      url: (fields[urlIdx] ?? "").trim(),
      email: (fields[emailIdx] ?? "").trim(),
      company: (fields[companyIdx] ?? "").trim(),
      position: (fields[positionIdx] ?? "").trim(),
      connectedOn: (fields[connectedOnIdx] ?? "").trim(),
    });
  }

  return { rows, linesWithoutName };
}

/**
 * Extract the LinkedIn vanity name (slug) from a profile URL.
 * e.g. "https://www.linkedin.com/in/john-smith" → "john-smith"
 *      "https://www.linkedin.com/in/john-smith/" → "john-smith"
 */
function extractVanityName(url: string): string | null {
  if (!url) return null;
  const match = url.match(/linkedin\.com\/in\/([^/?#]+)/);
  if (!match) return null;
  return match[1].replace(/\/+$/, "");
}

/**
 * Import LinkedIn CSV rows into Signals contacts.
 *
 * Dedup strategy:
 *   1. Check contactIdentities for platform="linkedin" + matching vanityName
 *   2. If no identity match but email exists, check contact_channels (email). Two people can share an
 *      address, so the name has to fit too, by the same rule as for a Google card (#766)
 *   3. Otherwise create new contact + identity
 *
 * CSV provides company + position fields that API sync doesn't. They are written when all rows are placed, by the same rules
 * as the jobs on Google cards (`createCardJobs`).
 */
export function importLinkedInCsv(rows: LinkedInCsvRow[], workflowRunId?: string): SyncResult {
  const result: SyncResult = { added: 0, updated: 0, skipped: 0, errors: [] };
  const matcher = createCardMatcher();
  const all = rows.map((row): FileRow => ({ row, person: personAt(nameIn(row), row.email), vanityName: extractVanityName(row.url) }));
  matcher.expect(all.map(({ person }) => person));
  const jobs = createCardJobs("import:linkedin_csv", workflowRunId);

  for (const one of all) {
    const { row } = one;
    try {
      db.transaction(() => processRow(one, all, matcher, jobs, result, workflowRunId));
    } catch (err) {
      jobs.miss();
      const name = `${row.firstName} ${row.lastName}`.trim();
      result.errors.push(
        `Failed to process ${name}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  jobs.write(result);

  return result;
}

/** A row with who it is and the account it is about. */
type FileRow = { row: LinkedInCsvRow; person: CardOwner; vanityName: string | null };

const fullNameOf = (row: LinkedInCsvRow) => [row.firstName, row.lastName].filter(Boolean).join(" ");

/** The name of a row as it is compared: "Hill, CPA" in the field for the last name is Hill. */
function nameIn({ firstName, lastName }: LinkedInCsvRow): PersonName {
  const last = firstName ? withoutTextBehindComma(lastName) : lastName;
  return { name: [firstName, last].filter(Boolean).join(" "), firstName, lastName: last };
}

/** Who a row is. A contact with exactly its name as it is written there, such as "Alice Hill, Realtor", is found too. */
function findPerson({ row, person }: FileRow, matcher: CardMatcher): FoundContact {
  const found = matcher.find(person);
  const written = { name: fullNameOf(row), firstName: row.firstName, lastName: row.lastName };
  if (found.kind === "known" || written.name === person.name.name) return found;
  const alike = matcher.find({ ...person, name: written });
  return alike.kind === "known" && matcher.isItsName(written, alike.contact) ? alike : found;
}

function isFromFile(account: ContactIdentity): boolean {
  try {
    return (JSON.parse(account.platformData ?? "{}") as { source?: string } | null)?.source === "csv_import";
  } catch {
    return false;
  }
}

/**
 * Whether this import once put an account on a contact that was there before, only because of the email
 * address. An account that somebody or something else attached, or that the contact was created with,
 * says who the contact is, whatever its name. So does one that somebody confirmed later (`provenanceKind`). A contact that this
 * import created came with the first of its accounts from a file, and later ones were put there by the address.
 */
function wasPutOnByAddress(account: ContactIdentity, createdSourceDetail: string | null): boolean {
  if (!isFromFile(account) || account.provenanceKind) return false;
  if (createdSourceDetail !== "import:linkedin_csv") return true;
  const first = db
    .select()
    .from(contactIdentities)
    .where(and(eq(contactIdentities.contactId, account.contactId), eq(contactIdentities.platform, "linkedin")))
    .orderBy(sql`rowid`)
    .all()
    .find(isFromFile);
  return first?.id !== account.id;
}

const canBeOne = (a: PersonName, b: PersonName) => namesFit(a, b) || namesFit(b, a);

/** What is kept with an account from the file. The name says later whose account it was, whatever the contact is called by then. */
const accountData = (row: LinkedInCsvRow, person: CardOwner) =>
  withNames(JSON.stringify({ source: "csv_import", connectedOn: row.connectedOn }), { cardName: person.name });

const emailKey = (email: string) => email.trim().toLowerCase();

/**
 * Whether a person made a contact, by hand or through the REST route. A mail scan, an agent, Google or a LinkedIn file can have made
 * it for somebody who was there under another name: Liz Hill writes as Elizabeth Hill.
 */
const isMadeByPerson = ({ createdSourceDetail }: KnownContact) => createdSourceDetail === "manual:create_contact" || createdSourceDetail === "api:create_contact";

/**
 * Where an account belongs that stands on a contact with another name than its row. Undefined when it stays there: the user can
 * have renamed the contact, and people change their names on LinkedIn, so another name alone doesn't say that an earlier import
 * put it on the wrong person. Something has to show a second person: another contact with an address of this one that a person made
 * and that has the row's name, or somebody else in the file, or with an account that is here too, who has the contact's name.
 * Who made a contact only matters for that. The account then goes to the contact with the row's name, whoever made it.
 */
function whereElse(account: ContactIdentity, { person }: FileRow, owner: KnownContact, all: FileRow[], matcher: CardMatcher): FoundContact | undefined {
  const emails = listContactChannels(owner.id).flatMap(({ channelType, value }) => (channelType === "email" ? [value] : []));
  const found = matcher.find({ ...person, emails });
  // "Hill" fits every Hill, so such a contact isn't surely this one. Nor does a row with only a part of a name say that it is: "E. Hill"
  // isn't surely Emma Hill's.
  const isIts = (contact: KnownContact) => matcher.hasNameOf(person.name, contact) && (found.kind === "unclear" || hasFullName(person.name) || matcher.isItsName(person.name, contact));
  const itsContacts = (found.kind === "known" ? [found.contact] : found.kind === "unclear" ? found.fitting : []).filter(isIts);
  if (itsContacts.some(isMadeByPerson)) return found;

  const keys = new Set(emails.map(emailKey));
  const here = listIdentitiesByContact(owner.id).filter((one) => one.platform === "linkedin" && one.id !== account.id && isFromFile(one));
  const ids = new Set(here.map((one) => one.platformUserId));
  const inFile = all.filter((other) => other.person.emails.some((email) => keys.has(emailKey(email))) || (other.vanityName && ids.has(other.vanityName)));
  const names = [...inFile.map((other) => other.person.name), ...here.flatMap((one) => savedNames(one).cardName ?? [])];
  if (!names.some((name) => matcher.fits(name, owner) && !canBeOne(name, person.name))) return undefined;
  return itsContacts.length > 0 ? found : { kind: "new", knownAddress: true };
}

/** Process a single CSV row — create, update, or enrich an existing contact. */
function processRow(
  one: FileRow,
  all: FileRow[],
  matcher: CardMatcher,
  jobs: CardJobs,
  result: SyncResult,
  workflowRunId?: string,
): void {
  const { row, person, vanityName } = one;
  const fullName = fullNameOf(row);
  const job = { company: row.company, title: row.position };

  if (!vanityName && !fullName) {
    // Row has no usable identifier — skip it (e.g. all-empty rows with just a date)
    result.skipped++;
    return;
  }

  // Skip rows where name is just whitespace artifacts from malformed CSV
  if (!fullName && !row.email) {
    result.skipped++;
    return;
  }

  // --- Tier 1: match by LinkedIn identity ---
  let misplaced: ContactIdentity | undefined;
  let found: FoundContact | undefined;
  if (vanityName) {
    const existingIdentity = db
      .select()
      .from(contactIdentities)
      .where(
        and(
          eq(contactIdentities.platform, "linkedin"),
          eq(contactIdentities.platformUserId, vanityName)
        )
      )
      .get();

    const owner = existingIdentity && getContactById(existingIdentity.contactId);
    const isNameFitting = !!owner && matcher.fits(person.name, owner);
    // Kept since the name of a row fitted the contact: then the account is where it belongs, whatever changed since.
    const { cardName } = savedNames(existingIdentity);
    if (owner && !isNameFitting && !cardName && wasPutOnByAddress(existingIdentity, owner.createdSourceDetail)) {
      const elsewhere = whereElse(existingIdentity, one, owner, all, matcher);
      if (elsewhere) misplaced = existingIdentity;
      if (elsewhere?.kind !== "new") found = elsewhere;
    }
    if (existingIdentity && !misplaced) {
      const isSamePerson = isNameFitting || (!!cardName && canBeOne(cardName, person.name));
      const platformData = withNames(existingIdentity.platformData, { cardName: person.name });
      if (isSamePerson && isFromFile(existingIdentity) && platformData !== existingIdentity.platformData) {
        db.update(contactIdentities).set({ platformData }).where(eq(contactIdentities.id, existingIdentity.id)).run();
      }
      jobs.place(existingIdentity.contactId);
      // The email only when it is surely this person.
      const email = isSamePerson ? row.email : "";
      if (email) updateContact(existingIdentity.contactId, { email }, "import:linkedin_csv");
      matcher.take(person, existingIdentity.contactId);
      // The account says who it is, not what the user calls the contact. So only one without a name gets it.
      if (owner && isNameFitting) takeNameOf(owner, person.name, matcher.otherNames, { completes: false });

      recalcEnrichment(existingIdentity.contactId);
      projectOwnerConnectedTo(existingIdentity.contactId, "import:linkedin_csv");
      jobs.add(existingIdentity.contactId, fullName || row.email, { ...job, email });
      result.updated++;
      return;
    }
  }

  // --- Tier 2: match by email channel and name ---
  let isAddressKnown = false;
  if (row.email) found ??= findPerson(one, matcher);
  if (found) {
    if (found.kind === "unclear") {
      result.skipped++;
      (result.unclear ??= []).push(fullName);
      jobs.miss(found.fitting.map(({ id }) => id), Boolean(row.company || row.position));
      return;
    }

    if (found.kind === "new") {
      isAddressKnown = found.knownAddress;
    } else {
      const existingContact = found.contact;
      jobs.place(existingContact.id);
      if (misplaced) takeAccountOffContact(misplaced, "import:linkedin_csv");
      matcher.take(person, existingContact.id);
      // Without a name that says who it is, the contact would fit the next person with this address too.
      takeNameOf(existingContact, person.name, matcher.otherNames, { completes: true });

      // Add LinkedIn identity to existing contact
      if (vanityName) {
        createIdentity({
          contactId: existingContact.id,
          platform: "linkedin",
          platformUserId: vanityName,
          platformHandle: vanityName || fullName,
          platformUrl: row.url || null,
          platformData: accountData(row, person),
        });
      }

      recalcEnrichment(existingContact.id);
      projectOwnerConnectedTo(existingContact.id, "import:linkedin_csv");
      jobs.add(existingContact.id, fullName || row.email, { ...job, email: row.email });
      result.updated++;
      return;
    }
  }

  // --- Tier 3: create new contact + identity ---
  if (misplaced) takeAccountOffContact(misplaced, "import:linkedin_csv");
  const contact = createContact({
    name: fullName || "Unknown",
    firstName: row.firstName || undefined,
    lastName: row.lastName || undefined,
    email: row.email || undefined,
    profileUrl: row.url || undefined,
  }, {
    tag: "import:linkedin_csv",
    workflowRunId: workflowRunId ?? null,
  });
  matcher.take(person, contact.id);

  if (vanityName) {
    createIdentity({
      contactId: contact.id,
      platform: "linkedin",
      platformUserId: vanityName,
      platformHandle: vanityName || fullName,
      platformUrl: row.url || null,
      platformData: accountData(row, person),
    });

    recalcEnrichment(contact.id);
  }

  projectOwnerConnectedTo(contact.id, "import:linkedin_csv");
  jobs.add(contact.id, fullName || row.email, { ...job, email: row.email });
  result.added++;
  if (isAddressKnown) result.addedWithKnownAddress = (result.addedWithKnownAddress ?? 0) + 1;
}
