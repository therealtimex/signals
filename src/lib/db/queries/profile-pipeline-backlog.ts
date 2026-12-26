import { and, asc, count, eq, exists, inArray, not, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db/client";
import {
  contactIdentities,
  contactPersonas,
  contacts,
  contentItems,
  contentPosts,
  interactions,
  mediaAttachments,
} from "@/lib/db/schema";
import { isNotProposed } from "@/lib/db/queries/interaction-proposals";
import type { ContactIdentity } from "@/lib/db/types";
import { PERSONA_STALE_AFTER_SECONDS } from "@/lib/persona/staleness";
import { sampleIdList } from "@/lib/id-list-sample";
import { PROFILE_PIPELINE_MAX_BATCH } from "@/lib/workflows/pipeline/types";

export const AVATAR_ENRICH_RETRY_SECONDS = 30 * 24 * 60 * 60;

/**
 * How long a transiently-failed avatar sits out. The resolver's daily quota resets on roughly this
 * cadence, and without a cooldown a throttled batch is re-selected every run — the queue order is
 * deterministic, so head-of-line blocking starves every contact behind it.
 */
export const AVATAR_THROTTLE_COOLDOWN_SECONDS = 6 * 60 * 60;
export { PROFILE_PIPELINE_MAX_BATCH };

const DEFAULT_BATCH_SIZE = 20;

export type ProfilePipelineFilters = {
  platform?: string;
  maxEnrichmentScore?: number;
  needsAvatar?: boolean;
  needsPersona?: boolean;
  personaStale?: boolean;
};

export type ProfilePipelineRunInput = {
  batchSize?: number;
  contactIds?: string[];
  filters?: ProfilePipelineFilters;
  forcePersona?: boolean;
  scheduleDrain?: boolean;
  /** The number a person read before the press. A run that goes on until all are done takes no more. */
  maxContacts?: number;
};

export type ProfilePipelineRunPlan = {
  backlogTotal: number;
  batchSize: number;
  selectedContactIds: string[];
  filters: ProfilePipelineFilters;
  /** Within two groups: contacts that only wait for X come after all others. */
  orderBy: "enrichmentScore ASC, updatedAt ASC, id ASC";
  explicit: boolean;
};

export class ProfilePipelineValidationError extends Error {
  readonly code = "VALIDATION_ERROR" as const;

  constructor(
    message: string,
    readonly invalidContactIds: string[],
  ) {
    super(message);
    this.name = "ProfilePipelineValidationError";
  }
}

type ResolvedProfilePipelineFilters = {
  platform?: string;
  maxEnrichmentScore?: number;
  needsAvatar: boolean;
  needsPersona: boolean;
  personaStale: boolean;
};

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

export function resolveProfilePipelineFilters(
  filters?: ProfilePipelineFilters,
): ResolvedProfilePipelineFilters {
  return {
    platform: filters?.platform,
    maxEnrichmentScore: filters?.maxEnrichmentScore,
    needsAvatar: filters?.needsAvatar ?? true,
    needsPersona: filters?.needsPersona ?? true,
    personaStale: filters?.personaStale ?? false,
  };
}

function resolveBatchSize(batchSize?: number): number {
  if (batchSize == null || !Number.isFinite(batchSize) || batchSize <= 0) {
    return DEFAULT_BATCH_SIZE;
  }
  return Math.min(Math.max(1, Math.floor(batchSize)), PROFILE_PIPELINE_MAX_BATCH);
}

function universeConditions(): SQL[] {
  return [
    sql`json_extract(${contacts.metadata}, '$.archived') IS NOT 1`,
    eq(contacts.isSelf, false),
    sql`json_extract(${contacts.metadata}, '$.platformActor') IS NOT 1`,
  ];
}

function hasActiveIdentity(): SQL {
  return exists(
    db
      .select({ id: contactIdentities.id })
      .from(contactIdentities)
      .where(
        and(eq(contactIdentities.contactId, contacts.id), eq(contactIdentities.isActive, 1)),
      ),
  );
}

function hasAvatarMediaAttachment(): SQL {
  return exists(
    db
      .select({ id: mediaAttachments.id })
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.parentType, "contact"),
          eq(mediaAttachments.parentId, contacts.id),
          eq(mediaAttachments.role, "avatar"),
        ),
      ),
  );
}

/** A verified Gravatar is enough, unless an agent asked for a picture and none is stored yet. */
function hasNoSufficientGravatar(): SQL {
  return or(
    sql`json_extract(${contacts.metadata}, '$.avatarEnrich.gravatarVerifiedAt') IS NULL`,
    sql`json_extract(${contacts.metadata}, '$.avatarEnrich.autoRequested') IS NOT NULL`,
  )!;
}

function needsAvatarPredicate(now: number): SQL {
  const retryCutoff = now - AVATAR_ENRICH_RETRY_SECONDS;
  const throttleCutoff = now - AVATAR_THROTTLE_COOLDOWN_SECONDS;
  // A locally cached avatar is the only completion signal. A remote identity URL is *not* done:
  // it still has to be pulled local, or it breaks the moment the resolver throttles (#431).
  return and(
    hasActiveIdentity(),
    not(hasAvatarMediaAttachment()),
    hasNoSufficientGravatar(),
    or(
      sql`json_extract(${contacts.metadata}, '$.avatarEnrich.exhaustedAt') IS NULL`,
      sql`json_extract(${contacts.metadata}, '$.avatarEnrich.exhaustedAt') < ${retryCutoff}`,
    )!,
    or(
      sql`json_extract(${contacts.metadata}, '$.avatarEnrich.throttledAt') IS NULL`,
      sql`json_extract(${contacts.metadata}, '$.avatarEnrich.throttledAt') < ${throttleCutoff}`,
    )!,
  )!;
}

/**
 * X refused to say who this contact is, and its wait is over (#183). Its picture sources have a wait
 * of their own, `exhaustedAt`: X may be asked again long before they are.
 */
function xRetryPredicate(now: number): SQL {
  return and(
    hasActiveIdentity(),
    not(hasAvatarMediaAttachment()),
    sql`json_extract(${contacts.metadata}, '$.avatarEnrich.gravatarVerifiedAt') IS NULL`,
    sql`json_extract(${contacts.metadata}, '$.avatarEnrich.xProfileDueAt') <= ${now}`,
  )!;
}

function hasActivePersonaAnyScope(): SQL {
  return exists(
    db
      .select({ id: contactPersonas.id })
      .from(contactPersonas)
      .where(
        and(eq(contactPersonas.contactId, contacts.id), eq(contactPersonas.status, "active")),
      ),
  );
}

function hasEvidenceSufficiency(): SQL {
  return or(
    hasActiveIdentity(),
    exists(
      db
        .select({ id: contentItems.id })
        .from(contentItems)
        .innerJoin(contentPosts, eq(contentPosts.contentItemId, contentItems.id))
        .where(
          and(
            eq(contentItems.contactId, contacts.id),
            sql`${contentItems.contentType} NOT IN ('email', 'dm')`,
            sql`${contentPosts.publishedAt} IS NOT NULL`,
          ),
        ),
    )!,
    sql`(
      SELECT COUNT(*) FROM ${interactions}
      WHERE ${interactions.contactId} = ${contacts.id}
      AND ${interactions.scope} = 'shared'
      AND ${isNotProposed()}
    ) >= 3`,
  )!;
}

function needsPersonaPredicate(): SQL {
  return and(not(hasActivePersonaAnyScope()), hasEvidenceSufficiency())!;
}

function personaStalePredicate(now: number): SQL {
  const staleCutoff = now - PERSONA_STALE_AFTER_SECONDS;
  return exists(
    db
      .select({ id: contactPersonas.id })
      .from(contactPersonas)
      .where(
        and(
          eq(contactPersonas.contactId, contacts.id),
          eq(contactPersonas.status, "active"),
          eq(contactPersonas.scope, "shared"),
          sql`${contactPersonas.generatedAt} < ${staleCutoff}`,
        ),
      ),
  );
}

function platformFilter(platform: string): SQL {
  return exists(
    db
      .select({ id: contactIdentities.id })
      .from(contactIdentities)
      .where(
        and(
          eq(contactIdentities.contactId, contacts.id),
          eq(contactIdentities.isActive, 1),
          eq(contactIdentities.platform, platform as ContactIdentity["platform"]),
        ),
      ),
  );
}

function buildBacklogPredicate(resolved: ResolvedProfilePipelineFilters, now: number): SQL | undefined {
  const parts: SQL[] = [];
  if (resolved.needsAvatar) parts.push(needsAvatarPredicate(now));
  if (resolved.needsPersona) parts.push(needsPersonaPredicate());
  if (resolved.personaStale) parts.push(personaStalePredicate(now));
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0] : or(...parts)!;
}

/** Contacts that only wait for X are one part of the backlog, all others the other part (#183). */
type BacklogPart = "all" | "otherWork" | "onlyXRetry";

function buildPartPredicate(
  resolved: ResolvedProfilePipelineFilters,
  now: number,
  part: BacklogPart,
): SQL | undefined {
  const otherWork = buildBacklogPredicate(resolved, now);
  if (part === "otherWork") return otherWork;
  if (!resolved.needsAvatar) return part === "all" ? otherWork : undefined;
  const xRetry = xRetryPredicate(now);
  return part === "all" ? or(otherWork, xRetry) : and(xRetry, sql`(${otherWork}) IS NOT 1`);
}

function buildWhereClause(
  resolved: ResolvedProfilePipelineFilters,
  now: number,
  extra?: SQL[],
  part: BacklogPart = "all",
): SQL | undefined {
  const conditions: SQL[] = [...universeConditions()];
  const backlog = buildPartPredicate(resolved, now, part);
  if (!backlog) return undefined;
  conditions.push(backlog);
  if (resolved.platform) conditions.push(platformFilter(resolved.platform));
  if (resolved.maxEnrichmentScore != null) {
    conditions.push(sql`${contacts.enrichmentScore} <= ${resolved.maxEnrichmentScore}`);
  }
  if (extra?.length) conditions.push(...extra);
  return and(...conditions);
}

function isContactInUniverse(metadata: string | null, isSelf: boolean): boolean {
  if (isSelf) return false;
  const parsed = JSON.parse(metadata ?? "{}") as { archived?: number; platformActor?: number };
  return parsed.archived !== 1 && parsed.platformActor !== 1;
}

/** Whether the pipeline may still work on this contact: not deleted, archived or merged away. */
export function isProfilePipelineContact(contactId: string): boolean {
  const row = db
    .select({ metadata: contacts.metadata, isSelf: contacts.isSelf })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .get();
  return row !== undefined && isContactInUniverse(row.metadata, row.isSelf);
}

function validateExplicitContactIds(contactIds: string[]): string[] {
  const invalid: string[] = [];
  const validated: string[] = [];

  for (const contactId of contactIds) {
    const row = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
    if (!row || !isContactInUniverse(row.metadata, row.isSelf)) {
      invalid.push(contactId);
      continue;
    }
    validated.push(contactId);
  }

  if (invalid.length > 0) {
    // #660: the message names the first 20 and counts the rest.
    throw new ProfilePipelineValidationError(
      `Invalid contact ids: ${sampleIdList(invalid).text}`,
      invalid,
    );
  }

  return validated;
}

/**
 * The filters for contacts that a press has chosen already. Its own work raises their score, so the
 * score limit would drop those whose profile was found but whose picture or persona is missing.
 */
export function withoutScoreLimit(filters?: ProfilePipelineFilters): ProfilePipelineFilters {
  return { ...filters, maxEnrichmentScore: undefined };
}

export function countProfilePipelineBacklog(filters?: ProfilePipelineFilters): number {
  const resolved = resolveProfilePipelineFilters(filters);
  const whereClause = buildWhereClause(resolved, nowUnix());
  if (!whereClause) return 0;

  const result = db.select({ value: count() }).from(contacts).where(whereClause).get();
  return result?.value ?? 0;
}

/** Whether anybody is due for more than another request to X. Only that starts a next run by itself (#183). */
export function hasProfilePipelineWorkBesidesX(filters?: ProfilePipelineFilters): boolean {
  return listBacklogPart(resolveProfilePipelineFilters(filters), 1, nowUnix(), "otherWork").length > 0;
}

/** Those of `contactIds` that only wait for X. */
export function listContactsOnlyWaitingForX(contactIds: string[], filters?: ProfilePipelineFilters): string[] {
  if (contactIds.length === 0) return [];
  const whereClause = buildWhereClause(
    resolveProfilePipelineFilters(filters), nowUnix(), [inArray(contacts.id, contactIds)], "onlyXRetry",
  );
  if (!whereClause) return [];
  return db.select({ id: contacts.id }).from(contacts).where(whereClause).all().map((row) => row.id);
}

/** Count backlog matches restricted to a set of contact ids (explicit-mode remaining/cleared). */
export function countProfilePipelineBacklogAmong(
  contactIds: string[],
  filters?: ProfilePipelineFilters,
): number {
  if (contactIds.length === 0) return 0;
  const resolved = resolveProfilePipelineFilters(filters);
  const whereClause = buildWhereClause(resolved, nowUnix(), [inArray(contacts.id, contactIds)]);
  if (!whereClause) return 0;

  const result = db.select({ value: count() }).from(contacts).where(whereClause).get();
  return result?.value ?? 0;
}

function listBacklogPart(
  resolved: ResolvedProfilePipelineFilters,
  limit: number | undefined,
  now: number,
  part: BacklogPart,
): string[] {
  const whereClause = buildWhereClause(resolved, now, undefined, part);
  if (!whereClause) return [];
  // Who has waited longest for X goes first. By score, the same few would come due again every six
  // hours and take the places each time.
  const waitedLongest = part === "onlyXRetry"
    ? [sql`json_extract(${contacts.metadata}, '$.avatarEnrich.xProfileDueAt')`] : [];
  const query = db
    .select({ id: contacts.id })
    .from(contacts)
    .where(whereClause)
    .orderBy(...waitedLongest, asc(contacts.enrichmentScore), asc(contacts.updatedAt), asc(contacts.id));
  return (limit === undefined ? query.all() : query.limit(limit).all()).map((row) => row.id);
}

/** One place in this many is for contacts that only wait for X. */
const X_RETRY_SHARE = 4;

/**
 * Contacts that only wait for X get a quarter of the places, at least one, and the others the rest.
 * Contacts from an archive have the lowest scores: by score alone, a large archive that X keeps
 * refusing would come due again before the others had their turn; behind all others, it would never
 * have one while the others fill every batch. Places that one side does not need go to the other.
 *
 * They stand first in the batch: X is asked for the whole batch at its start, and a run that stops
 * at a persona it can't write would not reach them, so they would come due again without a wait.
 */
function selectBacklogContactIds(
  resolved: ResolvedProfilePipelineFilters,
  now: number,
  limit: number,
): string[] {
  const others = listBacklogPart(resolved, limit, now, "otherWork");
  const waiting = listBacklogPart(resolved, limit, now, "onlyXRetry");
  // A batch of one has no place to share: it goes to the others.
  const share = Math.min(Math.max(1, Math.floor(limit / X_RETRY_SHARE)), limit - 1);
  const taken = waiting.slice(0, Math.max(share, limit - others.length));
  return [...taken, ...others.slice(0, limit - taken.length)];
}

/**
 * The whole backlog for a run that works through all of it: contacts that only wait for X at the end.
 * Each contact has its turn anyway, and a refusal by X ends the run, so the others go before.
 */
export function listProfilePipelineBacklog(filters?: ProfilePipelineFilters): string[] {
  const resolved = resolveProfilePipelineFilters(filters);
  const now = nowUnix();
  return [...listBacklogPart(resolved, undefined, now, "otherWork"), ...listBacklogPart(resolved, undefined, now, "onlyXRetry")];
}

/** Below SQLite's limit of values in one statement. */
const BACKLOG_ID_PAGE = 500;

/** Those of `contactIds` that are still in the backlog, in the given order, up to `limit`. */
export function keepProfilePipelineBacklog(
  contactIds: readonly string[],
  filters?: ProfilePipelineFilters,
  limit = Number.POSITIVE_INFINITY,
): string[] {
  const resolved = resolveProfilePipelineFilters(filters);
  const now = nowUnix();
  const kept: string[] = [];
  for (let start = 0; start < contactIds.length && kept.length < limit; start += BACKLOG_ID_PAGE) {
    const page = contactIds.slice(start, start + BACKLOG_ID_PAGE);
    const whereClause = buildWhereClause(resolved, now, [inArray(contacts.id, page)]);
    if (!whereClause) return [];
    const open = new Set(
      db.select({ id: contacts.id }).from(contacts).where(whereClause).all().map((row) => row.id),
    );
    kept.push(...page.filter((contactId) => open.has(contactId)));
  }
  return kept.slice(0, limit);
}

export function planProfilePipelineRun(input?: ProfilePipelineRunInput): ProfilePipelineRunPlan {
  const resolved = resolveProfilePipelineFilters(input?.filters);
  const filters: ProfilePipelineFilters = {
    ...(resolved.platform ? { platform: resolved.platform } : {}),
    ...(resolved.maxEnrichmentScore != null
      ? { maxEnrichmentScore: resolved.maxEnrichmentScore }
      : {}),
    needsAvatar: resolved.needsAvatar,
    needsPersona: resolved.needsPersona,
    personaStale: resolved.personaStale,
  };

  if (input?.contactIds != null) {
    const validated = validateExplicitContactIds(input.contactIds);
    const batchSize = Math.min(validated.length, PROFILE_PIPELINE_MAX_BATCH);
    return {
      backlogTotal: input.contactIds.length,
      batchSize,
      selectedContactIds: validated.slice(0, PROFILE_PIPELINE_MAX_BATCH),
      filters,
      orderBy: "enrichmentScore ASC, updatedAt ASC, id ASC",
      explicit: true,
    };
  }

  const batchSize = resolveBatchSize(input?.batchSize);
  const backlogTotal = countProfilePipelineBacklog(filters);
  const selectedContactIds = selectBacklogContactIds(resolved, nowUnix(), batchSize);

  return {
    backlogTotal,
    batchSize,
    selectedContactIds,
    filters,
    orderBy: "enrichmentScore ASC, updatedAt ASC, id ASC",
    explicit: false,
  };
}

/**
 * The queue of a job that looks for pictures only. It does not ask X who somebody is, so contacts
 * that only wait for X are not in it: it could do nothing for them (#183).
 */
export function planAvatarSourceRun(limit: number): { contactIds: string[]; backlogTotal: number } {
  const whereClause = buildWhereClause(
    { needsAvatar: true, needsPersona: false, personaStale: false },
    nowUnix(),
    undefined,
    "otherWork",
  );
  const rows = db
    .select({ id: contacts.id })
    .from(contacts)
    .where(whereClause)
    .orderBy(asc(contacts.enrichmentScore), asc(contacts.updatedAt), asc(contacts.id))
    .limit(limit)
    .all();
  const total = db.select({ value: count() }).from(contacts).where(whereClause).get();
  return { contactIds: rows.map((row) => row.id), backlogTotal: total?.value ?? 0 };
}

/**
 * When the first contacts that only wait out a refusal are due again, earliest first (#739).
 *
 * Asks the backlog predicate itself what it will admit once every cooldown running now has ended,
 * so this never names a contact the planner would then leave out. The results are always after
 * `now`: a contact whose cooldown has ended is in the backlog already, not in this list.
 */
export function nextThrottledAvatarRetries(now: number, limit: number): number[] {
  // A contact without a findable picture can be refused too, when it was asked for by name. It is
  // due when both waits are over. The planner's cutoffs are strict, hence one second later.
  const retryAt = sql<number>`max(
    json_extract(${contacts.metadata}, '$.avatarEnrich.throttledAt') + ${AVATAR_THROTTLE_COOLDOWN_SECONDS},
    coalesce(json_extract(${contacts.metadata}, '$.avatarEnrich.exhaustedAt') + ${AVATAR_ENRICH_RETRY_SECONDS}, 0)
  ) + 1`;
  const whereClause = buildWhereClause(
    { needsAvatar: true, needsPersona: false, personaStale: false },
    now + AVATAR_THROTTLE_COOLDOWN_SECONDS + 1,
    [sql`${retryAt} > ${now}`],
    "otherWork",
  );
  return db
    .select({ at: retryAt })
    .from(contacts)
    .where(whereClause)
    .orderBy(retryAt)
    .limit(limit)
    .all()
    .map((row) => row.at);
}

export const PIPELINE_PLANNERS = {
  contact_profile: {
    countBacklog: countProfilePipelineBacklog,
    planRun: planProfilePipelineRun,
  },
} as const;
