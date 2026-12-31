import { eq, and, or, desc, asc, count, inArray, exists, sql, SQL, gte, lte, isNotNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import {
  contacts,
  contactChannels,
  contactEmployments,
  contactIdentities,
  contentItems,
  graphEdges,
  niches,
  orgs,
  runbookJobs,
  tasks,
  workflowRuns,
  workflowSteps,
} from "@/lib/db/schema";
import { deleteEdgesTouchingContact } from "@/lib/db/graph-integrity";
import {
  applyChannelInputs,
  applyLegacyEmailPhone,
  syncChannelInputs,
  validateChannelSync,
  type ChannelInput,
} from "@/lib/db/queries/contact-channel-writes";
import {
  applyLegacyCompanyTitle,
  syncEmploymentInputs,
  validateEmploymentSync,
  type EmploymentInput,
} from "@/lib/db/queries/contact-employment-writes";
import {
  attachContactDtos,
  getContactDtoById,
  readSharedScores,
  type ContactDtoOptions,
} from "@/lib/db/queries/contact-read-model";
import { exactPersonNameKey, orgNameKey, personNameKey } from "@/lib/contacts/dedupe/normalize";
import { keepFieldEvidence } from "@/lib/contacts/field-evidence";
import { keepContactNotes } from "@/lib/contacts/contact-notes";
import { recalcContactEnrichment } from "@/lib/db/contact-enrichment-recalc";
import { isContactArchived } from "@/lib/db/contact-archive";
import { projectWorksAtFromEmployments } from "@/lib/db/employment-works-at-projection";
export { isContactArchived };
import { normalizeChannelValue } from "@/lib/db/channel-types";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";
import type { Contact, NewContact, PaginatedResult, ContactIdentity } from "@/lib/db/types";
import type { CreationTag } from "@/lib/db/creation-sources";
import {
  birthFieldsFromProvenance,
  normalizeCreationProvenance,
  type CreationProvenance,
} from "@/lib/db/creation-provenance-input";
import {
  CreatedSourceDetailFilterError,
  resolveCreatedSourceDetailForFilter,
  type CreatedSource,
} from "@/lib/db/creation-sources";
import { defaultContactListVisibilityConditions } from "@/lib/db/contact-list-visibility";
import { carriesNoTagOf, carriesTag, contactLacks, contactTagsSql, lacksPlatform, readableContactTagsSql, type ContactGap } from "@/lib/db/missing-values";
import { exactNameFirst, hasNeedle, searchConditions } from "@/lib/db/search-fold";
import { pageOffset } from "@/lib/pagination";

export type { CreationProvenance, CreatedSourceDetailFilterError };

export type ContactWriteExtras = {
  email?: string | null;
  phone?: string | null;
  verifiedEmail?: boolean | number | null;
  channels?: ChannelInput[];
  employments?: EmploymentInput[];
  /** For a caller who isn't shown private rows: `channels` and `employments` replace the shared ones only. */
  keepPrivateRows?: boolean;
  orgId?: string | null;
  company?: string | null;
  title?: string | null;
  /** Stripped on write — use contact_identities */
  platform?: string | null;
  platformUserId?: string | null;
  headline?: string | null;
  bio?: string | null;
  location?: string | null;
  website?: string | null;
  avatarUrl?: string | null;
  photoUrl?: string | null;
  profileUrl?: string | null;
};

export type EmploymentWriteExtras = Pick<
  ContactWriteExtras,
  "employments" | "keepPrivateRows" | "orgId" | "company" | "title"
>;

/** Contact create/update payload with optional channel shim fields. */
export type ContactWriteInput = Omit<NewContact, "id"> & ContactWriteExtras;
export type ContactUpdateInput = Partial<NewContact> & ContactWriteExtras;

/** Split a full name into firstName/lastName on the first space. */
function parseName(fullName: string): { firstName: string; lastName: string } {
  const idx = fullName.indexOf(" ");
  if (idx === -1) return { firstName: fullName, lastName: "" };
  return { firstName: fullName.slice(0, idx), lastName: fullName.slice(idx + 1) };
}

function stripContactWriteExtras<T extends ContactWriteExtras>(
  data: T,
): Omit<T, keyof ContactWriteExtras> {
  const {
    email: _e,
    phone: _p,
    verifiedEmail: _v,
    channels: _c,
    employments: _emp,
    keepPrivateRows: _keep,
    orgId: _orgId,
    company: _company,
    title: _title,
    platform: _plat,
    platformUserId: _puid,
    headline: _headline,
    bio: _bio,
    location: _location,
    website: _website,
    avatarUrl: _avatarUrl,
    photoUrl: _photoUrl,
    profileUrl: _profileUrl,
    ...rest
  } = data;
  return rest;
}

const BIRTH_FIELD_STRIP_KEYS = [
  "createdSource",
  "createdSourceDetail",
  "createdWorkflowRunId",
  "createdTemplateId",
] as const;

function stripBirthFields<T extends object>(data: T): T {
  const copy = { ...data } as Record<string, unknown>;
  for (const key of BIRTH_FIELD_STRIP_KEYS) {
    delete copy[key];
  }
  return copy as T;
}

function attachChannels(rows: Contact[], opts?: ContactDtoOptions): ContactDTO[] {
  return attachContactDtos(rows, opts);
}

function applyChannelWrites(
  contactId: string,
  extras: ContactWriteExtras | undefined,
  source: string,
): void {
  if (!extras) return;

  if (extras.channels !== undefined) {
    syncChannelInputs(contactId, extras.channels, source, extras.keepPrivateRows);
  }

  const legacy: {
    email?: string | null;
    phone?: string | null;
    verifiedEmail?: boolean | number | null;
  } = {};
  if (extras.email !== undefined) legacy.email = extras.email;
  if (extras.phone !== undefined) legacy.phone = extras.phone;
  if (extras.verifiedEmail !== undefined) legacy.verifiedEmail = extras.verifiedEmail;
  if (Object.keys(legacy).length > 0) {
    applyLegacyEmailPhone(contactId, legacy, source);
  }
}

function applyEmploymentWrites(
  contactId: string,
  extras: EmploymentWriteExtras | undefined,
  source: string,
  provenance?: CreationProvenance,
): void {
  if (!extras) return;

  if (extras.employments !== undefined) {
    syncEmploymentInputs(contactId, extras.employments, source, provenance, extras.keepPrivateRows);
  }

  const legacy: {
    company?: string | null;
    orgId?: string | null;
    title?: string | null;
  } = {};
  if (extras.orgId !== undefined) legacy.orgId = extras.orgId;
  if (extras.company !== undefined) legacy.company = extras.company;
  if (extras.title !== undefined) legacy.title = extras.title;
  if (Object.keys(legacy).length > 0) {
    applyLegacyCompanyTitle(contactId, legacy, source, provenance, extras.keepPrivateRows);
  }
}

function validateEmploymentWrites(
  contactId: string,
  extras: EmploymentWriteExtras | undefined,
): void {
  if (extras?.employments !== undefined) {
    validateEmploymentSync(contactId, extras.employments);
  }
}

function validateChannelWrites(
  contactId: string,
  extras: ContactWriteExtras | undefined,
): void {
  if (extras?.channels !== undefined) {
    validateChannelSync(contactId, extras.channels);
  }
}

function applyContactWrites(
  contactId: string,
  extras: ContactWriteExtras | undefined,
  source: string,
  provenance?: CreationProvenance,
): void {
  applyChannelWrites(contactId, extras, source);
  applyEmploymentWrites(contactId, extras, source, provenance);
}

function validateContactWrites(
  contactId: string,
  extras: ContactWriteExtras | undefined,
): void {
  validateChannelWrites(contactId, extras);
  validateEmploymentWrites(contactId, extras);
}

/** Recalculate and persist enrichment score for a contact. */
function recalcEnrichment(contactId: string): void {
  recalcContactEnrichment(contactId);
}

// The name keys are pure, and a cohort import asks for one name per row, which would normalize
// every contact's (or org's) name again each time. Bounded: cleared when it grows past the cap.
const NAME_KEY_MEMO_CAP = 50_000;
function memoizeNameKey(keyOf: (name: string) => string): (name: string) => string {
  const memo = new Map<string, string>();
  return (name) => {
    let key = memo.get(name);
    if (key === undefined) {
      if (memo.size >= NAME_KEY_MEMO_CAP) memo.clear();
      key = keyOf(name);
      memo.set(name, key);
    }
    return key;
  };
}
const memoizedExactPersonNameKey = memoizeNameKey(exactPersonNameKey);
const memoizedOrgNameKey = memoizeNameKey(orgNameKey);

/**
 * Contacts currently employed at an org whose `orgNameKey` is `companyKey`, with `personNameKey`
 * `personKey`: `create_contact`'s name + company reuse. The keys fold what SQLite's `LIKE` can't
 * (accents, Đ, ß, ø, ...), so the lookup starts from the company: one pass over the org names (id
 * and name only, keys memoized), then those orgs' current employments through `idx_employment_org`,
 * then the employees' names by primary key. It never reads the whole contacts table.
 */
export function listContactIdsByNameAndCompanyKey(personKey: string, companyKey: string): string[] {
  if (!personKey || !companyKey) return [];
  const orgIds: string[] = [];
  for (const org of db.select({ id: orgs.id, name: orgs.name }).from(orgs).all()) {
    if (memoizedOrgNameKey(org.name) === companyKey) orgIds.push(org.id);
  }
  if (orgIds.length === 0) return [];
  const employeeIds = [
    ...new Set(
      db
        .select({ contactId: contactEmployments.contactId })
        .from(contactEmployments)
        .where(and(inArray(contactEmployments.orgId, orgIds), eq(contactEmployments.isCurrent, true)))
        .all()
        .map((row) => row.contactId),
    ),
  ];
  if (employeeIds.length === 0) return [];
  const matches: string[] = [];
  const employees = db
    .select({ id: contacts.id, name: contacts.name })
    .from(contacts)
    .where(inArray(contacts.id, employeeIds))
    .all();
  for (const contact of employees) {
    if (personNameKey(contact.name) === personKey) matches.push(contact.id);
  }
  return matches;
}

export function listContacts(opts?: {
  search?: string;
  email?: string;
  funnelStage?: string;
  relationshipGoal?: string;
  relationshipGoalStatus?: string;
  platform?: string;
  platformUserId?: string;
  page?: number;
  pageSize?: number;
  includeArchived?: boolean;
  sort?: "createdAt" | "enrichmentScore" | "fitScore";
  order?: "asc" | "desc";
  createdSource?: CreatedSource;
  createdSourceDetail?: string;
  createdWorkflowRunId?: string;
  createdTemplateId?: string;
  minEnrichmentScore?: number;
  maxEnrichmentScore?: number;
  hasRelationshipGoal?: boolean;
  /** Contact must carry every listed tag of the JSON `tags` array; outer spaces of a stored tag don't count. */
  tags?: string[];
  /** Contact must carry none of these tags, compared in the same way (#864). */
  excludeTags?: string[];
  /** Contact must belong to this niche through a `belongs_to_niche` edge (any scope, unless `sharedOnly`). */
  nicheId?: string;
  /**
   * For agents: a private niche matches nobody, a private membership doesn't count, `search` and
   * `email` don't match private channels and employments, and each contact comes without them.
   */
  sharedOnly?: boolean;
  /** Only the niche and the membership must be shared, as on the Contacts page: private addresses and jobs count there. */
  sharedNicheOnly?: boolean;
  fitTier?: NonNullable<Contact["fitTier"]>;
  /** Inclusive; unscored contacts (null fitScore) never match. */
  minFitScore?: number;
  /** Contacts whose name has this `exactPersonNameKey` (#582). */
  nameKey?: string;
  /** Only these contact IDs. */
  ids?: string[];
  /** Contact must lack every listed value (#748); with `sharedOnly` a private one doesn't count. */
  missing?: ContactGap[];
  /** Contact must have no account on this platform. */
  missingPlatform?: string;
}): PaginatedResult<ContactDTO> {
  const conditions: SQL[] = defaultContactListVisibilityConditions(opts);

  if (opts?.ids) {
    conditions.push(opts.ids.length > 0 ? inArray(contacts.id, opts.ids) : sql`0`);
  }
  if (opts?.nameKey !== undefined) {
    // Names are normalized in JS (NFKD, honorifics), which SQLite can't do, so match on the
    // id/name pairs and filter by id. Only the population this query lists is scanned, so
    // archived and platform-actor rows aren't normalized; an import asks once per row, so each
    // name's key is memoized.
    const ids: string[] = [];
    for (const row of db
      .select({ id: contacts.id, name: contacts.name })
      .from(contacts)
      .where(and(...conditions))
      .all()) {
      if (memoizedExactPersonNameKey(row.name) === opts.nameKey) ids.push(row.id);
    }
    conditions.push(ids.length > 0 ? inArray(contacts.id, ids) : sql`0`);
  }

  const searched = searchConditions(opts?.search, (needle) => {
    const sharedJob = opts?.sharedOnly
      ? and(eq(contactEmployments.scope, "shared"), eq(orgs.scope, "shared"))
      : undefined;
    return (
      or(
        hasNeedle(needle, contacts.name, contacts.firstName, contacts.lastName),
        exists(
          db
            .select({ id: contactChannels.id })
            .from(contactChannels)
            .where(
              and(
                eq(contactChannels.contactId, contacts.id),
                eq(contactChannels.channelType, "email"),
                hasNeedle(needle, contactChannels.value),
                opts?.sharedOnly ? eq(contactChannels.scope, "shared") : undefined,
              ),
            ),
        ),
        exists(
          db
            .select({ id: contactIdentities.id })
            .from(contactIdentities)
            .where(
              and(
                eq(contactIdentities.contactId, contacts.id),
                hasNeedle(
                  needle,
                  contactIdentities.platformHandle,
                  contactIdentities.platformUserId,
                  contactIdentities.displayName,
                  contactIdentities.headline,
                ),
              ),
            ),
        ),
        exists(
          db
            .select({ id: contactEmployments.id })
            .from(contactEmployments)
            .innerJoin(orgs, eq(contactEmployments.orgId, orgs.id))
            .where(
              and(
                eq(contactEmployments.contactId, contacts.id),
                hasNeedle(needle, contactEmployments.title),
                sharedJob,
              ),
            ),
        ),
        exists(
          db
            .select({ id: contactEmployments.id })
            .from(contactEmployments)
            .innerJoin(orgs, eq(contactEmployments.orgId, orgs.id))
            .where(
              // A company search finds current employees, as it did before history was kept.
              and(
                eq(contactEmployments.contactId, contacts.id),
                eq(contactEmployments.isCurrent, true),
                hasNeedle(needle, orgs.name),
                sharedJob,
              ),
            ),
        ),
      )!
    );
  });
  if (opts?.email) {
    // Exact match on the server-owned normalized dedup key, not substring `search`.
    // This is what makes email dedupe deterministic and, unlike the flat `email`
    // column, it also matches non-primary email channels.
    const valueNormalized = normalizeChannelValue("email", opts.email);
    conditions.push(
      exists(
        db
          .select({ id: contactChannels.id })
          .from(contactChannels)
          .where(
            and(
              eq(contactChannels.contactId, contacts.id),
              eq(contactChannels.channelType, "email"),
              eq(contactChannels.valueNormalized, valueNormalized),
              opts.sharedOnly ? eq(contactChannels.scope, "shared") : undefined,
            ),
          ),
      ),
    );
  }
  if (opts?.funnelStage) {
    conditions.push(eq(contacts.funnelStage, opts.funnelStage as Contact["funnelStage"]));
  }
  if (opts?.relationshipGoal) {
    conditions.push(
      eq(
        contacts.relationshipGoal,
        opts.relationshipGoal as NonNullable<Contact["relationshipGoal"]>,
      ),
    );
  }
  if (opts?.relationshipGoalStatus) {
    conditions.push(
      eq(
        contacts.relationshipGoalStatus,
        opts.relationshipGoalStatus as NonNullable<Contact["relationshipGoalStatus"]>,
      ),
    );
  }
  if (opts?.platform || opts?.platformUserId) {
    // Both filters resolve against the same identity row so a
    // (platform, platformUserId) pair is a deterministic claim lookup rather
    // than two independent "has some identity" checks.
    const identityConditions: SQL[] = [eq(contactIdentities.contactId, contacts.id)];
    if (opts.platform) {
      identityConditions.push(
        eq(contactIdentities.platform, opts.platform as ContactIdentity["platform"]),
      );
    }
    if (opts.platformUserId) {
      identityConditions.push(eq(contactIdentities.platformUserId, opts.platformUserId));
    }
    conditions.push(
      exists(
        db
          .select({ id: contactIdentities.id })
          .from(contactIdentities)
          .where(and(...identityConditions)),
      ),
    );
  }

  if (opts?.createdSource) {
    conditions.push(eq(contacts.createdSource, opts.createdSource));
  }
  if (opts?.createdSourceDetail) {
    const detail = resolveCreatedSourceDetailForFilter(opts.createdSourceDetail);
    conditions.push(eq(contacts.createdSourceDetail, detail));
  }
  if (opts?.createdWorkflowRunId) {
    conditions.push(eq(contacts.createdWorkflowRunId, opts.createdWorkflowRunId));
  }
  if (opts?.createdTemplateId) {
    conditions.push(eq(contacts.createdTemplateId, opts.createdTemplateId));
  }
  // The stored score counts private entries, too.
  const isSortedByScore = opts?.sort === "enrichmentScore";
  const needsSharedScores = Boolean(opts?.sharedOnly)
    && (isSortedByScore || opts?.minEnrichmentScore !== undefined || opts?.maxEnrichmentScore !== undefined);
  if (opts?.minEnrichmentScore !== undefined && !needsSharedScores) {
    conditions.push(gte(contacts.enrichmentScore, opts.minEnrichmentScore));
  }
  if (opts?.maxEnrichmentScore !== undefined && !needsSharedScores) {
    conditions.push(lte(contacts.enrichmentScore, opts.maxEnrichmentScore));
  }
  if (opts?.hasRelationshipGoal) {
    conditions.push(isNotNull(contacts.relationshipGoal));
  }
  for (const tag of new Set(opts?.tags ?? [])) {
    // `tags` is free text written by update_contact, so guard json_each against
    // malformed JSON rather than letting one bad row fail the whole query.
    conditions.push(carriesTag(contactTagsSql, tag));
  }
  if (opts?.excludeTags?.length) conditions.push(carriesNoTagOf(readableContactTagsSql, opts.excludeTags));
  if (opts?.nicheId) {
    const sharedNiche = opts.sharedOnly || opts.sharedNicheOnly;
    conditions.push(
      exists(
        db
          .select({ id: graphEdges.id })
          .from(graphEdges)
          .where(
            and(
              eq(graphEdges.edgeType, "belongs_to_niche"),
              eq(graphEdges.srcType, "contact"),
              eq(graphEdges.srcId, contacts.id),
              eq(graphEdges.dstType, "niche"),
              eq(graphEdges.dstId, opts.nicheId),
              sharedNiche ? eq(graphEdges.scope, "shared") : undefined,
            ),
          ),
      ),
    );
    if (sharedNiche) {
      conditions.push(
        exists(
          db
            .select({ id: niches.id })
            .from(niches)
            .where(and(eq(niches.id, opts.nicheId), eq(niches.scope, "shared"))),
        ),
      );
    }
  }
  if (opts?.fitTier) {
    conditions.push(eq(contacts.fitTier, opts.fitTier));
  }
  if (opts?.minFitScore !== undefined) {
    conditions.push(gte(contacts.fitScore, opts.minFitScore));
  }
  for (const gap of new Set(opts?.missing ?? [])) conditions.push(contactLacks(gap, opts?.sharedOnly));
  if (opts?.missingPlatform) conditions.push(lacksPlatform(opts.missingPlatform));

  let whereClause = and(...conditions);
  if (searched.length > 0) {
    // The search reads many texts of each contact, so it runs once and not for the count and the page each.
    const found = db.select({ id: contacts.id }).from(contacts).where(and(...conditions, ...searched)).all();
    whereClause = sql`${contacts.id} IN (SELECT value FROM json_each(${JSON.stringify(found.map(({ id }) => id))}))`;
  }

  const page = opts?.page ?? 1;
  const pageSize = opts?.pageSize ?? 25;

  let orderBy: SQL[];
  if (opts?.sort === "fitScore") {
    // Best fit first by default. Unscored contacts sort last in either direction, and the
    // self contact is not pinned: it is never scored, so pinning it would put a null first.
    const direction = opts.order === "asc" ? asc(contacts.fitScore) : desc(contacts.fitScore);
    orderBy = [
      sql`${contacts.fitScore} IS NULL`,
      direction,
      desc(contacts.createdAt),
      asc(contacts.id),
    ];
  } else {
    const sortField =
      isSortedByScore ? contacts.enrichmentScore : contacts.createdAt;
    const orderDirection = opts?.order ?? (isSortedByScore ? "asc" : "desc");
    const orderByClause = orderDirection === "asc" ? asc(sortField) : desc(sortField);
    orderBy = [desc(contacts.isSelf), ...(isSortedByScore || orderDirection === "asc" ? [] : exactNameFirst(opts?.search, contacts.name)), orderByClause];
    // Rows of one import share their time. The ID makes these lists come in one order on every page.
    if (opts?.search || opts?.missing || opts?.missingPlatform || opts?.excludeTags) orderBy.push(asc(contacts.id));
  }

  if (needsSharedScores) return listBySharedScore(whereClause, isSortedByScore ? null : orderBy, { ...opts, page, pageSize });

  const total =
    db
      .select({ value: count() })
      .from(contacts)
      .where(whereClause)
      .get()?.value ?? 0;

  const rows = db
    .select()
    .from(contacts)
    .where(whereClause)
    .orderBy(...orderBy)
    .limit(pageSize)
    .offset(pageOffset(page, pageSize))
    .all();

  return { data: attachChannels(rows, { sharedOnly: opts?.sharedOnly }), total };
}

/** A page of contacts, filtered by the score from shared entries, and sorted by it when `orderBy` is null. */
function listBySharedScore(
  where: SQL | undefined,
  orderBy: SQL[] | null,
  opts: { minEnrichmentScore?: number; maxEnrichmentScore?: number; order?: "asc" | "desc"; page: number; pageSize: number },
): PaginatedResult<ContactDTO> {
  // Equal scores come in the order in which the contacts were stored: the stored score has no part in it.
  const found = db
    .select({ id: contacts.id, isSelf: contacts.isSelf, stored: contacts.enrichmentScore })
    .from(contacts)
    .where(where)
    .orderBy(...(orderBy ?? [sql`${contacts}.rowid`]))
    .all();
  const shared = readSharedScores(found.map(({ id }) => id));
  const { minEnrichmentScore: min = -Infinity, maxEnrichmentScore: max = Infinity } = opts;
  const matches = found.flatMap(({ id, isSelf, stored }) => {
    const score = shared.get(id) ?? stored;
    return score >= min && score <= max ? [{ id, isSelf, score }] : [];
  });
  if (!orderBy) {
    const direction = opts.order === "desc" ? -1 : 1;
    matches.sort((a, b) => Number(b.isSelf) - Number(a.isSelf) || (a.score - b.score) * direction);
  }
  const start = pageOffset(opts.page, opts.pageSize);
  const ids = matches.slice(start, start + opts.pageSize).map(({ id }) => id);
  const byId = new Map(getContactsByIds(ids, { sharedOnly: true }).map((contact) => [contact.id, contact]));
  return { data: ids.flatMap((id) => byId.get(id) ?? []), total: matches.length };
}

export function getContactById(id: string, opts?: ContactDtoOptions): ContactDTO | undefined {
  return getContactDtoById(id, opts);
}

export function getContactsByIds(ids: string[], opts?: ContactDtoOptions): ContactDTO[] {
  if (ids.length === 0) return [];
  const rows = db.select().from(contacts).where(inArray(contacts.id, ids)).all();
  return attachChannels(rows, opts);
}

export function createContact(
  data: ContactWriteInput,
  provenance: CreationTag | CreationProvenance = "api:create_contact",
): ContactDTO {
  const id = nanoid();
  const rowData = stripContactWriteExtras(data);
  const normalizedProvenance = normalizeCreationProvenance(provenance);
  const birthFields = birthFieldsFromProvenance(normalizedProvenance);

  const nameFields =
    !rowData.firstName && !rowData.lastName && rowData.name ? parseName(rowData.name) : {};

  const name =
    rowData.name ||
    [rowData.firstName, rowData.lastName].filter(Boolean).join(" ") ||
    "Unknown";

  const now = Math.floor(Date.now() / 1000);

  if (rowData.relationshipGoal && !rowData.relationshipGoalStatus) {
    rowData.relationshipGoalStatus = "not_started";
    rowData.relationshipGoalUpdatedAt = now;
  }

  if (rowData.isSelf === true) {
    db.transaction((tx) => {
      tx.update(contacts)
        .set({ isSelf: false, updatedAt: now })
        .where(eq(contacts.isSelf, true))
        .run();
      tx.insert(contacts)
        .values({ ...rowData, ...nameFields, ...birthFields, name, id, isSelf: true })
        .run();
    });
    applyContactWrites(id, data, normalizedProvenance.tag, normalizedProvenance);
    recalcEnrichment(id);
    return getContactById(id)!;
  }

  db.transaction(() => {
    db.insert(contacts).values({ ...rowData, ...nameFields, ...birthFields, name, id }).run();
    applyContactWrites(id, data, normalizedProvenance.tag, normalizedProvenance);
  });
  recalcEnrichment(id);
  return getContactById(id)!;
}

export class ContactGoalStatusError extends Error {}

export function updateContact(
  id: string,
  data: ContactUpdateInput,
  channelSource = "api:update_contact",
): ContactDTO | undefined {
  if (data.relationshipGoal !== undefined || data.relationshipGoalStatus !== undefined) {
    return db.transaction(() => applyContactUpdate(id, data, channelSource), { behavior: "immediate" });
  }
  return applyContactUpdate(id, data, channelSource);
}

function applyContactUpdate(
  id: string,
  data: ContactUpdateInput,
  channelSource = "api:update_contact",
): ContactDTO | undefined {
  const existing = getContactById(id);
  if (!existing) return undefined;

  validateContactWrites(id, data);

  const rowUpdates = stripBirthFields(stripContactWriteExtras(data));
  const updates = { ...rowUpdates };
  if (updates.metadata !== undefined) {
    updates.metadata = keepFieldEvidence(existing.metadata, keepContactNotes(existing.metadata, updates.metadata));
  }

  if (data.firstName !== undefined || data.lastName !== undefined) {
    const fn = data.firstName ?? existing.firstName ?? "";
    const ln = data.lastName ?? existing.lastName ?? "";
    updates.name = [fn, ln].filter(Boolean).join(" ") || existing.name;
  }

  const now = Math.floor(Date.now() / 1000);

  if (data.relationshipGoal !== undefined || data.relationshipGoalStatus !== undefined) {
    // The stored status is that of the stored goal, so another goal starts from the beginning (#810).
    const isNewGoal = updates.relationshipGoal !== existing.relationshipGoal;
    if (updates.relationshipGoal && !updates.relationshipGoalStatus && (isNewGoal || !existing.relationshipGoalStatus)) {
      updates.relationshipGoalStatus = "not_started";
    }
    // The stamp records when the goal or its status last changed, so a write that sends the
    // values already stored leaves it alone. A goal-tactic dispatch owns the goal while the stamp
    // is the one it wrote (#623); its own run re-sending `in_progress` must not take that away.
    const nextGoal = updates.relationshipGoal !== undefined ? updates.relationshipGoal : existing.relationshipGoal;
    if (updates.relationshipGoal === null && updates.relationshipGoalStatus === undefined) {
      updates.relationshipGoalStatus = null;
    }
    const nextStatus =
      updates.relationshipGoalStatus !== undefined ? updates.relationshipGoalStatus : existing.relationshipGoalStatus;
    if (!nextGoal && nextStatus) {
      throw new ContactGoalStatusError("A relationship goal is required before setting its status.");
    }
    if (nextGoal !== existing.relationshipGoal || nextStatus !== existing.relationshipGoalStatus) {
      updates.relationshipGoalUpdatedAt = now;
    }
  }

  if (data.isSelf === true) {
    db.transaction(() => {
      db.update(contacts)
        .set({ isSelf: false, updatedAt: now })
        .where(eq(contacts.isSelf, true))
        .run();
      db.update(contacts)
        .set({ ...updates, isSelf: true, updatedAt: now })
        .where(eq(contacts.id, id))
        .run();
      applyContactWrites(id, data, channelSource);
    });
    recalcEnrichment(id);
    return getContactById(id);
  }

  db.transaction(() => {
    db.update(contacts)
      .set({ ...updates, updatedAt: now })
      .where(eq(contacts.id, id))
      .run();
    applyContactWrites(id, data, channelSource);
  });
  recalcEnrichment(id);
  return getContactById(id);
}

export function getOwnerContactId(): string | null {
  const rows = db
    .select({ id: contacts.id })
    .from(contacts)
    .where(eq(contacts.isSelf, true))
    .orderBy(contacts.createdAt)
    .all();
  return rows[0]?.id ?? null;
}

export function deleteContact(id: string): boolean {
  const existing = db.select().from(contacts).where(eq(contacts.id, id)).get();
  if (!existing) return false;

  db.transaction((tx) => {
    tx.update(contentItems)
      .set({ contactId: null })
      .where(eq(contentItems.contactId, id))
      .run();
    tx.delete(tasks).where(eq(tasks.relatedContactId, id)).run();
    tx.update(workflowSteps)
      .set({ contactId: null })
      .where(eq(workflowSteps.contactId, id))
      .run();
    // The contact's runbooks and runbook jobs go with it (ON DELETE CASCADE). An open job's run
    // would stay `running` for good, because nothing is left to end it.
    const now = Math.floor(Date.now() / 1000);
    tx.update(workflowRuns)
      .set({ status: "failed", errors: JSON.stringify(["The contact was deleted."]), completedAt: now, updatedAt: now })
      .where(
        and(
          inArray(
            workflowRuns.id,
            tx.select({ id: runbookJobs.workflowRunId }).from(runbookJobs).where(eq(runbookJobs.contactId, id)),
          ),
          inArray(workflowRuns.status, ["pending", "running", "paused"]),
        ),
      )
      .run();
    deleteEdgesTouchingContact(id);
    tx.delete(contacts).where(eq(contacts.id, id)).run();
  });

  return true;
}

export function countContacts(): number {
  const result = db.select({ value: count() }).from(contacts).get();
  return result?.value ?? 0;
}

export function countContactsWithEmail(): number {
  const result = db
    .select({ value: count() })
    .from(contactChannels)
    .where(
      and(
        eq(contactChannels.channelType, "email"),
        sql`EXISTS (
          SELECT 1 FROM contacts c
          WHERE c.id = ${contactChannels.contactId}
          AND json_extract(c.metadata, '$.archived') IS NOT 1
        )`,
      ),
    )
    .get();
  return result?.value ?? 0;
}

/** Marks the contact and removes its links, except a private connection with a person, in one transaction. */
export function archiveContact(
  id: string,
  reason: string,
  workflowRunId?: string,
): ContactDTO | undefined {
  return db.transaction(() => {
    const contact = getContactById(id);
    if (!contact) return undefined;

    const existing: Record<string, unknown> = JSON.parse(contact.metadata ?? "{}");
    const metadata = JSON.stringify({
      ...existing,
      archived: 1,
      archivedAt: Math.floor(Date.now() / 1000),
      archiveReason: reason,
      ...(workflowRunId ? { archiveWorkflowRunId: workflowRunId } : {}),
    });

    const updates: Partial<NewContact> = { metadata };
    if (contact.isSelf) {
      updates.isSelf = false;
    }

    const updated = updateContact(id, updates);
    if (updated) {
      deleteEdgesTouchingContact(id, { isArchiving: true });
    }

    return updated;
  }, { behavior: "immediate" });
}

export function restoreContact(id: string): ContactDTO | undefined {
  const contact = getContactById(id);
  if (!contact) return undefined;

  const existing: Record<string, unknown> = JSON.parse(contact.metadata ?? "{}");
  delete existing.archived;
  delete existing.archivedAt;
  delete existing.archiveReason;
  delete existing.archiveWorkflowRunId;
  // A merge tombstone also carries these. Leaving them behind would resurrect the
  // row as a live contact that `mergeContacts` still short-circuits on, so
  // detection would keep proposing a duplicate that can never be merged again.
  delete existing.mergedIntoContactId;
  delete existing.mergedAt;
  delete existing.mergeWorkflowRunId;
  const metadata = JSON.stringify(existing);

  const restored = updateContact(id, { metadata });
  // Archiving took the links away. Without a job, one that is here now can be the only record of an
  // employer. A start leaves such links alone, too.
  const job = db.select({ id: contactEmployments.id }).from(contactEmployments).where(eq(contactEmployments.contactId, id)).get();
  if (job && isContactArchived(contact.metadata)) projectWorksAtFromEmployments(id);
  return restored;
}

export function restoreContactsByWorkflowRun(workflowRunId: string): number {
  const rows = db
    .select()
    .from(contacts)
    .where(sql`json_extract(${contacts.metadata}, '$.archiveWorkflowRunId') = ${workflowRunId}`)
    .all();

  let restored = 0;
  for (const row of rows) {
    restoreContact(row.id);
    restored++;
  }
  return restored;
}

export function countContactsByCreatedWorkflowRun(runId: string): number {
  return (
    db
      .select({ value: count() })
      .from(contacts)
      .where(eq(contacts.createdWorkflowRunId, runId))
      .get()?.value ?? 0
  );
}

export function countArchivedContacts(): number {
  const result = db
    .select({ value: count() })
    .from(contacts)
    .where(sql`json_extract(${contacts.metadata}, '$.archived') = 1`)
    .get();
  return result?.value ?? 0;
}

export { recalcEnrichment, parseName };
