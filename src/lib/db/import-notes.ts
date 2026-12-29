/**
 * What an import or sync wrote on a contact's job, email address or phone number, noted in the row's `metadata` (#561).
 * The queries that write these rows set it, so it says for every write whether the value came from an address book or was
 * decided here: typed, cleared or stored by an agent. Internal: it leaves no route, tool or page, and a caller can't set it.
 */
const NOTE_KEY = "signalsImport";

export type ImportedFrom = "google" | "linkedin";
/** A file and a sync of the same address book are one source. */
const IMPORTS = new Map<string | undefined, ImportedFrom>([
  ["import:linkedin_csv", "linkedin"],
  ["import:gmail_takeout", "google"],
  ["sync:gmail_contacts", "google"],
]);
export const importedFrom = (source: string | undefined) => IMPORTS.get(source);

/** A key that is missing isn't known: the row is from an earlier version. */
type Note = {
  /** The title of a job as it was brought, or that it never had one. Null: decided here. */
  title?: { from?: ImportedFrom; value: string | null } | null;
  /** Who made the job the current one, or the address the main one. Null: decided here. */
  picked?: ImportedFrom | null;
};
type Row = { metadata?: string | null; source: string; createdAt: number; updatedAt: number };

function objectIn(metadata: string | null | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(metadata ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const readNote = (metadata: string | null | undefined) => (objectIn(metadata)?.[NOTE_KEY] ?? {}) as Note;

function withNote(metadata: string | null, { title, picked }: Note): string | null {
  const root = objectIn(metadata);
  if (!root) return metadata;
  const { [NOTE_KEY]: before, ...rest } = root;
  if (title === undefined && picked === undefined) return before === undefined ? metadata : JSON.stringify(rest);
  return JSON.stringify({ ...rest, [NOTE_KEY]: { title, picked } });
}

/** A row for everything that leaves the database layer. */
export function withoutNote<T extends { metadata: string | null }>(row: T): T {
  return row.metadata?.includes(NOTE_KEY) ? { ...row, metadata: withNote(row.metadata, {}) } : row;
}

/** What a write sets: the title, and whether the row is made the current job or the main address. */
type Write = { title?: string | null; isPicked?: boolean };

export function noteOfNewRow(metadata: Record<string, unknown> | undefined, { title, isPicked }: Write, source: string): string {
  const from = importedFrom(source);
  // No title is no decision: an import can fill it in.
  const ofTitle = title ? (from ? { from, value: title } : null) : { value: null };
  return withNote(JSON.stringify(metadata ?? {}), {
    ...(title === undefined ? {} : { title: ofTitle }),
    ...(isPicked ? { picked: from ?? null } : {}),
  })!;
}

/** The metadata of a stored row after a write. Metadata that is sent replaces the stored one, but never the note. */
export function noteAfterWrite(stored: string | null, sent: Record<string, unknown> | undefined, { title, isPicked }: Write, source?: string): string | null {
  const from = importedFrom(source);
  return withNote(sent ? JSON.stringify(sent) : stored, {
    ...readNote(stored),
    ...(title === undefined ? {} : { title: from ? { from, value: title } : null }),
    ...(isPicked ? { picked: from ?? null } : {}),
  });
}

/** Nothing has changed the row since it was created. */
const isUntouched = (row: Row) => row.updatedAt === row.createdAt;

/** Which import made a job the current one, or an address the main one. Nothing when it was decided here or isn't known. */
export function pickedBy(row: Row): ImportedFrom | undefined {
  const { picked } = readNote(row.metadata);
  return picked === undefined && isUntouched(row) ? importedFrom(row.source) : (picked ?? undefined);
}

/** Whether the title was typed, cleared or stored by an agent. False when that isn't known. */
export const isTitleDecidedHere = (job: Row) => readNote(job.metadata).title === null;

/** Whether an import can write the title: it is the one this source brought, or the job never had one. */
export function canImportTitle(job: Row & { title: string | null }, from: ImportedFrom | undefined): boolean {
  const { title } = readNote(job.metadata);
  if (title === null) return false;
  if (!title) return isUntouched(job) && (!job.title || importedFrom(job.source) === from);
  return (title.value ?? "") === (job.title ?? "") && (!job.title || title.from === from);
}

/**
 * The metadata when an import brings what a row from an earlier version has already: from now on the value follows this
 * source. What is known of the row stays.
 */
export function noteOfSameValue(row: Row & { metadata: string | null }, { title, isPicked }: Write, source: string): string | null {
  const { title: ofTitle, picked } = readNote(row.metadata);
  const from = (isUntouched(row) && importedFrom(row.source)) || importedFrom(source);
  if (!from) return row.metadata;
  return withNote(row.metadata, {
    title: ofTitle === undefined && title ? { from, value: title } : ofTitle,
    picked: picked === undefined && isPicked ? from : picked,
  });
}

/** The metadata of the job that is kept when two become one: what it takes over from the other one keeps its note. */
export function noteOfFold(kept: string | null, other: string | null, takes: { title: boolean; isCurrent: boolean }): string | null {
  const [note, taken] = [readNote(kept), readNote(other)];
  return withNote(kept, { title: takes.title ? taken.title : note.title, picked: takes.isCurrent ? taken.picked : note.picked });
}
