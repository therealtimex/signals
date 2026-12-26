import { and, count, desc, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { snowballCandidates } from "@/lib/db/schema";
import type { SnowballCandidate } from "@/lib/db/types";
import { isExpiredLinkedInPhotoUrl } from "@/lib/platforms/linkedin/profile-photo-url";
import { readNetworkSnowballConfig } from "@/lib/workflows/network-snowball";
import type { SnowballCandidateFilter } from "@/lib/workflows/snowball-candidate-filter";
import {
  countOpenCandidates,
  isUnfinishedCheckReason,
  UNFINISHED_CHECK_REASONS,
} from "@/lib/workflows/snowball-check-reasons";
import type { ObservedProfilePicture } from "@/lib/workflows/snowball-identity-evidence";

export type SnowballCandidateStatus = SnowballCandidate["status"];

/** `identity_unverified` counts every open row, `unfinished` those of them nobody could check. */
export type SnowballCandidateStats = Record<SnowballCandidateStatus, number> & {
  unfinished: number;
};

export type SnowballCandidateView = Omit<
  SnowballCandidate,
  "failureDetails" | "failureHistory"
> & {
  failureDetails: Record<string, unknown>;
  failureHistory: SnowballCandidateFailureEvent[];
  /** False when the last check could not finish, so it says nothing about the person. */
  checkFinished: boolean;
};

type SnowballCandidateFailureEvent = {
  reason: string;
  message: string;
  details: Record<string, unknown>;
  at: number;
};

type SnowballRunContext = {
  id: string;
  templateId: string | null;
  config: string | null;
};

const MAX_FAILURE_HISTORY = 20;

function parseJsonObject(value: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function parseFailureHistory(value: string | null | undefined): SnowballCandidateFailureEvent[] {
  try {
    const parsed = JSON.parse(value ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((event): event is SnowballCandidateFailureEvent =>
      Boolean(
        event &&
        typeof event === "object" &&
        typeof event.reason === "string" &&
        typeof event.message === "string" &&
        typeof event.at === "number",
      ),
    );
  } catch {
    return [];
  }
}

export function normalizeSnowballCandidateText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function normalizeSnowballCandidateProfile(rawUrl: string): {
  profileUrl: string;
  profileKey: string;
} | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const hostname = url.hostname.toLocaleLowerCase("en-US").replace(/^www\./, "");
    const linkedInProfile = hostname === "linkedin.com" && /^\/in\/[^/]+\/?$/i.test(url.pathname);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    if (linkedInProfile) {
      const slug = pathname.split("/")[2];
      return {
        profileUrl: `https://www.linkedin.com/in/${slug}/`,
        profileKey: `linkedin.com/in/${slug.toLocaleLowerCase("en-US")}`,
      };
    }
    url.hash = "";
    url.search = "";
    url.hostname = hostname;
    url.pathname = pathname;
    return {
      profileUrl: url.toString(),
      profileKey: `${hostname}${pathname}`.toLocaleLowerCase("en-US"),
    };
  } catch {
    return null;
  }
}

/** Where `failure_details` keeps the picture. It serves promotion only, so views leave it out. */
const OBSERVED_PICTURE_KEY = "observedPicture";

function readObservedPicture(candidate: SnowballCandidate): ObservedProfilePicture | null {
  const picture = parseJsonObject(candidate.failureDetails)[OBSERVED_PICTURE_KEY];
  if (!picture || typeof picture !== "object") return null;
  const { url, profileUrl } = picture as Partial<ObservedProfilePicture>;
  return typeof url === "string" && typeof profileUrl === "string" ? { url, profileUrl } : null;
}

/**
 * The picture saved with a quarantined person, for a promotion to `profileKey` (#757). Only when
 * that is the profile the person was quarantined with and the one the picture was read from, and
 * while the address still works.
 */
export function savedPictureForPromotion(
  candidate: SnowballCandidate,
  profileKey: string,
  now: number,
): string | null {
  const picture = readObservedPicture(candidate);
  if (!picture || candidate.profileKey !== profileKey) return null;
  if (normalizeSnowballCandidateProfile(picture.profileUrl)?.profileKey !== profileKey) return null;
  return isExpiredLinkedInPhotoUrl(picture.url, now) ? null : picture.url;
}

export function serializeSnowballCandidate(candidate: SnowballCandidate): SnowballCandidateView {
  const { [OBSERVED_PICTURE_KEY]: _picture, ...failureDetails } =
    parseJsonObject(candidate.failureDetails);
  return {
    ...candidate,
    failureDetails,
    failureHistory: parseFailureHistory(candidate.failureHistory),
    checkFinished: !isUnfinishedCheckReason(candidate.failureReason),
  };
}

/**
 * Saves a candidate that a paused run didn't open. It has no attempt, and a row that is there
 * already keeps what its last check found.
 */
export function recordUnopenedSnowballCandidate(
  input: Omit<Parameters<typeof recordSnowballCandidateFailure>[0], "message" | "observedPicture">,
): SnowballCandidateView | null {
  return recordSnowballCandidateFailure({
    ...input,
    message:
      "LinkedIn answered for several profiles in a row that there is no such page, so Signals paused the checks of this run and didn't open this one.",
    opened: false,
  });
}

export function recordSnowballCandidateFailure(input: {
  run: SnowballRunContext;
  candidateName: string;
  candidateCompany?: string | null;
  candidateTitle?: string | null;
  profileUrl: string;
  reason: string;
  message: string;
  details?: Record<string, unknown>;
  /** Null: the profile page had no usable picture. Undefined: the page wasn't read this time. */
  observedPicture?: ObservedProfilePicture | null;
  /** False when no check was made. */
  opened?: boolean;
  now?: number;
}): SnowballCandidateView | null {
  const profile = normalizeSnowballCandidateProfile(input.profileUrl);
  const proposedName = input.candidateName.trim();
  if (!profile || !proposedName) return null;

  const now = input.now ?? Math.floor(Date.now() / 1_000);
  const runConfig = readNetworkSnowballConfig(parseJsonObject(input.run.config));
  const details = input.details ?? {};
  const failure: SnowballCandidateFailureEvent = {
    reason: input.reason,
    message: input.message,
    details,
    at: now,
  };
  const existing = db.select().from(snowballCandidates).where(and(
    eq(snowballCandidates.workflowRunId, input.run.id),
    eq(snowballCandidates.platform, "linkedin"),
    eq(snowballCandidates.profileKey, profile.profileKey),
  )).get();
  const opened = input.opened !== false;
  if (existing && !opened) return serializeSnowballCandidate(existing);

  // A failure that never reached the profile page says nothing about the picture saved earlier.
  const picture = input.observedPicture === undefined && existing
    ? readObservedPicture(existing)
    : input.observedPicture;
  const failureDetails = JSON.stringify(
    picture ? { ...details, [OBSERVED_PICTURE_KEY]: picture } : details,
  );

  if (existing) {
    const history = [...parseFailureHistory(existing.failureHistory), failure]
      .slice(-MAX_FAILURE_HISTORY);
    db.update(snowballCandidates).set({
      profileUrl: profile.profileUrl,
      proposedName,
      proposedNameKey: normalizeSnowballCandidateText(proposedName),
      proposedCompany: input.candidateCompany?.trim() || null,
      proposedTitle: input.candidateTitle?.trim() || null,
      failureReason: input.reason,
      failureMessage: input.message,
      failureDetails,
      failureHistory: JSON.stringify(history),
      attemptCount: existing.attemptCount + 1,
      lastAttemptAt: now,
      ...(existing.status === "promoted" ? {} : { status: "identity_unverified" as const }),
      updatedAt: now,
    }).where(eq(snowballCandidates.id, existing.id)).run();
    return serializeSnowballCandidate(
      db.select().from(snowballCandidates).where(eq(snowballCandidates.id, existing.id)).get()!,
    );
  }

  const id = nanoid();
  db.insert(snowballCandidates).values({
    id,
    workflowRunId: input.run.id,
    templateId: input.run.templateId,
    platform: "linkedin",
    ...profile,
    proposedName,
    proposedNameKey: normalizeSnowballCandidateText(proposedName),
    proposedCompany: input.candidateCompany?.trim() || null,
    proposedTitle: input.candidateTitle?.trim() || null,
    seedType: runConfig.seedType,
    seedValue: runConfig.seedValue || null,
    status: "identity_unverified",
    failureReason: input.reason,
    failureMessage: input.message,
    failureDetails,
    failureHistory: JSON.stringify(opened ? [failure] : []),
    attemptCount: opened ? 1 : 0,
    lastAttemptAt: now,
    createdAt: now,
    updatedAt: now,
  }).run();
  return serializeSnowballCandidate(
    db.select().from(snowballCandidates).where(eq(snowballCandidates.id, id)).get()!,
  );
}

/** Only after these did a check read the profile page that it compares. */
export const PAGE_READ_REASONS = ["profile_name_mismatch", "profile_corroboration_missing"];

/**
 * What LinkedIn has called unavailable in this run, in streaks. A streak lasts from one profile page
 * that a check could read (`attestedAt` has the ones that matched) to the next. One profile asked
 * again counts once. Failures that say nothing about LinkedIn's answer, such as a lost browser,
 * neither count nor end a streak. Times are whole seconds: when a page was read in the same second,
 * the page counts, and the unavailable profile belongs to no streak.
 */
export function readUnavailableStreaks(
  workflowRunId: string,
  attestedAt: number[],
): {
  /** Different unavailable profiles since the last page read. */
  current: number;
  /** The most there were in any streak of this run. */
  longest: number;
  /** Whether a candidate was already saved unopened because the run had stopped. */
  heldBack: boolean;
} {
  const rows = db.select({
    history: snowballCandidates.failureHistory,
    reason: snowballCandidates.failureReason,
  })
    .from(snowballCandidates)
    .where(eq(snowballCandidates.workflowRunId, workflowRunId))
    .all();
  const readAt = new Set(attestedAt);
  const unavailable: Array<{ profile: number; at: number }> = [];
  for (const [profile, { history }] of rows.entries()) {
    for (const { reason, at } of parseFailureHistory(history)) {
      if (PAGE_READ_REASONS.includes(reason)) readAt.add(at);
      else if (reason === "profile_unavailable") unavailable.push({ profile, at });
    }
  }
  const pagesRead = [...readAt].sort((a, b) => a - b);
  unavailable.sort((a, b) => a.at - b.at);

  let streak = new Set<number>();
  let longest = 0;
  let nextPage = 0;
  for (const { profile, at } of unavailable) {
    if (readAt.has(at)) continue;
    while (pagesRead[nextPage] < at) {
      nextPage += 1;
      streak = new Set();
    }
    streak.add(profile);
    longest = Math.max(longest, streak.size);
  }
  return {
    // A page read after the last unavailable profile ended the streak.
    current: nextPage < pagesRead.length ? 0 : streak.size,
    longest,
    heldBack: rows.some(({ reason }) => reason === "check_paused"),
  };
}

function snowballCandidateConditions(filter: SnowballCandidateFilter) {
  const search = filter.search?.trim();
  return and(
    filter.workflowRunId
      ? eq(snowballCandidates.workflowRunId, filter.workflowRunId)
      : undefined,
    filter.status ? eq(snowballCandidates.status, filter.status) : undefined,
    filter.checkFinished === undefined
      ? undefined
      : filter.checkFinished
        ? notInArray(snowballCandidates.failureReason, [...UNFINISHED_CHECK_REASONS])
        : inArray(snowballCandidates.failureReason, [...UNFINISHED_CHECK_REASONS]),
    filter.failureReason
      ? eq(snowballCandidates.failureReason, filter.failureReason)
      : undefined,
    search
      ? or(
          sql`instr(lower(${snowballCandidates.proposedName}), lower(${search})) > 0`,
          sql`instr(lower(coalesce(${snowballCandidates.proposedCompany}, '')), lower(${search})) > 0`,
          sql`instr(lower(coalesce(${snowballCandidates.proposedTitle}, '')), lower(${search})) > 0`,
          sql`instr(lower(coalesce(${snowballCandidates.seedValue}, '')), lower(${search})) > 0`,
        )
      : undefined,
  );
}

// A bulk action gives all its rows the same updated_at, so pages need a second, fixed order.
const NEWEST_FIRST = [desc(snowballCandidates.updatedAt), sql`${snowballCandidates}.rowid desc`];

export function listSnowballCandidates(options: SnowballCandidateFilter & {
  page?: number;
  pageSize?: number;
} = {}): { data: SnowballCandidateView[]; total: number } {
  const where = snowballCandidateConditions(options);
  const page = options.page ?? 1;
  const pageSize = options.pageSize ?? 50;
  const total = db.select({ value: count() }).from(snowballCandidates).where(where).get()?.value ?? 0;
  const data = db.select().from(snowballCandidates)
    .where(where)
    .orderBy(...NEWEST_FIRST)
    .limit(pageSize)
    .offset((page - 1) * pageSize)
    .all()
    .map(serializeSnowballCandidate);
  return { data, total };
}

/** Changes whenever a check, a person or an agent changes the row. */
export function snowballCandidateVersion(
  candidate: Pick<SnowballCandidate, "status" | "updatedAt" | "attemptCount">,
): string {
  return `${candidate.status}:${candidate.updatedAt}:${candidate.attemptCount}`;
}

export type SnowballCandidateRef = {
  id: string;
  status: SnowballCandidateStatus;
  version: string;
};

/** Every row the filter matches, except promoted ones: those can't be changed from quarantine. */
export function listSelectableSnowballCandidates(
  filter: SnowballCandidateFilter,
): SnowballCandidateRef[] {
  return db.select({
    id: snowballCandidates.id,
    status: snowballCandidates.status,
    updatedAt: snowballCandidates.updatedAt,
    attemptCount: snowballCandidates.attemptCount,
  }).from(snowballCandidates)
    .where(and(snowballCandidateConditions(filter), ne(snowballCandidates.status, "promoted")))
    .orderBy(...NEWEST_FIRST)
    .all()
    .map((row) => ({ id: row.id, status: row.status, version: snowballCandidateVersion(row) }));
}

export function countSelectableSnowballCandidates(filter: SnowballCandidateFilter): number {
  return db.select({ value: count() }).from(snowballCandidates)
    .where(and(snowballCandidateConditions(filter), ne(snowballCandidates.status, "promoted")))
    .get()?.value ?? 0;
}

export function getSnowballCandidate(id: string): SnowballCandidateView | undefined {
  const candidate = db.select().from(snowballCandidates)
    .where(eq(snowballCandidates.id, id))
    .get();
  return candidate ? serializeSnowballCandidate(candidate) : undefined;
}

export function getSnowballCandidateStats(): SnowballCandidateStats {
  const stats: SnowballCandidateStats = {
    identity_unverified: 0,
    promoted: 0,
    dismissed: 0,
    unfinished: 0,
  };
  for (const row of db.select({
    status: snowballCandidates.status,
    reason: snowballCandidates.failureReason,
    value: count(),
  }).from(snowballCandidates)
    .groupBy(snowballCandidates.status, snowballCandidates.failureReason)
    .all()) {
    stats[row.status] += row.value;
    if (row.status === "identity_unverified" && isUnfinishedCheckReason(row.reason)) {
      stats.unfinished += row.value;
    }
  }
  return stats;
}

export type SnowballCandidateReasonCount = { reason: string; count: number };

/** Rows per failure reason under the other filters: the number you get when you pick that reason. */
export function countSnowballCandidateFailureReasons(
  filter: Omit<SnowballCandidateFilter, "failureReason"> = {},
): SnowballCandidateReasonCount[] {
  return db.select({ reason: snowballCandidates.failureReason, count: count() })
    .from(snowballCandidates)
    .where(snowballCandidateConditions({ ...filter, failureReason: undefined }))
    .groupBy(snowballCandidates.failureReason)
    .orderBy(snowballCandidates.failureReason)
    .all();
}

export class SnowballCandidateTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnowballCandidateTransitionError";
  }
}

export function updateSnowballCandidateReviewStatus(
  id: string,
  status: Extract<SnowballCandidateStatus, "identity_unverified" | "dismissed">,
  now = Math.floor(Date.now() / 1_000),
): SnowballCandidateView | undefined {
  const candidate = db.select().from(snowballCandidates)
    .where(eq(snowballCandidates.id, id))
    .get();
  if (!candidate) return undefined;
  if (candidate.status === "promoted") {
    throw new SnowballCandidateTransitionError(
      "Promoted candidates are canonical CRM records and cannot be dismissed from quarantine.",
    );
  }
  db.update(snowballCandidates).set({ status, updatedAt: now })
    .where(eq(snowballCandidates.id, id))
    .run();
  return getSnowballCandidate(id);
}

function applySnowballCandidatePromotion(
  id: string,
  input: {
    contactId: string;
    identityId: string;
    orgId?: string | null;
    now: number;
  },
): void {
  db.update(snowballCandidates).set({
    status: "promoted",
    promotedContactId: input.contactId,
    promotedIdentityId: input.identityId,
    promotedOrgId: input.orgId ?? null,
    promotedAt: input.now,
    updatedAt: input.now,
  }).where(and(
    eq(snowballCandidates.id, id),
    eq(snowballCandidates.status, "identity_unverified"),
  )).run();
}

export function markSnowballCandidatePromoted(
  id: string,
  input: {
    contactId: string;
    identityId: string;
    orgId?: string | null;
    now?: number;
  },
): SnowballCandidateView | undefined {
  const candidate = db.select().from(snowballCandidates)
    .where(eq(snowballCandidates.id, id))
    .get();
  if (!candidate) return undefined;
  if (candidate.status === "promoted") {
    return serializeSnowballCandidate(candidate);
  }
  if (candidate.status !== "identity_unverified") {
    throw new SnowballCandidateTransitionError(
      "Only unverified candidates can be promoted from quarantine.",
    );
  }
  applySnowballCandidatePromotion(id, {
    ...input,
    now: input.now ?? Math.floor(Date.now() / 1_000),
  });
  return getSnowballCandidate(id);
}

/** The open rows that a promotion to one of these profiles closes. */
export function listOpenSnowballCandidatesByProfile(
  profileKeys: string[],
): Array<{ id: string; name: string; profileKey: string }> {
  return db.select({
    id: snowballCandidates.id,
    name: snowballCandidates.proposedName,
    profileKey: snowballCandidates.profileKey,
  }).from(snowballCandidates)
    .where(and(
      eq(snowballCandidates.platform, "linkedin"),
      inArray(snowballCandidates.profileKey, profileKeys),
      eq(snowballCandidates.status, "identity_unverified"),
    ))
    .orderBy(...NEWEST_FIRST)
    .all();
}

export function markUnverifiedSnowballCandidatesPromotedByProfile(input: {
  profileUrl: string;
  contactId: string;
  identityId: string;
  orgId?: string | null;
  now?: number;
}): string[] {
  const profile = normalizeSnowballCandidateProfile(input.profileUrl);
  if (!profile) return [];
  const matches = listOpenSnowballCandidatesByProfile([profile.profileKey]);
  if (matches.length === 0) return [];
  const now = input.now ?? Math.floor(Date.now() / 1_000);
  for (const candidate of matches) {
    applySnowballCandidatePromotion(candidate.id, {
      contactId: input.contactId,
      identityId: input.identityId,
      orgId: input.orgId,
      now,
    });
  }
  return matches.map((candidate) => candidate.id);
}

export function summarizeSnowballCandidates(workflowRunId: string): {
  total: number;
  /** Every open row, whether its check finished or not. */
  awaitingVerification: number;
  /** Those of them nobody could check. */
  checkUnfinished: number;
  promoted: number;
  dismissed: number;
} {
  const candidates = listSnowballCandidates({ workflowRunId, pageSize: 500 }).data;
  const { awaiting, unfinished } = countOpenCandidates(candidates);
  return {
    total: candidates.length,
    awaitingVerification: awaiting + unfinished,
    checkUnfinished: unfinished,
    promoted: candidates.filter((candidate) => candidate.status === "promoted").length,
    dismissed: candidates.filter((candidate) => candidate.status === "dismissed").length,
  };
}

export function markMatchingSnowballCandidatesPromoted(input: {
  profileUrl: string;
  candidateName: string;
  candidateCompany?: string | null;
  candidateTitle?: string | null;
  contactId: string;
  identityId: string;
  orgId?: string | null;
  now?: number;
}): string[] {
  const profile = normalizeSnowballCandidateProfile(input.profileUrl);
  if (!profile) return [];
  const nameKey = normalizeSnowballCandidateText(input.candidateName);
  const companyKey = normalizeSnowballCandidateText(input.candidateCompany ?? "");
  const titleKey = normalizeSnowballCandidateText(input.candidateTitle ?? "");
  const matches = db.select().from(snowballCandidates).where(and(
    eq(snowballCandidates.platform, "linkedin"),
    eq(snowballCandidates.profileKey, profile.profileKey),
    eq(snowballCandidates.proposedNameKey, nameKey),
    eq(snowballCandidates.status, "identity_unverified"),
  )).all().filter((candidate) => {
    const candidateCompanyKey = normalizeSnowballCandidateText(candidate.proposedCompany ?? "");
    const candidateTitleKey = normalizeSnowballCandidateText(candidate.proposedTitle ?? "");
    return (!candidateCompanyKey || candidateCompanyKey === companyKey) &&
      (!candidateTitleKey || candidateTitleKey === titleKey);
  });
  if (matches.length === 0) return [];
  const now = input.now ?? Math.floor(Date.now() / 1_000);
  for (const candidate of matches) {
    db.update(snowballCandidates).set({
      status: "promoted",
      promotedContactId: input.contactId,
      promotedIdentityId: input.identityId,
      promotedOrgId: input.orgId ?? null,
      promotedAt: now,
      updatedAt: now,
    }).where(eq(snowballCandidates.id, candidate.id)).run();
  }
  return matches.map((candidate) => candidate.id);
}
