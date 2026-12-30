/**
 * The pages that show a contact's title, employer, headline or bio (#847). `enrich_contact` stores them
 * with the value, `get_contact` returns them. Evidence of a job is on the job's own row, so that of a
 * private job stays with it.
 */
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { isEvidenceAddress } from "@/lib/contacts/web-research-page-state";
import { db } from "@/lib/db/client";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";
import { getContactEmploymentById, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { parseContactMetadata } from "@/lib/db/queries/resolve-contact-profile";
import { contacts } from "@/lib/db/schema";

/** In the metadata of a contact or a job. Companies use the same key for their fields. */
export const FIELD_EVIDENCE_KEY = "fieldProvenance";

export type SourcedField = "company" | "title" | "headline" | "bio";
export type FieldSource = { evidenceUrl: string; observedAt?: number };
type StoredSource = Required<FieldSource> & {
  /** Of the exact text, to tell whether it is still the same. Not for `company`. */
  sha256?: string;
  /** The company of the job at that time. */
  orgId?: string;
};
type FieldEvidence = Required<FieldSource> & {
  field: SourcedField | "employmentObservations";
  orgId?: string;
  /** Only with the evidence of the title: another page may have shown another title. */
  title?: string | null;
  isCurrent?: boolean;
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function withSource(root: Record<string, unknown>, field: SourcedField, source: StoredSource): Record<string, unknown> {
  return { ...root, [FIELD_EVIDENCE_KEY]: { ...objectOf(root[FIELD_EVIDENCE_KEY]), [field]: source } };
}

/** Called after the write of the value. False when there is no place for the evidence. */
export function storeFieldEvidence(
  target: { contactId: string; jobId: string | undefined },
  field: SourcedField,
  value: string,
  { evidenceUrl, observedAt = Math.floor(Date.now() / 1000) }: FieldSource,
): boolean {
  const source = { evidenceUrl, observedAt };
  if (field === "company" || field === "title") {
    const job = target.jobId === undefined ? undefined : getContactEmploymentById(target.jobId);
    if (!job) return false;
    const forValue = { ...source, orgId: job.orgId, ...(field === "title" ? { sha256: sha256(value) } : {}) };
    updateContactEmployment(job.id, { metadata: withSource(parseContactMetadata(job.metadata) ?? {}, field, forValue) });
    return true;
  }
  const row = db.select({ metadata: contacts.metadata }).from(contacts).where(eq(contacts.id, target.contactId)).get();
  const root = row && parseContactMetadata(row.metadata);
  if (!root) return false;
  // Not through `updateContact`, which keeps the evidence as it is.
  db.update(contacts)
    .set({ metadata: JSON.stringify(withSource(root, field, { ...source, sha256: sha256(value) })) })
    .where(eq(contacts.id, target.contactId))
    .run();
  return true;
}

/** The metadata to store, with the evidence as it is stored now: only `storeFieldEvidence` changes it. */
export function keepFieldEvidence(stored: string | null, next: string | null): string | null {
  const after = parseContactMetadata(next);
  const evidence = parseContactMetadata(stored)?.[FIELD_EVIDENCE_KEY];
  if (!after || (evidence === undefined && !(FIELD_EVIDENCE_KEY in after))) return next;
  return JSON.stringify({ ...after, [FIELD_EVIDENCE_KEY]: evidence });
}

function storedSource(root: Record<string, unknown> | undefined, field: SourcedField): StoredSource | undefined {
  const source = objectOf(objectOf(root?.[FIELD_EVIDENCE_KEY])[field]) as Partial<StoredSource>;
  return isSource(source) ? source : undefined;
}

function isSource(value: Partial<StoredSource>): value is StoredSource {
  return typeof value.evidenceUrl === "string" && isEvidenceAddress(value.evidenceUrl.trim()) && typeof value.observedAt === "number";
}

/** In the metadata of a job: the pages of the jobs that became one with it. They stand for no value of it. */
const FOLDED_PAGES_KEY = "foldedJobPages";

function foldedPages(root: Record<string, unknown> | undefined): string[] {
  const pages = root?.[FOLDED_PAGES_KEY];
  return Array.isArray(pages) ? pages.filter((page) => typeof page === "string") : [];
}

/** The metadata of a job with the pages of another one that becomes one with it. */
export function withFoldedPages(metadata: string | null, pages: string[]): string | null {
  const root = parseContactMetadata(metadata);
  const known = new Set(listJobPages(metadata));
  const added = [...new Set(pages)].filter((page) => !known.has(page));
  if (!root || added.length === 0) return metadata;
  return JSON.stringify({ ...root, [FOLDED_PAGES_KEY]: [...foldedPages(root), ...added] });
}

/** Every page stored with a job, also for a company or title that it had before. */
export function listJobPages(metadata: string | null): string[] {
  const root = parseContactMetadata(metadata);
  const own = [storedSource(root, "company"), storedSource(root, "title")].filter((source) => source !== undefined);
  return [...[...own, ...observedSources(root)].map(({ evidenceUrl }) => evidenceUrl.trim()), ...foldedPages(root)];
}

type JobValues = { metadata: string | null; orgId: string; title: string | null };

/** The page stored with the job's company or title, if the job still has that value. */
function sourceOfJobValue(root: Record<string, unknown> | undefined, field: "company" | "title", { orgId, title }: JobValues) {
  const source = storedSource(root, field);
  const isSame = source?.orgId === orgId && (field === "company" || (title !== null && source.sha256 === sha256(title)));
  return isSame ? source : undefined;
}

function observedSources(root: Record<string, unknown> | undefined): StoredSource[] {
  const { observations } = objectOf(root?.contactWebResearch);
  return (Array.isArray(observations) ? observations : []).map(objectOf).filter((source): source is StoredSource => isSource(source));
}

/**
 * The page for the company or title that a job has now: the one stored with the value, otherwise that
 * of an observed job (#746). An observation keeps neither the company nor the title, so it doesn't
 * count when the value stored with an own page at that time or later has changed since.
 */
export function readJobValuePage(job: JobValues, field: "company" | "title"): { evidenceUrl: string; basis?: "observed_job" } | undefined {
  const root = parseContactMetadata(job.metadata);
  const own = sourceOfJobValue(root, field, job);
  if (own) return { evidenceUrl: own.evidenceUrl };
  const changed = storedSource(root, field);
  const observed = observedSources(root).findLast(({ observedAt }) => !changed || observedAt > changed.observedAt);
  return observed && { evidenceUrl: observed.evidenceUrl.trim(), basis: "observed_job" };
}

/**
 * The evidence of the headline and bio this contact shows now, and of its jobs, past ones too. Of a
 * job only when the job is among those given.
 */
export function listFieldEvidence(contact: ContactDTO): FieldEvidence[] {
  const ofContact = parseContactMetadata(contact.metadata);
  const profile = (["headline", "bio"] as const).flatMap((field) => {
    const source = storedSource(ofContact, field);
    const value = contact[field];
    if (!source || value === null || source.sha256 !== sha256(value)) return [];
    return [{ field, evidenceUrl: source.evidenceUrl, observedAt: source.observedAt }];
  });
  const jobs = contact.employments.flatMap((job) => {
    const { orgId, title, isCurrent } = job;
    const root = parseContactMetadata(job.metadata);
    const own = (["company", "title"] as const).flatMap((field) => {
      const source = sourceOfJobValue(root, field, job);
      if (!source) return [];
      return [{ field, evidenceUrl: source.evidenceUrl, observedAt: source.observedAt, orgId, ...(field === "title" ? { title } : {}), isCurrent }];
    });
    const observed = observedSources(root).map(({ evidenceUrl, observedAt }) =>
      ({ field: "employmentObservations" as const, evidenceUrl: evidenceUrl.trim(), observedAt, orgId, isCurrent }));
    return [...own, ...observed];
  });
  return [...profile, ...jobs];
}
