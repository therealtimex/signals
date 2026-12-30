/**
 * Companies that were rejected for a person, with the reason (#747). A rejection is the
 * `contact_unlinked` entry that a removal writes in the company's activities: both merges move it, and
 * it stays when the job goes. It holds until a page that it doesn't name or a person's hand brings the
 * company back, and as long as the contact has no job there.
 */
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { listJobPages } from "@/lib/contacts/field-evidence";
import { isEvidenceAddress, samePageKey } from "@/lib/contacts/web-research-page-state";
import { db } from "@/lib/db/client";
import { findUnstorableEmployments, type EmploymentInput } from "@/lib/db/queries/contact-employment-writes";
import { getContactEmploymentById } from "@/lib/db/queries/contact-employments";
import { logOrgActivity } from "@/lib/db/queries/org-activities";
import { findOrgByName, getOrgById } from "@/lib/db/queries/orgs";
import { parseContactMetadata } from "@/lib/db/queries/resolve-contact-profile";
import { contactEmployments, graphEdges, orgActivities, orgs } from "@/lib/db/schema";
import type { ContactEmployment, OrgActivity } from "@/lib/db/types";
import { resolveSurvivingOrgId } from "@/lib/orgs/tombstone";

const UNLINKED = "contact_unlinked";
/** Begins the `dedupe_key` of every rejection. That column has an index, and `contact_id` has none. */
const REJECTED_KEY = "contact_rejected:";
/** `log_org_activity` can write the type and any metadata, but not these sources. */
const UNLINK_SOURCES = { agent: "agent:unlink_contact_from_org", person: "manual:unlink_contact_from_org" };

type Pair = { contactId: string; orgId: string };
type RemovedJob = Pick<ContactEmployment, "title" | "startedAt" | "endedAt" | "isCurrent" | "scope" | "source">;
type StoredRejection = {
  /** Those sent with the reason, and those of the shared jobs that were removed. */
  pages: string[];
  /** Those of the private jobs that were removed. */
  privatePages: string[];
  jobs: RemovedJob[];
  ended?: { at: number; by: "page" | "person" | "removal"; pages?: string[] };
};
type Entry = Pair & { row: OrgActivity; orgName: string; isOrgPrivate: boolean; rejection: StoredRejection };

/** As answers show it. Of a private rejection only that there is one, unless the caller is shown private entries. */
export type RejectedCompany = { orgId: string; orgName: string } & (
  | { redacted: true; redactionReason: "local_only"; message: string }
  | {
      reason: string;
      evidenceUrls: string[];
      rejectedAt: number;
      rejectedBy: OrgActivity["actor"];
      jobs: Omit<RemovedJob, "scope" | "source">[];
      scope: OrgActivity["scope"];
    }
);

function readRejection(metadata: string | null): StoredRejection | undefined {
  const value = parseContactMetadata(metadata)?.rejection;
  return value && typeof value === "object" ? (value as StoredRejection) : undefined;
}

/** The newest first. */
function listEntries({ contactId, orgId }: { contactId: string; orgId?: string }): Entry[] {
  const rows = db
    .select({ row: orgActivities, orgName: orgs.name, orgScope: orgs.scope })
    .from(orgActivities)
    .innerJoin(orgs, eq(orgs.id, orgActivities.orgId))
    .where(and(
      orgId === undefined ? undefined : eq(orgActivities.orgId, orgId),
      eq(orgActivities.contactId, contactId),
      gte(orgActivities.dedupeKey, REJECTED_KEY),
      lt(orgActivities.dedupeKey, REJECTED_KEY.replace(":", ";")),
      inArray(orgActivities.source, Object.values(UNLINK_SOURCES)),
    ))
    .orderBy(desc(orgActivities.occurredAt), desc(sql`${orgActivities}.rowid`))
    .all();
  return rows.flatMap(({ row, orgName, orgScope }) => {
    const rejection = readRejection(row.metadata);
    return rejection ? [{ contactId, orgId: row.orgId, row, orgName, isOrgPrivate: orgScope === "local_only", rejection }] : [];
  });
}

/** One that the caller may know of. */
function hasJob({ contactId, orgId }: Pair, showPrivate: boolean): boolean {
  return db.select({ id: contactEmployments.id }).from(contactEmployments).where(and(
    eq(contactEmployments.contactId, contactId), eq(contactEmployments.orgId, orgId),
    showPrivate ? undefined : eq(contactEmployments.scope, "shared"),
  )).get() !== undefined;
}

/** Of a private company, only who is shown private entries may notice something. */
const noticeable = (entries: Entry[], showPrivate: boolean) =>
  showPrivate ? entries : entries.filter(({ isOrgPrivate }) => !isOrgPrivate);

/** The rejection that holds, from the noticeable entries of one pair. */
function pickHolding([newest]: Entry[], showPrivate: boolean): Entry | undefined {
  return newest && !newest.rejection.ended && !hasJob(newest, showPrivate) ? newest : undefined;
}

const listPages = (entries: Entry[], showPrivate: boolean) =>
  entries.flatMap(({ row, rejection: { pages, privatePages, ended } }) => (showPrivate || row.scope === "shared"
    ? [...pages, ...(showPrivate ? privatePages : []), ...(ended?.pages ?? [])]
    : []));

function describe(holding: Entry, entries: Entry[], showPrivate: boolean): RejectedCompany {
  const { orgId, orgName, row } = holding;
  if (row.scope === "local_only" && !showPrivate) {
    return {
      orgId, orgName, redacted: true, redactionReason: "local_only",
      message: "The reason and the pages are private. get_contact returns them with includeLocalOnly: true.",
    };
  }
  return {
    orgId,
    orgName,
    reason: row.summary ?? "",
    evidenceUrls: [...new Set(listPages(entries, showPrivate))],
    rejectedAt: row.occurredAt,
    rejectedBy: row.actor,
    jobs: holding.rejection.jobs.flatMap(({ title, startedAt, endedAt, isCurrent, scope }) =>
      (showPrivate || scope === "shared" ? [{ title, startedAt, endedAt, isCurrent }] : [])),
    scope: row.scope,
  };
}

/** The newest one of a pair, which alone decides. */
function end({ row, rejection }: Entry, by: Omit<NonNullable<StoredRejection["ended"]>, "at">): void {
  const ended = { at: Math.floor(Date.now() / 1000), ...by };
  const metadata = JSON.stringify({ ...parseContactMetadata(row.metadata), rejection: { ...rejection, ended } });
  db.update(orgActivities).set({ metadata }).where(eq(orgActivities.id, row.id)).run();
}

/** Parameters that tell where a visitor came from. The page is the same without them. */
const TRACKING = /^(utm_.+|trk|trkInfo|lipi|originalSubdomain|fbclid|gclid|msclkid|mc_cid|mc_eid|igshid)$/i;

function pageKey(page: string): string | undefined {
  if (!isEvidenceAddress(page.trim())) return undefined;
  const url = new URL(page.trim());
  for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
  // Also writes the rest of the query in one way.
  url.searchParams.sort();
  return samePageKey(url.href);
}

/**
 * Asked before a job at this company is written. Returns the rejection that keeps it away; without one,
 * write the job. A page that no rejection of the pair names, or a person's hand, ends the rejection here.
 * The id of a merged company stands for the one that was kept.
 *
 * With `showPrivate`, the rejection of a private company holds, too, and private pages count as named.
 */
export function checkRejection(
  { contactId, orgId }: Pair,
  { showPrivate, pages = [], isByHand = false }: { showPrivate: boolean; pages?: string[]; isByHand?: boolean },
): RejectedCompany | undefined {
  const entries = noticeable(listEntries({ contactId, orgId: resolveSurvivingOrgId(orgId) }), showPrivate);
  // Also while there is a job: the decision holds when that job goes.
  if (isByHand) {
    if (entries[0] && !entries[0].rejection.ended) end(entries[0], { by: "person" });
    return undefined;
  }
  const holding = pickHolding(entries, showPrivate);
  if (!holding) return undefined;
  const known = new Set(listPages(entries, showPrivate || holding.row.scope === "local_only").map(pageKey));
  const added = pages.flatMap((page) => (pageKey(page) !== undefined && !known.has(pageKey(page)) ? [page.trim()] : []));
  if (added.length > 0) {
    end(holding, { by: "page", pages: added });
    return undefined;
  }
  return describe(holding, entries, showPrivate);
}

/** The companies that are rejected for this contact now, the newest rejection first. */
export function listRejectedCompanies(contactId: string, { showPrivate }: { showPrivate: boolean }): RejectedCompany[] {
  const byOrg = Map.groupBy(listEntries({ contactId }), ({ orgId }) => orgId);
  return [...byOrg.values()].flatMap((all) => {
    const entries = noticeable(all, showPrivate);
    const holding = pickHolding(entries, showPrivate);
    return holding ? [describe(holding, entries, showPrivate)] : [];
  });
}

/**
 * Writes the entry of a link that was removed or marked as former. `jobs` are the pair's jobs before
 * that. A removal with a reason is a rejection; one without a reason ends the rejection from before,
 * because the company had come back since.
 */
export function logUnlinked({ orgId, contactId, mode, by, jobs, reason, evidenceUrls = [], scope }: Pair & {
  mode: "remove" | "mark_former";
  by: keyof typeof UNLINK_SOURCES;
  jobs: ContactEmployment[];
  reason?: string;
  evidenceUrls?: string[];
  scope?: "shared" | "local_only";
}): void {
  const isRejection = mode === "remove" && reason !== undefined;
  const pagesOf = (jobScope: ContactEmployment["scope"]) =>
    jobs.flatMap((job) => (job.scope === jobScope ? listJobPages(job.metadata) : []));
  const sent = evidenceUrls.flatMap((page) => (isEvidenceAddress(page.trim()) ? [page.trim()] : []));
  const pages = [...new Set([...sent, ...pagesOf("shared")])];
  const newest = listEntries({ orgId, contactId })[0];
  if (mode === "remove" && !isRejection && newest && !newest.rejection.ended) end(newest, { by: "removal" });
  const rejection: StoredRejection = {
    pages,
    privatePages: [...new Set(pagesOf("local_only"))],
    jobs: jobs.map(({ title, startedAt, endedAt, isCurrent, scope: jobScope, source }) => ({ title, startedAt, endedAt, isCurrent, scope: jobScope, source })),
  };
  const isPrivate = scope === "local_only" || getOrgById(orgId)?.scope === "local_only";
  logOrgActivity({
    orgId,
    contactId,
    activityType: UNLINKED,
    title: mode === "mark_former" ? "Person marked as former" : "Person unlinked from company",
    source: UNLINK_SOURCES[by],
    dedupeKey: `${isRejection ? REJECTED_KEY : `${UNLINKED}:`}${orgId}:${contactId}:${nanoid()}`,
    ...(reason === undefined ? {} : { summary: reason, url: pages[0], scope: isPrivate ? "local_only" : "shared" }),
    ...(isRejection ? { metadata: { rejection } } : {}),
  });
}

/** Also a link without a job, which `upsert_edge` can write. A private link stays. */
export function removeWorksAtEdges({ contactId, orgId }: Pair): void {
  db.delete(graphEdges).where(and(
    eq(graphEdges.srcType, "contact"), eq(graphEdges.srcId, contactId),
    eq(graphEdges.dstType, "org"), eq(graphEdges.dstId, orgId), eq(graphEdges.edgeType, "works_at"),
    eq(graphEdges.scope, "shared"),
  )).run();
}

type Company = { orgId?: string | null; orgName?: string | null };
type JobFields = {
  employments?: EmploymentInput[];
  company?: string | null;
  orgId?: string | null;
  title?: string | null;
  /** The id of a private job then counts as an unknown one. */
  keepPrivateRows?: boolean;
};
export type RejectedField = { reason: "rejected_company"; companies: RejectedCompany[] } & (
  | { field: "company" | "title" }
  | { field: "employments"; entries: number[] }
);

/**
 * An edit of a contact without the companies that are rejected for it, and what was left out. An entry
 * of the list becomes one without a company, which isn't stored; one with the id of a job leaves that
 * job as it is. A title goes with its company, which is the one in the list when no other entry can be the
 * current job.
 */
export function leaveOutRejected<T extends JobFields>(
  contactId: string,
  data: T,
  options: { showPrivate: boolean; isByHand?: boolean },
): { data: T; left: RejectedField[] } {
  const find = ({ id, orgId, orgName }: Company & { id?: string }) => {
    const company = orgId?.trim() || (orgName?.trim() ? findOrgByName(orgName)?.id : undefined);
    if (!company) return undefined;
    // The form sends every job: one that was there already is no decision about its company, and stays.
    const job = options.isByHand && id ? getContactEmploymentById(id) : undefined;
    if (job && resolveSurvivingOrgId(job.orgId) === resolveSurvivingOrgId(company)) return undefined;
    return checkRejection({ contactId, orgId: company }, options);
  };
  const kept = { ...data };
  const left: RejectedField[] = [];
  const found = (data.employments ?? []).map(find);
  const entries = found.flatMap((company, index) => (company ? [index] : []));
  if (entries.length > 0) {
    kept.employments = data.employments!.map((entry, index) => (!found[index] ? entry : entry.id ? { id: entry.id } : {}));
    left.push({ field: "employments", reason: "rejected_company", entries, companies: found.filter((company) => company !== undefined) });
  }
  const company = find({ orgId: data.orgId, orgName: data.company });
  if (company) {
    if (data.company !== undefined) left.push({ field: "company", reason: "rejected_company", companies: [company] });
    delete kept.company;
    delete kept.orgId;
  }
  const isListAlone = data.company === undefined && data.orgId === undefined;
  const unstorable = new Set(findUnstorableEmployments(contactId, data.employments ?? [], data.keepPrivateRows));
  const hasOtherCurrent = (data.employments ?? []).some((entry, index) => {
    if (found[index] || unstorable.has(index)) return false;
    return entry.isCurrent ?? (entry.id ? getContactEmploymentById(entry.id)?.isCurrent : true);
  });
  const ofTitle = company ?? (isListAlone && !hasOtherCurrent ? found.find((one) => one !== undefined) : undefined);
  if (ofTitle && data.title !== undefined) {
    left.push({ field: "title", reason: "rejected_company", companies: [ofTitle] });
    delete kept.title;
  }
  return { data: kept, left };
}

/** For `warnings` and `message`. */
export function describeRejection(company: RejectedCompany): string {
  const why = "redacted" in company ? company.message : `Reason: ${JSON.stringify(company.reason)}.`;
  return `${company.orgName} was rejected for this contact, so it isn't stored. ${why} To bring it back, send enrich_contact an item of employmentObservations with a page that the rejection doesn't name, or ask the user to link it in Signals.`;
}
