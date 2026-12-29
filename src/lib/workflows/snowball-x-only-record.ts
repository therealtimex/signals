import { and, desc, eq, sql } from "drizzle-orm";
import { withoutAddressOrPhone } from "@/lib/agent-tools/private-data";
import { CONTACT_NOTE_KEYS, readContactMetadata } from "@/lib/contacts/contact-notes";
import { db } from "@/lib/db/client";
import { isContactArchived } from "@/lib/db/contact-archive";
import { contactIdentities, contacts } from "@/lib/db/schema";
import type { Contact, WorkflowRun } from "@/lib/db/types";
import { fullNameOf } from "@/lib/platforms/gmail/same-person";
import { readSkippedContactIds, readXHandle, readXOnlyPeople, type XOnlyPerson } from "@/lib/workflows/snowball-x-only";

/** Optional field of the agent's result: the people it found with an X account and no LinkedIn account. */
export const PEOPLE_WITH_ONLY_X_RESULT_KEY = "peopleWithOnlyX";
const MAX_READ_ENTRIES = 500;
const MAX_REPORTED_PEOPLE = 50;
const MAX_NAME_LENGTH = 100;

type Run = Pick<WorkflowRun, "id" | "createdAt" | "startedAt">;

/** A run that waited for its turn began when it was sent. Nothing sets that time again once an agent has the run. */
const beganAt = (run: Run) => run.startedAt ?? run.createdAt;

/**
 * Whether the check of a run that uses LinkedIn leaves the contact out (#756): it was a contact before the run
 * began, holds an X account and no LinkedIn account, and since the run began it neither lost a LinkedIn
 * account nor had another contact merged into it. The report of the agent has no part in this.
 */
export function isKnownContactWithOnlyX(run: Run, contactId: string): boolean {
  const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
  if (!contact || contact.createdWorkflowRunId === run.id || contact.createdAt >= beganAt(run)) return false;
  const platforms = db
    .select({ platform: contactIdentities.platform })
    .from(contactIdentities)
    .where(eq(contactIdentities.contactId, contactId))
    .all()
    .map(({ platform }) => platform);
  if (!platforms.includes("x") || platforms.includes("linkedin")) return false;
  const metadata = readContactMetadata(contact.metadata);
  if (!metadata) return false;
  return CONTACT_NOTE_KEYS.every((key) => {
    const at = metadata[key] ?? 0;
    return typeof at === "number" && at < beganAt(run);
  });
}

/** One line of plain text, at most `MAX_NAME_LENGTH` characters, without control characters. */
function shownName(name: string, xHandle: string | undefined): string {
  const line = name.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").replace(/\s+/g, " ").trim();
  const chars = [...line];
  const short = chars.length > MAX_NAME_LENGTH ? `${chars.slice(0, MAX_NAME_LENGTH - 1).join("").trimEnd()}…` : line;
  return withoutAddressOrPhone(short) ?? (xHandle ? `@${xHandle}` : "Contact");
}

function describeContact(contact: Contact, isMatched: boolean): XOnlyPerson {
  const account = db
    .select()
    .from(contactIdentities)
    .where(and(eq(contactIdentities.contactId, contact.id), eq(contactIdentities.platform, "x")))
    .orderBy(desc(contactIdentities.isActive), desc(contactIdentities.isPrimary))
    .get();
  const xHandle = readXHandle(account?.platformHandle) ?? undefined;
  return {
    name: shownName(fullNameOf(contact), xHandle),
    ...(xHandle ? { xHandle } : {}),
    contactId: contact.id,
    ...(isMatched ? { matchedByRun: true as const } : {}),
  };
}

const getContact = (id: string) => db.select().from(contacts).where(eq(contacts.id, id)).get();

function contactWithXHandle(xHandle: string): Contact | undefined {
  const account = db
    .select({ contactId: contactIdentities.contactId })
    .from(contactIdentities)
    .where(and(eq(contactIdentities.platform, "x"), sql`lower(ltrim(${contactIdentities.platformHandle}, '@')) = ${xHandle.toLowerCase()}`))
    .get();
  return account && getContact(account.contactId);
}

/**
 * Splits the contacts of a run into those it counts and the people it names as not stored. What an
 * earlier report of the run named is judged again. Of the agent's list, somebody who is a contact now
 * is named only when the check would leave that contact out, and it isn't archived.
 */
export function splitXOnlyPeople(
  run: Run,
  cohortIds: string[],
  reported: unknown,
  earlierResult: Record<string, unknown>,
): { contactIds: string[]; people: XOnlyPerson[] } {
  const all = [...new Set([...cohortIds, ...readSkippedContactIds(earlierResult).filter(getContact)])];
  const contactIds = all.filter((id) => !isKnownContactWithOnlyX(run, id));
  const counted = new Set(contactIds);
  const people = all.flatMap((id) => (counted.has(id) ? [] : [describeContact(getContact(id)!, true)]));

  const keysOf = ({ contactId, xHandle }: XOnlyPerson) => [contactId, xHandle && `@${xHandle.toLowerCase()}`];
  const seen = new Set(people.flatMap(keysOf));
  const isNamed = (contact: Contact) =>
    !counted.has(contact.id) && !isContactArchived(contact.metadata) && isKnownContactWithOnlyX(run, contact.id);
  let named = 0;
  const entries: unknown[] = [...readXOnlyPeople(earlierResult), ...(Array.isArray(reported) ? reported.slice(0, MAX_READ_ENTRIES) : [])];
  for (const entry of entries) {
    if (named === MAX_REPORTED_PEOPLE) break;
    const { name, xAccount, xHandle: earlier, contactId } = (entry ?? {}) as Record<string, unknown>;
    const xHandle = readXHandle(earlier ?? xAccount);
    const contact = typeof contactId === "string" ? getContact(contactId) : xHandle ? contactWithXHandle(xHandle) : undefined;
    // A contact ID without a contact: an earlier report named somebody who has been deleted since.
    if (contact ? !isNamed(contact) : contactId || !xHandle) continue;
    if (contact ? seen.has(contact.id) : seen.has(`@${xHandle!.toLowerCase()}`)) continue;
    const person = contact
      ? describeContact(contact, false)
      : { name: shownName(typeof name === "string" ? name : "", xHandle!), xHandle: xHandle! };
    for (const key of keysOf(person)) seen.add(key);
    people.push(person);
    named += 1;
  }
  return { contactIds, people };
}
