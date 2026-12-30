/**
 * Companies that were rejected for a person, with the reason (#747). A rejection is the
 * `contact_unlinked` entry that a removal writes in the company's activities: both merges move it, and
 * it stays when the job goes. It holds until a page that it doesn't name or a person's hand brings the
 * company back, and as long as the contact has no job there.
 */
import { and, desc, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { listJobPages } from "@/lib/contacts/field-evidence";
import { isEvidenceAddress, samePageKey } from "@/lib/contacts/web-research-page-state";
import { orgDedupeKey } from "@/lib/db/backfills/org-names";
import { db } from "@/lib/db/client";
import { listNamesOnCards } from "@/lib/db/import-notes";
import { findCompanyOfCard, findUnstorableEmployments, type CardJob, type EmploymentInput } from "@/lib/db/queries/contact-employment-writes";
import { getContactEmploymentById, listContactEmployments } from "@/lib/db/queries/contact-employments";
import { readEmploymentsAsStored } from "@/lib/db/queries/current-employment";
import { logOrgActivity, NAMES_PERSON } from "@/lib/db/queries/org-activities";
import { findOrgByName, getOrgById, prepareOrgLookup, recalcOrgEnrichment } from "@/lib/db/queries/orgs";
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
  /** The keys of the names that the company had for this person until then: its own, and those on cards. It can be renamed. */
  names?: string[];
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
function listEntries({ contactId, orgId }: { contactId?: string | string[]; orgId?: string }): Entry[] {
  const rows = db
    .select({ row: orgActivities, orgName: orgs.name, orgScope: orgs.scope })
    .from(orgActivities)
    .innerJoin(orgs, eq(orgs.id, orgActivities.orgId))
    .where(and(
      orgId === undefined ? undefined : eq(orgActivities.orgId, orgId),
      contactId === undefined ? isNotNull(orgActivities.contactId) : inArray(orgActivities.contactId, [contactId].flat()),
      gte(orgActivities.dedupeKey, REJECTED_KEY),
      lt(orgActivities.dedupeKey, REJECTED_KEY.replace(":", ";")),
      inArray(orgActivities.source, Object.values(UNLINK_SOURCES)),
    ))
    .orderBy(desc(orgActivities.occurredAt), desc(sql`${orgActivities}.rowid`))
    .all();
  return rows.flatMap(({ row, orgName, orgScope }) => {
    const rejection = readRejection(row.metadata);
    return rejection ? [{ contactId: row.contactId!, orgId: row.orgId, row, orgName, isOrgPrivate: orgScope === "local_only", rejection }] : [];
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

function update({ row, rejection }: Entry, change: Partial<StoredRejection>): void {
  const metadata = JSON.stringify({ ...parseContactMetadata(row.metadata), rejection: { ...rejection, ...change } });
  db.update(orgActivities).set({ metadata }).where(eq(orgActivities.id, row.id)).run();
}

/** The newest one of a pair, which alone decides. */
function end(entry: Entry, by: Omit<NonNullable<StoredRejection["ended"]>, "at">): void {
  update(entry, { ended: { at: Math.floor(Date.now() / 1000), ...by } });
}

/** The keys of the names under which cards brought the company for these jobs, or for what they were before. */
const namesOnCards = (orgId: string, jobs: ContactEmployment[]) => jobs.flatMap(({ metadata }) => listNamesOnCards(metadata, orgId));

/** At a private company every job is private, whatever its own row says, also after the company became part of another one. */
const toRemovedJob = ({ orgId, title, startedAt, endedAt, isCurrent, scope, source }: ContactEmployment): RemovedJob =>
  ({ title, startedAt, endedAt, isCurrent, scope: getOrgById(orgId)?.scope === "local_only" ? "local_only" : scope, source });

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

/** Those that count and that none of the entries names. */
function findNewPages(pages: string[], entries: Entry[], showPrivate: boolean): string[] {
  const known = new Set(listPages(entries, showPrivate).map(pageKey));
  return pages.flatMap((page) => (pageKey(page) !== undefined && !known.has(pageKey(page)) ? [page.trim()] : []));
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
  return endByPage(entries, pages, showPrivate) ? undefined : describe(holding, entries, showPrivate);
}

/** Ends the newest of these entries when no entry names one of the pages. */
function endByPage(entries: Entry[], pages: string[], showPrivate: boolean): boolean {
  const added = findNewPages(pages, entries, showPrivate || entries[0].row.scope === "local_only");
  if (added.length > 0) end(entries[0], { by: "page", pages: added });
  return added.length > 0;
}

function mapHolding<T>(contactId: string, showPrivate: boolean, show: (holding: Entry, entries: Entry[]) => T): T[] {
  const byOrg = Map.groupBy(listEntries({ contactId }), ({ orgId }) => orgId);
  return [...byOrg.values()].flatMap((all) => {
    const entries = noticeable(all, showPrivate);
    const holding = pickHolding(entries, showPrivate);
    return holding ? [show(holding, entries)] : [];
  });
}

/** The companies that are rejected for this contact now, the newest rejection first. */
export function listRejectedCompanies(contactId: string, { showPrivate }: { showPrivate: boolean }): RejectedCompany[] {
  return mapHolding(contactId, showPrivate, (holding, entries) => describe(holding, entries, showPrivate));
}

export type RejectedOnPage = Pick<Entry, "orgId" | "orgName"> & {
  reason: string;
  pages: string[];
  rejectedAt: number;
  isByAgent: boolean;
  isPrivate: boolean;
  /** Of all rejections since the company was last linked, each once and with its scope, so that it comes back as it was. */
  jobs: Omit<RemovedJob, "source">[];
};

/** For the contact's page, which shows private entries. */
export function listRejectedForPage(contactId: string): RejectedOnPage[] {
  return mapHolding(contactId, true, ({ orgId, orgName, isOrgPrivate, row }, entries) => {
    const back = entries.findIndex(({ rejection }) => rejection.ended);
    const since = back < 0 ? entries : entries.slice(0, back);
    const jobs = since.flatMap(({ rejection }) =>
      rejection.jobs.map(({ title, startedAt, endedAt, isCurrent, scope }) => ({ title: title || null, startedAt, endedAt, isCurrent, scope })));
    return {
      orgId,
      orgName,
      reason: row.summary ?? "",
      pages: [...new Set(listPages(entries, true))],
      rejectedAt: row.occurredAt,
      isByAgent: row.actor === "agent",
      isPrivate: isOrgPrivate || row.scope === "local_only",
      jobs: [...new Map(jobs.map((job) => [JSON.stringify(job), job])).values()],
    };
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
  const newest = listEntries({ orgId: resolveSurvivingOrgId(orgId), contactId })[0];
  if (mode === "remove" && !isRejection && newest && !newest.rejection.ended) end(newest, { by: "removal" });
  const removed = jobs.map(toRemovedJob);
  const rejection: StoredRejection = {
    pages,
    privatePages: [...new Set(pagesOf("local_only"))],
    jobs: removed,
    names: [...new Set([orgDedupeKey(getOrgById(orgId)?.name ?? ""), ...namesOnCards(orgId, [...jobs, ...readEmploymentsAsStored([contactId])])])].filter(Boolean),
  };
  const isReasonPrivate = reason !== undefined && (scope === "local_only" || getOrgById(orgId)?.scope === "local_only");
  const isPrivate = isReasonPrivate || (!isRejection && removed.every((job) => job.scope === "local_only"));
  logOrgActivity({
    orgId,
    contactId,
    activityType: UNLINKED,
    title: mode === "mark_former" ? "Person marked as former" : "Person unlinked from company",
    source: UNLINK_SOURCES[by],
    dedupeKey: `${isRejection ? REJECTED_KEY : `${UNLINKED}:`}${orgId}:${contactId}:${nanoid()}`,
    ...(reason === undefined ? {} : { summary: reason, url: pages[0] }),
    scope: isPrivate ? "local_only" : "shared",
    metadata: { ...(isRejection ? { rejection } : {}), [NAMES_PERSON]: true },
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

/** `nameKeys`: of its name now, and of those that are kept with its rejections. */
type Held = { orgId: string; nameKeys: string[]; isShared: boolean };

/**
 * The companies that are rejected now, from all entries of one contact. For what stores a job without a page and
 * without a call that could read an answer: every rejection holds. `isShared` says which ones a count may include.
 */
function listHeld(entries: Entry[]): Held[] {
  return [...Map.groupBy(entries, ({ orgId }) => orgId).values()].flatMap((all) => {
    const [isShared, isHeld] = [false, true].map((showPrivate) => pickHolding(noticeable(all, showPrivate), showPrivate) !== undefined);
    const nameKeys = [orgDedupeKey(all[0].orgName), ...all.flatMap(({ rejection }) => rejection.names ?? [])];
    return isShared || isHeld ? [{ orgId: all[0].orgId, nameKeys, isShared }] : [];
  });
}

/** Whether a guess from an address means a rejected company: the one with its domain, or one that has the name of the guess, or whose rejection keeps it. */
export function isRejectedGuess(contactId: string, guess: { orgId: string | undefined; name: string }): boolean {
  const held = listHeld(listEntries({ contactId }));
  if (held.length === 0) return false;
  const ids = [guess.orgId, findOrgByName(guess.name)?.id];
  return held.some(({ orgId, nameKeys }) => ids.includes(orgId) || nameKeys.includes(orgDedupeKey(guess.name)));
}

/**
 * For one import: gives the jobs on a contact's cards without those at a rejected company. A card has no page, and
 * the same one comes with every sync. `left` counts the shared companies among them. The rejections and the names
 * of the companies are read once, at the first contact; an import changes no rejection.
 */
export function prepareCardCheck() {
  const findOrgId = prepareOrgLookup();
  let byContact: Map<string, Entry[]> | undefined;
  return <T extends CardJob>(contactId: string, cards: T[]): { cards: T[]; left: number } => {
    byContact ??= Map.groupBy(listEntries({}), (entry) => entry.contactId);
    const held = listHeld(byContact.get(contactId) ?? []);
    if (held.length === 0) return { cards, left: 0 };
    const jobs = readEmploymentsAsStored([contactId]);
    const left = new Set<string>();
    const kept = cards.filter((card) => {
      const { company, earlier } = card;
      // The one for which the card would be stored.
      const orgId = findCompanyOfCard(card, jobs, findOrgId) ?? findOrgId(company);
      // A card has only the name, so a rejected company that has it, or whose rejection keeps it, counts, too. A job at the one that is found shows which is meant.
      const isThere = jobs.some((job) => job.orgId === orgId);
      const keys = [company, earlier?.company ?? company].map(orgDedupeKey);
      const meant = held.filter((one) => one.orgId === orgId || (!isThere && keys.some((key) => one.nameKeys.includes(key))));
      const counted = meant.find(({ isShared }) => isShared);
      if (counted) left.add(counted.orgId);
      return meant.length === 0;
    });
    return { cards: kept, left: left.size };
  };
}

/** A job that a merge left out, of the contact that had it. */
export type LeftOutJob = { contactId: string; rejectedCompany: RejectedCompany } & Pick<ContactEmployment, "title" | "startedAt" | "endedAt" | "isCurrent">;

/**
 * Asked before a merge moves the jobs. The rejections of both contacts become those of one person, so the
 * newest one decides. While it holds, a job that the other contact has there goes, and its values are kept with
 * the rejection. It stays when a person entered it or a page is stored with it that no rejection names; a shared
 * job then ends the rejection. `heldBy` names, by the id of the job, who had one that an earlier contact brought.
 */
export function leaveOutOfMerge(contactIds: [string, string], heldBy: Map<string, string> = new Map()): { jobs: LeftOutJob[]; removed: string[] } {
  const jobs: LeftOutJob[] = [];
  const removed: string[] = [];
  const isEntered = ({ source }: ContactEmployment) => source.startsWith("manual:");
  // Read for both first: a job that goes here doesn't make the other rejection hold.
  const held = contactIds.map((id, at) => ({ other: contactIds[1 - at], companies: listRejectedCompanies(id, { showPrivate: false }) }));
  for (const { other, companies } of held) {
    for (const { orgId } of companies) {
      const read = () => listEntries({ contactId: contactIds, orgId });
      const entries = read();
      const [latest] = entries;
      if (latest.rejection.ended) continue;
      // The pages that brought the job back to this contact are its proof, not pages that a rejection names.
      const isBack = entries.find((entry) => entry.contactId === other)?.rejection.ended !== undefined;
      const naming = entries.map((entry) => (isBack && entry.contactId === other ? { ...entry, rejection: { ...entry.rejection, ended: undefined } } : entry));
      // Also a job that is still stored at a company that was merged into this one.
      const there = listContactEmployments(other).filter((job) => resolveSurvivingOrgId(job.orgId) === orgId);
      const shared = there.filter(({ scope }) => scope === "shared");
      if (shared.some(isEntered)) {
        end(latest, { by: "person" });
        continue;
      }
      if (endByPage(naming, shared.flatMap(({ metadata }) => listJobPages(metadata)), false)) continue;
      const gone = there.filter((job) =>
        job.scope === "shared" || !(isEntered(job) || findNewPages(listJobPages(job.metadata), naming, true).length > 0));
      if (gone.length === 0) continue;
      db.delete(contactEmployments).where(inArray(contactEmployments.id, gone.map(({ id }) => id))).run();
      update(latest, {
        jobs: [...latest.rejection.jobs, ...gone.map(toRemovedJob)],
        names: [...new Set([...(latest.rejection.names ?? []), ...namesOnCards(orgId, gone)])],
      });
      recalcOrgEnrichment(orgId);
      removed.push(...gone.map(({ id }) => id));
      const after = read();
      const rejectedCompany = describe(after[0], after, false);
      for (const { id, title, startedAt, endedAt, isCurrent } of shared) {
        jobs.push({ contactId: heldBy.get(id) ?? other, title, startedAt, endedAt, isCurrent, rejectedCompany });
      }
    }
  }
  return { jobs, removed };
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
    if (job && [company, resolveSurvivingOrgId(company)].includes(job.orgId)) return undefined;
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
