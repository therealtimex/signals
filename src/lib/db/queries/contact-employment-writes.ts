import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import {
  createContactEmployment,
  deleteContactEmployment,
  findEmploymentByNaturalKey,
  getContactEmploymentById,
  isSharedEmployment,
  listContactEmployments,
  resolveCurrentEmployment,
  updateContactEmployment,
  type CreateContactEmploymentInput,
} from "@/lib/db/queries/contact-employments";
import { pickCurrentEmployment, readEmploymentsAsStored } from "@/lib/db/queries/current-employment";
import { ensureOrgByName, findOrgByName, getOrgById } from "@/lib/db/queries/orgs";
import { fillPrivateEntry, listPrivateIds } from "@/lib/db/queries/private-entries";
import { readJobValuePage } from "@/lib/contacts/field-evidence";
import {
  canImportTitle, canReplace, companyNamedOnCard, hasCompanyByOtherName, hasFixedTitle, hasUnknownTitle, importedFrom, isTitleFromDepartment, noteAfterWrite, noteOfCompanyName, noteOfSameValue, wasAtCompany,
} from "@/lib/db/import-notes";
import { orgDedupeKey } from "@/lib/db/backfills/org-names";
import { normalizeEmploymentTitle } from "@/lib/db/employment-fold";
import { contactEmployments } from "@/lib/db/schema";
import { resolveSurvivingOrgId } from "@/lib/orgs/tombstone";
import type { ContactEmployment } from "@/lib/db/types";
import type { CreationProvenance } from "@/lib/db/creation-provenance-input";

export class EmploymentWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmploymentWriteError";
  }
}

export type EmploymentInput = {
  id?: string;
  orgId?: string;
  orgName?: string;
  title?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  isCurrent?: boolean;
  scope?: "shared" | "local_only";
  /** Of a new row of the contact form: a stored job that is current or ended in another way is another one. */
  isExact?: boolean;
};

const hasCompany = (employment: EmploymentInput) => Boolean(employment.orgId?.trim() || employment.orgName?.trim());

/**
 * An entry can be stored when it has a company, or the id of a job of this contact, which then keeps its company. With
 * `keepPrivate`, the id of a private job counts as an unknown one, so the answer is the same for both.
 */
function isStorable(contactId: string, employment: EmploymentInput, keepPrivate = false): boolean {
  if (hasCompany(employment)) return true;
  const job = employment.id ? getContactEmploymentById(employment.id) : undefined;
  return job?.contactId === contactId && (!keepPrivate || isSharedEmployment(job));
}

/** The places in the list of the entries that `syncEmploymentInputs` leaves out. */
export function findUnstorableEmployments(contactId: string, employments: EmploymentInput[], keepPrivate = false): number[] {
  return employments.flatMap((employment, index) => (isStorable(contactId, employment, keepPrivate) ? [] : [index]));
}

function resolveOrgId(
  input: EmploymentInput,
  source: string,
  provenance?: CreationProvenance,
): string {
  if (input.orgId?.trim()) {
    const org = getOrgById(input.orgId.trim());
    if (!org) {
      throw new EmploymentWriteError(`Organization not found: ${input.orgId}`);
    }
    return org.id;
  }

  const orgName = input.orgName?.trim() ?? "";
  if (!orgName) {
    throw new EmploymentWriteError("orgId or orgName is required for an employment");
  }

  return ensureOrgByName(orgName, source, provenance).id;
}

/** An entry has the ID of a job that this contact doesn't have, or no longer. */
export class EmploymentGoneError extends EmploymentWriteError {}

/** Validate a full employment sync before any mutation. */
export function validateEmploymentSync(contactId: string, employments: EmploymentInput[]): void {
  const active = employments.filter((employment) => isStorable(contactId, employment));
  const incomingIds = new Set(
    active.map((employment) => employment.id).filter((id): id is string => Boolean(id)),
  );

  for (const id of incomingIds) {
    const row = getContactEmploymentById(id);
    if (!row) {
      throw new EmploymentGoneError(`Employment not found: ${id}`);
    }
    if (row.contactId !== contactId) {
      throw new EmploymentGoneError(`Employment ${id} does not belong to contact ${contactId}`);
    }
  }

  for (const employment of active) {
    if (employment.id) continue;
    if (employment.orgId?.trim()) {
      if (!getOrgById(employment.orgId.trim())) {
        throw new EmploymentWriteError(`Organization not found: ${employment.orgId}`);
      }
      continue;
    }
    if (!employment.orgName?.trim()) {
      throw new EmploymentWriteError("orgId or orgName is required for an employment");
    }
  }
}

/** A person who names the company of a job that is stored already entered it, too. */
function markEntered(job: ContactEmployment, source: string): void {
  if (!source.startsWith("manual:") || job.source.startsWith("manual:")) return;
  db.update(contactEmployments).set({ source }).where(eq(contactEmployments.id, job.id)).run();
}

export function ensureContactEmployment(
  input: CreateContactEmploymentInput,
): ContactEmployment {
  const existing = findEmploymentByNaturalKey(
    input.contactId,
    input.orgId,
    input.title,
    input.startedAt,
  );

  if (!existing) {
    return createContactEmployment(input);
  }

  const updates: Parameters<typeof updateContactEmployment>[1] = {};
  if (input.endedAt !== undefined) updates.endedAt = input.endedAt;
  if (input.isCurrent !== undefined) updates.isCurrent = input.isCurrent;
  if (input.scope !== undefined) updates.scope = input.scope;

  if (Object.keys(updates).length === 0) {
    return existing;
  }

  return updateContactEmployment(existing.id, { ...updates, source: input.source }) ?? existing;
}

function updateEmploymentInPlace(
  contactId: string,
  employment: EmploymentInput,
  source: string,
  provenance?: CreationProvenance,
): void {
  if (!employment.id) {
    throw new EmploymentWriteError("Employment id is required for in-place update");
  }

  const existing = getContactEmploymentById(employment.id);
  if (!existing) {
    throw new EmploymentWriteError(`Employment not found: ${employment.id}`);
  }
  if (existing.contactId !== contactId) {
    throw new EmploymentWriteError(
      `Employment ${employment.id} does not belong to contact ${contactId}`,
    );
  }

  // Nothing but its ID: the job stays as it is, also the time of its last change.
  if (Object.entries(employment).every(([field, value]) => field === "id" || value === undefined)) return;

  const orgId =
    hasCompany(employment)
      ? resolveOrgId(employment, source, provenance)
      : existing.orgId;

  updateContactEmployment(employment.id, {
    orgId,
    title: employment.title,
    startedAt: employment.startedAt,
    endedAt: employment.endedAt,
    isCurrent: employment.isCurrent,
    scope: employment.scope,
  });
  // Whoever names another company entered the job there. A company that was merged into this one is no other.
  if (resolveSurvivingOrgId(existing.orgId) !== resolveSurvivingOrgId(orgId)) {
    db.update(contactEmployments).set({ source }).where(eq(contactEmployments.id, existing.id)).run();
  }
}

/** An empty title counts as none. */
const isSameJob = (job: EmploymentInput, { orgId, title, startedAt }: EmploymentInput) =>
  job.orgId === orgId && (job.title || null) === (title || null) && (job.startedAt ?? null) === (startedAt ?? null);

/** An entry that says whether it is private means only such a job. */
const isMeantBy = (row: ContactEmployment, entry: EmploymentInput) =>
  isSameJob(row, entry) && (entry.scope === undefined || entry.scope === row.scope);

const isAsExact = (row: ContactEmployment, { isExact, isCurrent, endedAt }: EmploymentInput) =>
  !isExact || (row.isCurrent === isCurrent && (endedAt === undefined || row.endedAt === endedAt));

/** Current entries first, then by the end that they send, those without one last. */
function compareEntries(a: EmploymentInput, b: EmploymentInput): number {
  const [endA, endB] = [a, b].map(({ endedAt }) => (endedAt === undefined ? Infinity : (endedAt ?? -Infinity)));
  return Number(b.isCurrent) - Number(a.isCurrent) || (endA === endB ? 0 : endA! < endB! ? -1 : 1);
}

/** The entries for one job, sorted. While there are more than `places`, one that says no more than one before it is left out. */
function leaveOutRepeated(entries: EmploymentInput[], places: number): EmploymentInput[] {
  const left = [...entries];
  while (left.length > Math.max(places, 1)) {
    const repeated = left.findLastIndex(({ isCurrent, endedAt }, at) =>
      left.slice(0, at).some((other) => other.isCurrent === isCurrent && (endedAt === undefined || other.endedAt === endedAt)),
    );
    if (repeated < 0) break;
    left.splice(repeated, 1);
  }
  return left;
}

const hasPage = (job: ContactEmployment) => Boolean(readJobValuePage(job, "company") ?? readJobValuePage(job, "title"));

/**
 * The entries in the order in which they are stored, with the id of the job that each means. Those that name a job come first.
 * An entry without an id means one with the same company, title and start that no other entry means: one that is current or
 * ended as it says, then, when it sends no end, one with its state, then any. Each step goes over all entries, in an order of
 * their own, so the order of the list makes no difference. When there are more entries than jobs, one that only repeats another
 * is left out first. A shared job comes before a private one, then one with evidence,
 * then the older one. With `keepPrivate` it is never a private one.
 */
function nameStoredJobs(entries: EmploymentInput[], existing: ContactEmployment[], keepPrivate: boolean): EmploymentInput[] {
  const named = new Set(entries.map(({ id }) => id));
  const free = existing
    .filter((row) => !named.has(row.id) && (!keepPrivate || isSharedEmployment(row)))
    .sort((a, b) => Number(b.scope === "shared") - Number(a.scope === "shared") || Number(hasPage(b)) - Number(hasPage(a)) || a.createdAt - b.createdAt);
  const sorted = entries
    .flatMap((entry) => {
      const { isCurrent = true, endedAt = isCurrent ? null : undefined } = entry;
      return entry.id ? [] : [{ ...entry, isCurrent, endedAt }];
    })
    .sort(compareEntries);
  const unnamed = sorted.flatMap((entry) => {
    const equal = sorted.filter((other) => isSameJob(other, entry) && other.scope === entry.scope);
    return equal[0] === entry ? leaveOutRepeated(equal, free.filter((row) => isMeantBy(row, entry)).length) : [];
  });
  const steps: ((row: ContactEmployment, entry: EmploymentInput) => boolean)[] = [
    (row, { isCurrent, endedAt }) => row.isCurrent === isCurrent && row.endedAt === endedAt,
    (row, { isCurrent, endedAt }) => row.isCurrent === isCurrent && endedAt === undefined,
    () => true,
  ];
  const ids = new Map<EmploymentInput, string>();
  for (const fits of steps) {
    for (const entry of unnamed) {
      if (ids.has(entry)) continue;
      const same = free.filter((row) => isMeantBy(row, entry));
      const job = same.find((row) => row.scope === same[0]!.scope && fits(row, entry));
      if (!job) continue;
      free.splice(free.indexOf(job), 1);
      ids.set(entry, job.id);
    }
  }
  return [...entries.filter(({ id }) => id), ...unnamed.map((entry) => ({ ...entry, id: ids.get(entry) }))];
}

/** Private rows, and jobs at a private company. */
function listPrivateJobIds(jobs: ContactEmployment[]): Set<string> {
  const privateOrgIds = listPrivateIds("org", jobs.map((row) => row.orgId));
  return new Set(jobs.flatMap((row) => (row.scope === "local_only" || privateOrgIds.has(row.orgId) ? [row.id] : [])));
}

/** A list fills an empty title or start of a private job. It leaves the company, the end and whether the job is current. */
function fillPrivateJob(row: ContactEmployment, { orgId, orgName, title, startedAt, endedAt, isCurrent }: EmploymentInput) {
  const { fields, kept } = fillPrivateEntry<ContactEmployment>(row, { startedAt });
  // Text, not a list: "[]" is a title, and only spaces are none.
  if (title !== undefined && row.title?.trim()) kept.unshift("title");
  else if (title?.trim()) fields.title = title;
  if (orgId?.trim() || orgName?.trim()) kept.unshift("company");
  if (endedAt !== undefined) kept.push("endedAt");
  if (isCurrent !== undefined) kept.push("isCurrent");
  return { fields, kept };
}

/** The entries that name a private job by id, each with what `syncEmploymentInputs` with `keepPrivate` leaves as it was. */
export function findKeptJobValues(contactId: string, employments: EmploymentInput[]): { entry: number; kept: string[] }[] {
  const jobs = listContactEmployments(contactId);
  const privateIds = listPrivateJobIds(jobs);
  return employments.flatMap((employment, entry) => {
    const row = jobs.find(({ id }) => id === employment.id && privateIds.has(id));
    if (!row || !hasCompany(employment)) return [];
    const { fields, kept } = fillPrivateJob(row, employment);
    Object.assign(row, fields);
    return [{ entry, kept }];
  });
}

function applyEmploymentInputs(
  contactId: string,
  employments: EmploymentInput[],
  source: string,
  provenance: CreationProvenance | undefined,
  keepPrivate: boolean,
): void {
  const privateIds = keepPrivate ? listPrivateJobIds(listContactEmployments(contactId)) : new Set<string>();
  for (const employment of employments) {
    if (employment.id) {
      const known = privateIds.has(employment.id) ? getContactEmploymentById(employment.id) : undefined;
      if (known) {
        const { fields } = fillPrivateJob(known, employment);
        if (Object.keys(fields).length > 0) updateContactEmployment(known.id, { title: fields.title, startedAt: fields.startedAt });
        continue;
      }
      updateEmploymentInPlace(contactId, employment, source, provenance);
      continue;
    }

    const orgId = resolveOrgId(employment, source, provenance);
    const { title, startedAt, endedAt, isCurrent, scope } = employment;
    const job = { contactId, orgId, title, startedAt, endedAt, isCurrent, scope, source };
    // An entry without an id is left here when no job is free for it. One that equals a job of the list changes nothing. With
    // `keepPrivate`, a private job counts only at a private company, where every job is private.
    const isAnyScope = !keepPrivate || listPrivateIds("org", [orgId]).size > 0;
    const stored = listContactEmployments(contactId).find((row) => isMeantBy(row, job) && isAsExact(row, employment) && (isAnyScope || row.scope === "shared"));
    if (stored) markEntered(stored, source);
    else createContactEmployment(job);
  }
}

/**
 * Replace the contact's employment set with the provided inputs (full sync). With `keepPrivate`, the
 * private jobs stay: private rows, and jobs at a private company. One that an input names by id, with a company, gets what
 * it lacks. An entry with the id of one, but without a company, is left out. A list with entries, none of which can be stored,
 * changes nothing. An entry without an id keeps the job that has the same company, title and start, with `keepPrivate` a shared
 * one.
 */
export function syncEmploymentInputs(
  contactId: string,
  employments: EmploymentInput[],
  source: string,
  provenance?: CreationProvenance,
  keepPrivate = false,
): void {
  validateEmploymentSync(contactId, employments);

  const active = employments.filter((employment) => isStorable(contactId, employment, keepPrivate));
  if (employments.length > 0 && active.length === 0) return;
  const existing = listContactEmployments(contactId);
  const keptIds = keepPrivate ? listPrivateJobIds(existing) : new Set<string>();

  db.transaction(() => {
    const entries = nameStoredJobs(
      active.map((entry) => (entry.id ? entry : { ...entry, orgId: resolveOrgId(entry, source, provenance) })),
      existing,
      keepPrivate,
    );
    const namedIds = new Set(entries.map(({ id }) => id));
    const sentIds = new Set(active.map(({ id }) => id));
    for (const row of existing) {
      if (!namedIds.has(row.id) && !keptIds.has(row.id)) deleteContactEmployment(row.id);
      // Named by an entry without an id, which enters the job once more.
      if (namedIds.has(row.id) && !sentIds.has(row.id)) markEntered(row, source);
    }

    applyEmploymentInputs(contactId, entries, source, provenance, keepPrivate);
  });
}

/**
 * Point the contact's current employment at `orgId` without destroying history: a legacy
 * `company` write ends every other current employment (`isCurrent: false`) and never deletes or
 * otherwise edits a past row. A current row at the same org is reused; otherwise a new current
 * row is created, even when a past stint at that org exists. With `keepPrivate`, private jobs stay as they are.
 */
function syncLegacySingleEmployment(
  contactId: string,
  orgId: string,
  title: string | null | undefined,
  source: string,
  keepPrivate: boolean,
): void {
  const stored = readEmploymentsAsStored([contactId]).filter((employment) => employment.isCurrent);
  const current = keepPrivate ? stored.filter(isSharedEmployment) : stored;
  // The others end below, so this is the job that `get_contact` shows afterwards.
  const currentAtOrg = pickCurrentEmployment(current.filter((employment) => employment.orgId === orgId));

  db.transaction(() => {
    const now = Math.floor(Date.now() / 1000);
    for (const employment of current) {
      if (employment.orgId !== orgId) {
        endLegacyEmployment(employment, now);
      }
    }
    // Every job at a private company is private: the current one there is meant, and stays as it is.
    if (keepPrivate && listPrivateIds("org", [orgId]).size > 0 && stored.some((employment) => employment.orgId === orgId)) return;

    if (currentAtOrg) {
      // The same employer again: a title that wasn't sent (or is whitespace) leaves the current
      // one as it is; an explicit null or "" still clears it.
      if (!isAbsentLegacyTitle(title)) {
        updateContactEmployment(currentAtOrg.id, { title: normalizeLegacyTitle(title) ?? null });
      }
      // The company was named here, also when it is the one an import brought.
      markEntered(currentAtOrg, source);
      const stored = getContactEmploymentById(currentAtOrg.id)!;
      setMetadata(stored, noteAfterWrite(stored.metadata, undefined, { isPicked: true }, source));
      return;
    }

    createContactEmployment({
      contactId,
      orgId,
      title: normalizeLegacyTitle(title) ?? null,
      isCurrent: true,
      source,
    });
  });
}

/** Only the note of an import: it isn't a change of the job, so the time of the last one stays (`canResume`). */
function setMetadata(job: ContactEmployment, metadata: string | null): void {
  if (metadata !== job.metadata) db.update(contactEmployments).set({ metadata }).where(eq(contactEmployments.id, job.id)).run();
}

/** Clearing a legacy `company` ends the current employments; past rows are kept as history. */
function endCurrentLegacyEmployments(contactId: string, keepPrivate: boolean): void {
  const current = listContactEmployments(contactId).filter((employment) => employment.isCurrent && (!keepPrivate || isSharedEmployment(employment)));
  if (current.length === 0) return;
  const now = Math.floor(Date.now() / 1000);
  db.transaction(() => {
    for (const employment of current) {
      endLegacyEmployment(employment, now);
    }
  });
}

/**
 * Ends a current employment: it becomes past, and gets `endedAt = now` unless it already has an
 * end date, so the stint's end is kept (the org timeline bounds a former member by it).
 */
function endLegacyEmployment(employment: ContactEmployment, now: number): void {
  updateContactEmployment(employment.id, {
    isCurrent: false,
    ...(employment.endedAt == null ? { endedAt: now } : {}),
  });
}

/**
 * A title that wasn't sent, or is whitespace only such as "   ", is absent input. An explicit null
 * or an exact "" clears ("" is the only way an agent can, since update_contact's title is a string).
 */
function isAbsentLegacyTitle(title: string | null | undefined): boolean {
  return title === undefined || (typeof title === "string" && title !== "" && !title.trim());
}

/** A whitespace-only title is absent input, not a value to store. */
function normalizeLegacyTitle(title: string | null | undefined): string | null | undefined {
  if (typeof title !== "string") return title;
  return title.trim() || null;
}

/** A job as a card of an address book writes it. */
export type CardJob = {
  company: string;
  title?: string | null;
  /** Only on a vCard: what an earlier version read from it, and stored. "" is nothing. */
  earlier?: { company: string; title: string };
};

/**
 * Whether an import can make this former job the current one again: not a private one, and not one whose end was recorded.
 * No end, or one within a minute before the row's last change, doesn't count as recorded: `endLegacyEmployment` ends a job
 * with the time of the write, and so does "mark as former" by an agent. After any later edit of the row, its end counts as
 * recorded.
 */
function canResume(job: ContactEmployment): boolean {
  if (!isSharedEmployment(job)) return false;
  return job.endedAt == null || (job.endedAt <= job.updatedAt && job.updatedAt - job.endedAt < 60);
}

/** Whether the end of these jobs was recorded. The shared one that was changed last says so; at equal times, a recorded end. */
function isClosed(jobs: ContactEmployment[]): boolean {
  const shared = jobs.filter(isSharedEmployment);
  const changedAt = Math.max(...shared.map((job) => job.updatedAt));
  return shared.some((job) => job.updatedAt === changedAt && !canResume(job));
}

/**
 * The company that a card means by the contact's own jobs, because it can be called something else now. A job stands for the name on
 * the card when a card had that name for it, unless it was corrected since then to the company that has the name now. So does one
 * at that company, unless a card brought it for the job under another name: two companies can have swapped theirs. Shared jobs come before private ones, the current one before
 * former ones, and of those the one stored last.
 */
export function findCompanyOfJobs(
  company: string,
  jobs: ContactEmployment[],
  findOrgId: (name: string) => string | undefined = (name) => findOrgByName(name)?.id,
): string | undefined {
  const key = orgDedupeKey(company);
  const named = findOrgId(company);
  const companyOf = (job: ContactEmployment) => {
    const noted = companyNamedOnCard(job.metadata, key);
    if (job.orgId !== named || (noted !== undefined && !wasAtCompany(job, noted))) return noted;
    return noted === undefined && hasCompanyByOtherName(job.metadata, key, named) ? undefined : named;
  };
  const meant = jobs.filter((job) => {
    const orgId = companyOf(job);
    return orgId !== undefined && getOrgById(orgId) !== undefined;
  });
  const known = meant.some(isSharedEmployment) ? meant.filter(isSharedEmployment) : meant;
  const job = pickCurrentEmployment(known) ?? known.at(-1);
  return job && companyOf(job);
}

/** The company that a card means by the contact's own jobs, also when an earlier version stored its name in another way. */
export function findCompanyOfCard(
  { company, earlier }: CardJob,
  jobs: ContactEmployment[],
  findOrgId?: (name: string) => string | undefined,
): string | undefined {
  return findCompanyOfJobs(company, jobs, findOrgId) ?? (earlier?.company && earlier.company !== company ? findCompanyOfJobs(earlier.company, jobs, findOrgId) : undefined);
}

const hasTitle = (job: ContactEmployment, title: string) => normalizeEmploymentTitle(job.title) === normalizeEmploymentTitle(title);

/** Whether a title that is the department of a card is corrected. One with a page stays. */
const canCorrectTitle = (job: ContactEmployment, source: string) => isTitleFromDepartment(job, importedFrom(source)) && !readJobValuePage(job, "title");

/** A card at a company as an earlier version read it: the department was the title there, and "" was none. */
type EarlierCard = { department: string; title?: string };

/**
 * Corrects what an earlier version stored for these cards, before they are compared with the jobs. A title that is the department of
 * a card (`isTitleFromDepartment`) becomes the one on that card. The only job of an import without a title gets the last one there when no
 * job there is current; `importTitle` is for that one. Only jobs of the same scope count, and nothing is changed beside one that has the right
 * title: there would be two equal jobs then. So the current job comes first. Returns the jobs as they are now.
 */
function correctTitles(stored: ContactEmployment[], titlesByOrg: Map<string, string[]>, earlierByOrg: Map<string, EarlierCard[]>, source: string): ContactEmployment[] {
  let jobs = stored;
  for (const [orgId, cards] of earlierByOrg) {
    const titles = titlesByOrg.get(orgId)!;
    const last = titles.at(-1);
    if (!last) continue;
    const atCompany = jobs.filter((job) => job.orgId === orgId);
    const here = atCompany.length > 0 ? atCompany : jobs.filter((job) => wasAtCompany(job, orgId));
    const ids = new Set(here.map(({ id }) => id));
    const write = (job: ContactEmployment, title: string) => {
      if (jobs.some((other) => ids.has(other.id) && other.scope === job.scope && hasTitle(other, title))) return;
      updateContactEmployment(job.id, { title, source });
      // The time of the last change says whether the end of a former job was recorded (`canResume`).
      if (!job.isCurrent) db.update(contactEmployments).set({ updatedAt: job.updatedAt }).where(eq(contactEmployments.id, job.id)).run();
      jobs = jobs.map((other) => (other.id === job.id ? { ...other, title } : other));
    };
    for (const job of here.toSorted((a, b) => Number(b.isCurrent) - Number(a.isCurrent))) {
      const title = cards.findLast((card) => card.title && card.department && hasTitle(job, card.department))?.title;
      // What is a title on another card there is one.
      if (title && !titles.some((one) => hasTitle(job, one)) && canCorrectTitle(job, source)) write(job, title);
    }
    if (atCompany.some((job) => job.isCurrent)) continue;
    const untitled = atCompany.filter((job) => !job.title && importedFrom(job.source));
    for (const job of untitled) {
      const isOnly = untitled.every((other) => other === job || other.scope !== job.scope);
      // A page that is stored for the job doesn't name a title that a card brings later.
      if (isOnly && canImportTitle(job, importedFrom(source)) && !readJobValuePage(job, "title")) write(job, last);
    }
  }
  return jobs === stored ? stored : readEmploymentsAsStored([stored[0]!.contactId]);
}

/**
 * Whether these cards meant a former job in an earlier version. Then they still do, and none is added beside it: one without a title, one with
 * the department of a card as its title, or, when no card had a department, any one without a note on its title.
 */
function wasMeantBefore(job: ContactEmployment, cards: EarlierCard[]): boolean {
  if (cards.length === 0) return false;
  if (!job.title || cards.some(({ department }) => department && hasTitle(job, department))) return true;
  return cards.every(({ department }) => !department) && hasUnknownTitle(job);
}

/**
 * Write the jobs on all cards of one contact, in the order of the cards. A job that the contact has, with the same company
 * and title, is used and not added again; a card without a title means any job at its company. Any card means the current jobs
 * there, or without one the former ones, whose title was decided here or came from the other source (`hasFixedTitle`, #561). When
 * a shared job there is current, the private ones say nothing.
 *
 * A card with the company that a job had before somebody corrected it here means that job, and changes nothing on it, unless a
 * job at the company of the card is current or has a title of the card. Beside a shared job there, a private one doesn't count.
 * A card can also mean a company by the name that it had when it came with a job (`findCompanyOfJobs`).
 *
 * First it is decided which company is the current one. A company where the contact has no job yet takes over, the last one
 * of several, unless a later card has the company of a current job. Without such a new company, the current jobs stay when
 * any card has the company of one, or a job whose end was recorded. They also stay when anybody but this source or a mail scan
 * made a shared one of them current, and when no shared one is current. Otherwise the job on the last card whose job isn't private becomes
 * current, also with a new title. Of equal former jobs, the one stored last is used.
 *
 * Then the other cards: when none of the titles on them is stored for their company, the last one replaces the title of a
 * current job there if this source brought that one, or is added as a former job. That one has no end, because no card says
 * when it was.
 *
 * With `isPartial`, a card can be missing here: then no former job becomes current again.
 *
 * Before all that, what an earlier version read wrongly from a vCard is corrected (`correctTitles`). A former job that the card meant
 * in that version is still the one it means (`wasMeantBefore`).
 */
export function applyCardJobs(
  contactId: string,
  cards: CardJob[],
  source: string,
  provenance?: CreationProvenance,
  isPartial = false,
): void {
  const from = importedFrom(source);
  db.transaction(() => {
    let stored = readEmploymentsAsStored([contactId]);
    const titlesByOrg = new Map<string, string[]>();
    const named: [name: string, orgId: string, namedNow: string | undefined][] = [];
    const earlierByOrg = new Map<string, EarlierCard[]>();
    for (const card of cards) {
      const { company, title, earlier } = card;
      const orgId = findCompanyOfCard(card, stored) ?? ensureOrgByName(company, source, provenance).id;
      named.push([orgDedupeKey(company), orgId, findOrgByName(company)?.id]);
      const titles = [...(titlesByOrg.get(orgId) ?? []), normalizeLegacyTitle(title) ?? ""].filter(Boolean);
      // Taken out first, so that the company of the last card is the last one.
      titlesByOrg.delete(orgId);
      titlesByOrg.set(orgId, titles);
      if (earlier) earlierByOrg.set(orgId, [...(earlierByOrg.get(orgId) ?? []), { department: earlier.title, title: title?.trim() || undefined }]);
    }
    stored = correctTitles(stored, titlesByOrg, earlierByOrg, source);

    const onCards = [...titlesByOrg].map(([orgId, titles]) => {
      const atCompany = stored.filter((job) => job.orgId === orgId);
      const names = new Set(titles.map(normalizeEmploymentTitle));
      const isOnCard = (job: ContactEmployment) => names.has(normalizeEmploymentTitle(job.title));
      const hasShared = atCompany.some(isSharedEmployment);
      const wasHere = (job: ContactEmployment) => wasAtCompany(job, orgId) && (!hasShared || isSharedEmployment(job));
      const corrected = atCompany.some((job) => job.isCurrent || isOnCard(job)) ? [] : stored.filter(wasHere);
      const isCorrected = corrected.length > 0;
      const here = isCorrected ? corrected : atCompany;
      const shared = here.filter(isSharedEmployment);
      const known = shared.some((job) => job.isCurrent) ? shared : here;
      const current = pickCurrentEmployment(known);
      const exact = names.size > 0 ? known.filter(isOnCard) : known;
      const earlier = earlierByOrg.get(orgId) ?? [];
      const fixed = known.filter((job) =>
        (!current && wasMeantBefore(job, earlier)) || (job.isCurrent === Boolean(current) && hasFixedTitle(job, from, Boolean(readJobValuePage(job, "title")))));
      const same = exact.length > 0 ? exact : isCorrected ? here : fixed;
      // Nothing is added beside a private job.
      const isMissing = same.length === 0 && here.every(isSharedEmployment);
      return { orgId, title: titles.at(-1) ?? null, here, known, isCorrected, exact, same, isMissing, current };
    });
    const lastCurrent = onCards.findLastIndex(({ current }) => current);
    const present = stored.filter((job) => job.isCurrent);
    const sharedPresent = present.filter(isSharedEmployment);
    const canEnd = (job: ContactEmployment) => canReplace(job, from) && !readJobValuePage(job, "company");
    const isFromHere = sharedPresent.length > 0 && sharedPresent.every(canEnd);
    const staysAsItIs = isPartial || lastCurrent >= 0 || !isFromHere || onCards.some(({ same }) => isClosed(same));
    const next =
      onCards.findLast(({ here }, at) => here.length === 0 && at > lastCurrent) ??
      (staysAsItIs ? undefined : onCards.findLast(({ same, isMissing, isCorrected }) => !isCorrected && (isMissing || same.some(canResume))));

    for (const card of onCards) {
      for (const job of card.isCorrected ? [] : card.known.filter((one) => one.isCurrent)) {
        const isSameTitle = card.exact.includes(job) && card.title !== null;
        setMetadata(job, noteOfSameValue(job, { title: isSameTitle ? job.title : null, isPicked: true }, source));
      }
      if (card === next || card.same.length > 0) continue;
      if (card.current) importTitle(card.current, card.known, card.title, source);
      else if (card.isMissing) createContactEmployment({ contactId, orgId: card.orgId, title: card.title, isCurrent: false, source });
    }
    if (next) {
      const now = Math.floor(Date.now() / 1000);
      // A former job that comes back ends no private job that was decided here; a new company ends every current job.
      const isNew = next.here.length === 0;
      for (const job of present) if (isNew || isSharedEmployment(job) || canEnd(job)) endLegacyEmployment(job, now);
      const resumed = next.same.findLast(canResume);
      // One without a title gets the one on the card with it, or the current job would show none. A stored page doesn't name that title.
      const isFilled = resumed && !resumed.title && next.title && canImportTitle(resumed, from) && !readJobValuePage(resumed, "title");
      if (resumed) updateContactEmployment(resumed.id, { isCurrent: true, endedAt: null, ...(isFilled ? { title: next.title } : {}), source });
      else createContactEmployment({ contactId, orgId: next.orgId, title: next.title, isCurrent: true, source });
    }

    for (const job of readEmploymentsAsStored([contactId])) {
      // A name means one company for all jobs of the contact: the one that a card named last. The job at the company that has the name now says so, too.
      const ofJob = named.filter(([key, orgId, namedNow]) => job.orgId === orgId || job.orgId === namedNow || wasAtCompany(job, orgId) || companyNamedOnCard(job.metadata, key) !== undefined);
      setMetadata(job, ofJob.reduce((metadata, [key, orgId]) => noteOfCompanyName(metadata, key, orgId), job.metadata));
    }
  });
}

/**
 * Writes the title of a card on the current job that it is for. `beside` are the contact's jobs at the company of that one. A mail
 * scan can have added a current job without a title there, so a job with a title is meant before one without.
 */
function importTitle(current: ContactEmployment, beside: ContactEmployment[], title: string | null, source: string): void {
  const titled = [current, ...beside].filter((job) => job.isCurrent && job.title);
  const job = (titled.length > 0 ? titled : [current]).find((one) => canImportTitle(one, importedFrom(source)) && !readJobValuePage(one, "title"));
  if (job) updateContactEmployment(job.id, { title, source });
}

/**
 * Titles on cards without a company are those of the current job, of a shared one before a private one. The last one is written
 * when none of them is there, unless a former job at the same company has it: there would be two equal jobs then. `departments` are those on
 * the same cards, which an earlier version took for the title.
 */
export function applyCardTitles(contactId: string, titles: string[], source: string, departments: string[] = []): void {
  const names = new Set(titles.map(normalizeEmploymentTitle));
  const stored = readEmploymentsAsStored([contactId]);
  const present = stored.filter((job) => job.isCurrent);
  const jobs = present.some(isSharedEmployment) ? present.filter(isSharedEmployment) : present;
  const same = jobs.filter((job) => names.has(normalizeEmploymentTitle(job.title)));
  for (const job of same) setMetadata(job, noteOfSameValue(job, { title: job.title }, source));
  const current = same.length > 0 ? undefined : pickCurrentEmployment(jobs);
  const title = normalizeLegacyTitle(titles.at(-1));
  if (!current || !title) return;
  if (stored.some((job) => job.orgId === current.orgId && isSharedEmployment(job) && hasTitle(job, title))) return;
  if (departments.some((department) => hasTitle(current, department)) && canCorrectTitle(current, source)) updateContactEmployment(current.id, { title, source });
  else importTitle(current, jobs.filter((job) => job.orgId === current.orgId), title, source);
}

export function applyLegacyCompanyTitle(
  contactId: string,
  fields: {
    company?: string | null;
    orgId?: string | null;
    title?: string | null;
  },
  source: string,
  provenance?: CreationProvenance,
  keepPrivate = false,
): void {
  if (fields.company !== undefined || fields.orgId !== undefined) {
    const companyEmpty = fields.company === null || fields.company === "";
    const orgEmpty =
      fields.orgId === undefined || fields.orgId === null || fields.orgId === "";

    if (companyEmpty && orgEmpty) {
      endCurrentLegacyEmployments(contactId, keepPrivate);
      return;
    }

    let orgId = fields.orgId?.trim() || undefined;
    if (!orgId) {
      const company = fields.company?.trim() ?? "";
      if (!company) return;
      orgId = ensureOrgByName(company, source, provenance).id;
    } else {
      const org = getOrgById(orgId);
      if (!org) {
        throw new EmploymentWriteError(`Organization not found: ${orgId}`);
      }
    }

    syncLegacySingleEmployment(contactId, orgId, fields.title, source, keepPrivate);
    return;
  }

  if (isAbsentLegacyTitle(fields.title)) return;
  const title = normalizeLegacyTitle(fields.title) ?? null;

  // A title alone only ever lands on the current employment. With none, there is nothing to
  // write it onto: a past row is history and is never edited by a legacy write.
  const current = resolveCurrentEmployment(contactId, keepPrivate ? { visibility: "shared" } : undefined);
  if (current) {
    updateContactEmployment(current.id, { title });
  }
}
