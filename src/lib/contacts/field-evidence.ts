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
  const jobs = contact.employments.flatMap(({ metadata, orgId, title, isCurrent }) => {
    const root = parseContactMetadata(metadata);
    const own = (["company", "title"] as const).flatMap((field) => {
      const source = storedSource(root, field);
      const isSame = source?.orgId === orgId && (field === "company" || (title !== null && source.sha256 === sha256(title)));
      if (!source || !isSame) return [];
      return [{ field, evidenceUrl: source.evidenceUrl, observedAt: source.observedAt, orgId, ...(field === "title" ? { title } : {}), isCurrent }];
    });
    const { observations } = objectOf(root?.contactWebResearch);
    const observed = (Array.isArray(observations) ? observations : []).flatMap((observation) => {
      const source: Partial<StoredSource> = objectOf(observation);
      if (!isSource(source)) return [];
      return [{ field: "employmentObservations" as const, evidenceUrl: source.evidenceUrl.trim(), observedAt: source.observedAt, orgId, isCurrent }];
    });
    return [...own, ...observed];
  });
  return [...profile, ...jobs];
}
