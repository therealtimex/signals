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

/** A mail scan guesses the company from the address. Nobody decided that, so every import can replace it. */
const SCANS = new Set<string | undefined>(["email_domain", "sync:himalaya_correspondents"]);
/** Values from before these tables, copied at the start of Signals: who wrote them isn't known. */
const BACKFILLS = new Set<string | undefined>(["backfill:contacts-company-title", "backfill:contacts-scalars"]);

/** Who a write stands for: an import, a mail scan, or somebody here (null). Undefined: not known. */
function writerOf(source: string | undefined): ImportedFrom | "scan" | null | undefined {
  if (SCANS.has(source)) return "scan";
  return BACKFILLS.has(source) ? undefined : (importedFrom(source) ?? null);
}

/** A key that is missing isn't known: the row is from an earlier version. */
type Note = {
  /** The title of a job as it was brought, or that it never had one. Null: decided here. */
  title?: { from?: ImportedFrom; value: string | null } | null;
  /** Who made the job the current one, or the address the main one. Null: decided here. */
  picked?: ImportedFrom | "scan" | null;
  /** The ids of the companies that the job had before somebody corrected it here. A card with one of them means this job. */
  was?: string[];
  /** The company that a card named, by the key of the name it had there. The company can have another name since then. */
  names?: Record<string, string>;
};
type Row = { metadata?: string | null; title?: string | null; source: string; createdAt: number; updatedAt: number };

function objectIn(metadata: string | null | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(metadata ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const readNote = (metadata: string | null | undefined) => (objectIn(metadata)?.[NOTE_KEY] ?? {}) as Note;

function withNote(metadata: string | null, { title, picked, was, names }: Note): string | null {
  const root = objectIn(metadata);
  if (!root) return metadata;
  const { [NOTE_KEY]: before, ...rest } = root;
  const hasNames = Object.keys(names ?? {}).length > 0;
  if (title === undefined && picked === undefined && !was?.length && !hasNames) return before === undefined ? metadata : JSON.stringify(rest);
  return JSON.stringify({ ...rest, [NOTE_KEY]: { title, picked, ...(was?.length ? { was } : {}), ...(hasNames ? { names } : {}) } });
}

/** A row for everything that leaves the database layer. */
export function withoutNote<T extends { metadata: string | null }>(row: T): T {
  return row.metadata?.includes(NOTE_KEY) ? { ...row, metadata: withNote(row.metadata, {}) } : row;
}

/** What a write sets: the title, whether the row is made the current job or the main address (or was it), and another company. */
type Write = { title?: string | null; isPicked?: boolean; wasPicked?: boolean; company?: { before: string; after: string } };

/** The companies that a job had, the first one first. Back at one of them, that one and those after it are none any more. */
function earlierCompanies(was: string[] = [], { before, after }: { before: string; after: string }): string[] {
  const all = [...was, before];
  return all.includes(after) ? all.slice(0, all.indexOf(after)) : all;
}

export function noteOfNewRow(metadata: Record<string, unknown> | undefined, { title, isPicked }: Write, source: string): string {
  const writer = writerOf(source);
  // No title is no decision: an import can fill it in.
  const ofTitle = !title ? { value: null } : writer === "scan" ? undefined : writer && { from: writer, value: title };
  return withNote(JSON.stringify(metadata ?? {}), {
    ...(title === undefined ? {} : { title: ofTitle }),
    ...(isPicked ? { picked: writer } : {}),
  })!;
}

/** The metadata of a stored row after a write. Metadata that is sent replaces the stored one, but never the note. */
export function noteAfterWrite(stored: string | null, sent: Record<string, unknown> | undefined, { title, isPicked, wasPicked, company }: Write, source?: string): string | null {
  const from = importedFrom(source);
  const writer = writerOf(source);
  const note = readNote(stored);
  return withNote(sent ? JSON.stringify(sent) : stored, {
    ...note,
    ...(company ? { was: earlierCompanies(note.was, company) } : {}),
    ...(title === undefined ? {} : { title: from ? { from, value: title } : null }),
    // A scan that sees the current job again says nothing about it.
    ...(isPicked && !(writer === "scan" && wasPicked) ? { picked: writer } : {}),
  });
}

/** Nothing has changed the row since it was created. */
const isUntouched = (row: Row) => row.updatedAt === row.createdAt;

/** Whether an import can replace the current job or main address: it brought that one itself, or a mail scan guessed it. */
export function canReplace(row: Row, from: ImportedFrom | undefined): boolean {
  const { picked } = readNote(row.metadata);
  if (picked !== undefined) return picked === "scan" || (picked !== null && picked === from);
  // From an earlier version. A scan changes its job each time, but never gives it a title.
  if (SCANS.has(row.source)) return isUntouched(row) || row.title === null;
  return isUntouched(row) && from !== undefined && importedFrom(row.source) === from;
}

/**
 * Whether a card with another title at the same company means this job: its title was decided here or came from the other
 * source. A former job counts only if it was the current one or an import brought it, not one that was entered as a former one.
 */
export function hasFixedTitle(job: Row & { isCurrent: boolean }, from: ImportedFrom | undefined, hasPage: boolean): boolean {
  const { title, picked } = readNote(job.metadata);
  if (!job.isCurrent && picked === undefined && !importedFrom(job.source)) return false;
  return title === null || hasPage || Boolean(title?.from && title.from !== from);
}

/**
 * Whether an import can write the title: it is the one this source brought, or the job never had one. A scan changes its job
 * each time and gives it no title, so the job of one from an earlier version counts as never having had one.
 */
export function canImportTitle(job: Row & { title: string | null }, from: ImportedFrom | undefined): boolean {
  const { title } = readNote(job.metadata);
  if (title === null) return false;
  if (!title) return (isUntouched(job) || (SCANS.has(job.source) && job.title === null)) && (!job.title || importedFrom(job.source) === from);
  return (title.value ?? "") === (job.title ?? "") && (!job.title || title.from === from);
}

/** Whether nothing is known of who wrote the title: the job is from 0.2.47 or an earlier version. */
export const hasUnknownTitle = (job: Row) => readNote(job.metadata).title === undefined;

/**
 * Whether a title that is the department on a card was read from there by a version up to 0.2.48. Release 0.2.48 noted that the title
 * came from Google. A version up to 0.2.47 left no note, wrote the title of the current job at each import, and kept the source of the job. So
 * without a note, a job that a person or an agent stored counts as theirs, and one of LinkedIn or a mail scan only if it was changed since.
 */
export function isTitleFromDepartment(job: Row & { title: string | null }, from: ImportedFrom | undefined): boolean {
  const { title } = readNote(job.metadata);
  if (title === null) return false;
  if (title && (title.value ?? "") === (job.title ?? "")) return title.from === from;
  return importedFrom(job.source) === from || (Boolean(writerOf(job.source)) && !isUntouched(job));
}

/**
 * The metadata of a stored job before a write. Until its first change, the title of a job of LinkedIn is LinkedIn's: noted now, or the change
 * would look like one of a version up to 0.2.47 (`isTitleFromDepartment`).
 */
export function noteOfOwnTitle(job: Row & { metadata: string | null; title: string | null }): string | null {
  const note = readNote(job.metadata);
  const isOwn = note.title === undefined && job.title && importedFrom(job.source) === "linkedin" && isUntouched(job);
  return isOwn ? withNote(job.metadata, { ...note, title: { from: "linkedin", value: job.title } }) : job.metadata;
}

/**
 * The metadata when an import brings what a row from an earlier version has already: from now on the value follows this
 * source. What is known of the row stays.
 */
export function noteOfSameValue(row: Row & { metadata: string | null }, { title, isPicked }: Write, source: string): string | null {
  const note = readNote(row.metadata);
  const { title: ofTitle, picked } = note;
  const from = (isUntouched(row) && importedFrom(row.source)) || importedFrom(source);
  if (!from) return row.metadata;
  return withNote(row.metadata, {
    ...note,
    title: ofTitle === undefined && title ? { from, value: title } : ofTitle,
    picked: (picked === undefined || picked === "scan") && isPicked ? from : picked,
  });
}

/** Whether a job had this company before it was corrected here. */
export const wasAtCompany = (job: Row & { orgId: string }, orgId: string) => job.orgId !== orgId && (readNote(job.metadata).was?.includes(orgId) ?? false);

/** The metadata of a job once a card named its company, or an earlier one of it. */
export function noteOfCompanyName(metadata: string | null, key: string, orgId: string): string | null {
  const note = readNote(metadata);
  return note.names?.[key] === orgId ? metadata : withNote(metadata, { ...note, names: { ...note.names, [key]: orgId } });
}

/** The id of the company that had this name when a card brought it for the job. */
export function companyNamedOnCard(metadata: string | null, key: string): string | undefined {
  const { names = {} } = readNote(metadata);
  return Object.hasOwn(names, key) ? names[key] : undefined;
}

/** The keys of the names under which cards brought this company for the job. */
export function listNamesOnCards(metadata: string | null, orgId: string): string[] {
  return Object.entries(readNote(metadata).names ?? {}).flatMap(([key, id]) => (id === orgId ? [key] : []));
}

/** Whether a card brought this company for the job under another name, and none under this one. */
export function hasCompanyByOtherName(metadata: string | null, key: string, orgId: string): boolean {
  const { names = {} } = readNote(metadata);
  return companyNamedOnCard(metadata, key) !== orgId && Object.values(names).includes(orgId);
}

/** The metadata of a job that had company `before`, once that one became a part of `after`. */
export function noteOfMergedCompany(metadata: string | null, before: string, after: string): string | null {
  const note = readNote(metadata);
  const names = Object.entries(note.names ?? {});
  if (!note.was?.includes(before) && !names.some(([, id]) => id === before)) return metadata;
  const kept = (id: string) => (id === before ? after : id);
  return withNote(metadata, { ...note, was: [...new Set(note.was?.map(kept))], names: Object.fromEntries(names.map(([key, id]) => [key, kept(id)])) });
}

/**
 * The metadata of the row that is kept when two become one. What it takes over from the other one keeps its note. What both
 * have counts as decided here when it was on either (`same`).
 */
export function noteOfFold(
  kept: string | null,
  other: string | null,
  { takes = {}, same }: { takes?: { title?: boolean; isPicked?: boolean }; same: { title?: boolean; isPicked?: boolean } },
): string | null {
  const [note, taken] = [readNote(kept), readNote(other)];
  return withNote(kept, {
    title: takes.title || (same.title && taken.title === null) ? taken.title : note.title,
    picked: takes.isPicked || (same.isPicked && taken.picked === null) ? taken.picked : note.picked,
    was: [...new Set([...(note.was ?? []), ...(taken.was ?? [])])],
    names: { ...taken.names, ...note.names },
  });
}
