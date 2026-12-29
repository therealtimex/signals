/**
 * Which statements about contacts have a web page as evidence (#746). Reads only. The contacts are read
 * in the order of their IDs, a group at a time, and other requests get their turn between two groups.
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { EVIDENCE_KINDS, type EvidenceKind, type EvidenceState } from "@/lib/contacts/evidence-states";
import { readJobValuePage } from "@/lib/contacts/field-evidence";
import { isEvidenceAddress } from "@/lib/contacts/web-research-page-state";
import { db } from "@/lib/db/client";
import { defaultContactListVisibilityConditions } from "@/lib/db/contact-list-visibility";
import { pickCurrentEmployment, readEmploymentsAsStored } from "@/lib/db/queries/current-employment";
import { isPersonaProjectionSource } from "@/lib/db/queries/persona-niches";
import { parseContactMetadata } from "@/lib/db/queries/resolve-contact-profile";
import { contactEmployments, contactIdentities, contacts, graphEdges, niches, orgs } from "@/lib/db/schema";

const GROUP = 200;
/** A page without counts ends here, however few statements it has. */
const CONTACTS_PER_PAGE = 2_000;
const DEFAULT_LIMIT = 100;

const STATES_OF: Record<EvidenceKind, EvidenceState[]> = {
  identity: ["self_declared", "agent_verified", "inferred", "not_recorded"],
  company: ["page", "not_recorded"],
  title: ["page", "not_recorded"],
  niche: ["page", "inferred", "not_recorded"],
  org_profile: ["page", "not_recorded"],
};
const ORG_FIELDS = ["domain", "website", "description", "location", "industry", "companySize"] as const;

export type EvidenceAuditInput = {
  nicheId?: string;
  contactIds?: string[];
  kinds?: EvidenceKind[];
  states?: EvidenceState[];
  limit?: number;
  cursor?: string;
  includeLocalOnly?: boolean;
};

type EvidenceStatement = {
  kind: EvidenceKind;
  state: EvidenceState;
  contactId: string;
  evidenceUrl?: string;
  basis?: "observed_job";
  createdAt: number;
} & Record<string, unknown>;
type EvidenceCounts = Partial<Record<EvidenceKind, Partial<Record<EvidenceState, { total: number; withPage: number }>>>>;

export type EvidenceAudit = {
  /** These three only in the answer to a call without a cursor. */
  contacts?: number;
  counts?: EvidenceCounts;
  notFound?: string[];
  statements: EvidenceStatement[];
  nextCursor?: string;
};

function pageIn(value: unknown): string | undefined {
  return typeof value === "string" && isEvidenceAddress(value.trim()) ? value.trim() : undefined;
}

const hasPage = ({ state, evidenceUrl }: EvidenceStatement) => state === "page" || evidenceUrl !== undefined;

/** The people of the set: those named, as `get_contact` finds them, otherwise as `query_contacts` does. */
function inSet({ nicheId, contactIds, includeLocalOnly }: EvidenceAuditInput): SQL {
  if (contactIds) return sql`${contacts.id} IN (SELECT value FROM json_each(${JSON.stringify(contactIds)}))`;
  const conditions = defaultContactListVisibilityConditions();
  if (nicheId) {
    conditions.push(sql`EXISTS (SELECT 1 FROM ${graphEdges} CROSS JOIN ${niches} ON ${niches.id} = ${graphEdges.dstId}
      WHERE ${membershipsOf("contact", includeLocalOnly)} AND ${graphEdges.srcId} = ${contacts.id} AND ${graphEdges.dstId} = ${nicheId})`);
  }
  return and(...conditions)!;
}

/** The memberships of people or of companies in any niche that the caller may see. */
export function membershipsOf(srcType: "contact" | "org", includeLocalOnly: boolean | undefined): SQL {
  return and(
    eq(graphEdges.edgeType, "belongs_to_niche"), eq(graphEdges.srcType, srcType), eq(graphEdges.dstType, "niche"),
    includeLocalOnly ? undefined : eq(graphEdges.scope, "shared"),
    includeLocalOnly ? undefined : eq(niches.scope, "shared"),
  )!;
}

/** The IDs after the cursor, in groups. All contacts: a group at a time. A niche or a list: read once. */
export function* contactGroupsOf(input: EvidenceAuditInput): Generator<string[]> {
  const after = input.cursor ?? "";
  if (!input.nicheId && !input.contactIds) {
    for (let last = after; ;) {
      const ids = db.all<{ id: string }>(sql`SELECT ${contacts.id} AS id FROM ${contacts}
        WHERE ${inSet(input)} AND ${contacts.id} > ${last} ORDER BY ${contacts.id} LIMIT ${GROUP}`).map(({ id }) => id);
      if (ids.length === 0) return;
      yield ids;
      last = ids.at(-1)!;
    }
  }
  // From the memberships of this one niche. With "+" SQLite doesn't take the index that would go through those of all niches.
  const from = input.nicheId
    ? sql`${graphEdges} CROSS JOIN ${contacts} ON ${contacts.id} = ${graphEdges.srcId} AND ${graphEdges.srcType} = 'contact'
        AND ${graphEdges.dstType} = 'niche' AND ${graphEdges.dstId} = ${input.nicheId} AND +${graphEdges.edgeType} = 'belongs_to_niche'`
    : sql`${contacts}`;
  const ids = db.all<{ id: string }>(sql`SELECT ${contacts.id} AS id FROM ${from}
    WHERE ${inSet(input)} AND +${contacts.id} > ${after} ORDER BY +${contacts.id}`).map(({ id }) => id);
  for (let start = 0; start < ids.length; start += GROUP) yield ids.slice(start, start + GROUP);
}

export function byContact<T extends { contactId: string }>(rows: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const list = map.get(row.contactId);
    if (list) list.push(row);
    else map.set(row.contactId, [row]);
  }
  return map;
}

/** Reads the statements of a group of contacts, in the order of the IDs given. */
function createReader(input: EvidenceAuditInput) {
  const kinds = new Set<EvidenceKind>(input.kinds ?? EVIDENCE_KINDS);
  const { includeLocalOnly } = input;
  /** The first contact of the set at each company: only there the company is listed, so on one page and once. */
  const firstContact = new Map<string, string>();

  const readIdentities = (ids: string[]) => byContact(db.select({
    contactId: contactIdentities.contactId, id: contactIdentities.id, platform: contactIdentities.platform,
    handle: contactIdentities.platformHandle, kind: contactIdentities.provenanceKind,
    sourceUrl: contactIdentities.provenanceSourceUrl, createdAt: contactIdentities.createdAt,
  }).from(contactIdentities).where(inArray(contactIdentities.contactId, ids)).orderBy(contactIdentities.id).all());

  const readMemberships = (ids: string[]) => byContact(db.select({
    contactId: graphEdges.srcId, id: graphEdges.id, nicheId: graphEdges.dstId, properties: graphEdges.properties,
    propertiesPrivate: graphEdges.propertiesPrivate, source: graphEdges.source, createdAt: graphEdges.createdAt,
  }).from(graphEdges).innerJoin(niches, eq(niches.id, graphEdges.dstId)).where(and(
    membershipsOf("contact", includeLocalOnly), inArray(graphEdges.srcId, ids),
    input.nicheId ? eq(graphEdges.dstId, input.nicheId) : undefined,
  )).orderBy(graphEdges.id).all());

  /** The current jobs that the caller may see, as `get_contact` shows them, and their companies. */
  const readJobs = (ids: string[]) => {
    const current = readEmploymentsAsStored(ids).filter((job) => job.isCurrent && (includeLocalOnly || job.scope === "shared"));
    const orgIds = [...new Set(current.map(({ orgId }) => orgId))];
    const companies = new Map<string, typeof orgs.$inferSelect>();
    for (const org of db.select().from(orgs).where(inArray(orgs.id, orgIds)).all()) {
      if (includeLocalOnly || org.scope === "shared") companies.set(org.id, org);
    }
    const unknown = kinds.has("org_profile") ? [...companies.keys()].filter((id) => !firstContact.has(id)) : [];
    if (unknown.length > 0) {
      const rows = db.all<{ orgId: string; first: string }>(sql`
        SELECT ${contactEmployments.orgId} AS orgId, min(${contactEmployments.contactId}) AS first
        FROM ${contactEmployments} CROSS JOIN ${contacts} ON ${contacts.id} = ${contactEmployments.contactId}
        WHERE ${inArray(contactEmployments.orgId, unknown)} AND ${contactEmployments.isCurrent} = 1
          AND ${includeLocalOnly ? sql`1` : eq(contactEmployments.scope, "shared")} AND ${inSet(input)}
        GROUP BY ${contactEmployments.orgId}`);
      for (const { orgId, first } of rows) firstContact.set(orgId, first);
    }
    return { jobs: byContact(current.filter(({ orgId }) => companies.has(orgId))), companies };
  };

  return (ids: string[]): EvidenceStatement[][] => {
    const identities = kinds.has("identity") ? readIdentities(ids) : undefined;
    const memberships = kinds.has("niche") ? readMemberships(ids) : undefined;
    const work = kinds.has("company") || kinds.has("title") || kinds.has("org_profile") ? readJobs(ids) : undefined;

    return ids.map((contactId) => {
      const jobs = work?.jobs.get(contactId) ?? [];
      const shown = pickCurrentEmployment(jobs);
      const ofIdentities = (identities?.get(contactId) ?? []).map((row): EvidenceStatement => {
        const evidenceUrl = row.kind ? pageIn(row.sourceUrl) : undefined;
        return {
          kind: "identity", state: row.kind ?? "not_recorded", contactId, identityId: row.id, platform: row.platform,
          handle: row.handle, ...(evidenceUrl ? { evidenceUrl } : {}), createdAt: row.createdAt,
        };
      });
      const ofJob = (["company", "title"] as const).flatMap((kind): EvidenceStatement[] => {
        if (!shown || !kinds.has(kind) || (kind === "title" && !shown.title?.trim())) return [];
        const page = readJobValuePage(shown, kind);
        return [{
          kind, state: page ? "page" : "not_recorded", contactId, employmentId: shown.id, orgId: shown.orgId,
          ...(kind === "title" ? { title: shown.title } : {}), ...page, source: shown.source, createdAt: shown.createdAt,
        }];
      });
      const ofNiches = (memberships?.get(contactId) ?? []).map((edge): EvidenceStatement => {
        const evidenceUrl = pageIn(parseContactMetadata(edge.properties)?.evidenceUrl) ??
          (includeLocalOnly ? pageIn(parseContactMetadata(edge.propertiesPrivate)?.evidenceUrl) : undefined);
        const state = evidenceUrl ? "page" : isPersonaProjectionSource(edge.source) ? "inferred" : "not_recorded";
        return {
          kind: "niche", state, contactId, nicheId: edge.nicheId, edgeId: edge.id, ...(evidenceUrl ? { evidenceUrl } : {}),
          source: edge.source, createdAt: edge.createdAt,
        };
      });
      const ofCompanies = [...new Set(jobs.map(({ orgId }) => orgId))].flatMap((orgId): EvidenceStatement[] => {
        const org = work!.companies.get(orgId)!;
        const filled = ORG_FIELDS.filter((field) => org[field]?.trim());
        if (firstContact.get(orgId) !== contactId || filled.length === 0) return [];
        const pages = parseContactMetadata(org.metadata)?.fieldProvenance as Record<string, { evidenceUrl?: unknown } | null> | null | undefined;
        const fields = filled.filter((field) => !pageIn(pages?.[field]?.evidenceUrl));
        return [{
          kind: "org_profile", state: fields.length === 0 ? "page" : "not_recorded", contactId, orgId,
          ...(fields.length > 0 ? { fields } : {}), source: org.createdSourceDetail ?? org.source, createdAt: org.createdAt,
        }];
      });
      return [...ofIdentities, ...ofJob, ...ofNiches, ...ofCompanies];
    });
  };
}

export async function auditContactEvidence(input: EvidenceAuditInput): Promise<EvidenceAudit> {
  const { cursor, limit = DEFAULT_LIMIT, states } = input;
  const isListed = (statement: EvidenceStatement) => states ? states.includes(statement.state) : !hasPage(statement);
  const kinds = input.kinds ?? EVIDENCE_KINDS;
  const counts: EvidenceCounts | undefined = cursor === undefined
    ? Object.fromEntries(kinds.map((kind) => [kind, Object.fromEntries(STATES_OF[kind].map((state) => [state, { total: 0, withPage: 0 }]))]))
    : undefined;
  const read = createReader(input);
  const missing = new Set(input.contactIds);
  const statements: EvidenceStatement[] = [];
  let contactCount = 0;
  let endOfPage: string | undefined;
  let nextCursor: string | undefined;

  for (const ids of contactGroupsOf(input)) {
    if (endOfPage !== undefined) nextCursor = endOfPage;
    if (nextCursor !== undefined && !counts) break;
    for (const [index, ofContact] of read(ids).entries()) {
      const contactId = ids[index]!;
      contactCount += 1;
      missing.delete(contactId);
      for (const statement of counts ? ofContact : []) {
        const count = counts![statement.kind]![statement.state]!;
        count.total += 1;
        if (hasPage(statement)) count.withPage += 1;
      }
      if (endOfPage !== undefined) {
        nextCursor = endOfPage;
        if (!counts) break;
        continue;
      }
      statements.push(...ofContact.filter(isListed));
      if (statements.length >= limit || (!counts && contactCount >= CONTACTS_PER_PAGE)) endOfPage = contactId;
    }
    if (nextCursor !== undefined && !counts) break;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  return {
    ...(counts ? { contacts: contactCount, counts } : {}),
    ...(counts && missing.size > 0 ? { notFound: [...missing] } : {}),
    statements,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  };
}
