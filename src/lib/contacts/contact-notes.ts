import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contacts } from "@/lib/db/schema";

/** When a LinkedIn account last left the contact. */
export const LINKEDIN_ACCOUNT_LEFT_KEY = "linkedInAccountLeftAt";
/** When another contact was last merged into this one. */
export const CONTACT_MERGED_IN_KEY = "contactMergedInAt";
/**
 * Times in a contact's metadata, in unix seconds. Signals alone writes them, and the check of a Snowball
 * run reads them (#756).
 */
export const CONTACT_NOTE_KEYS = [LINKEDIN_ACCOUNT_LEFT_KEY, CONTACT_MERGED_IN_KEY] as const;

const now = () => Math.floor(Date.now() / 1000);

/** Null for a text that isn't a JSON object: it says nothing, and has no place for a note. */
export function readContactMetadata(metadata: string | null): Record<string, unknown> | null {
  try {
    const root: unknown = JSON.parse(metadata ?? "{}");
    return root && typeof root === "object" && !Array.isArray(root) ? (root as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Called in the write that the note is about, after everything else that writes the metadata there. */
export function noteOnContact(contactId: string, key: (typeof CONTACT_NOTE_KEYS)[number]): void {
  const row = db.select({ metadata: contacts.metadata }).from(contacts).where(eq(contacts.id, contactId)).get();
  const root = row && readContactMetadata(row.metadata);
  if (!root) return;
  root[key] = now();
  db.update(contacts).set({ metadata: JSON.stringify(root) }).where(eq(contacts.id, contactId)).run();
}

/**
 * The metadata to store, with the notes as they are stored now. Metadata that couldn't be read had no
 * place for a note, so when readable metadata replaces it, the notes have the time of that write.
 */
export function keepContactNotes(stored: string | null, next: string | null): string | null {
  const before = readContactMetadata(stored);
  const after = readContactMetadata(next);
  if (!before && !after) return next;
  const notes = Object.fromEntries(CONTACT_NOTE_KEYS.map((key) => [key, before ? before[key] : now()]));
  if (CONTACT_NOTE_KEYS.every((key) => after?.[key] === notes[key])) return next;
  return JSON.stringify({ ...after, ...notes });
}
