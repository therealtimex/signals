import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { snowballCandidates } from "@/lib/db/schema";
import type { SnowballCandidate } from "@/lib/db/types";
import { isExpiredLinkedInPhotoUrl } from "@/lib/platforms/linkedin/profile-photo-url";
import { readNetworkSnowballConfig } from "@/lib/workflows/network-snowball";
import type { SnowballCandidateFilter } from "@/lib/workflows/snowball-candidate-filter";
import {
  readSnowballCards,
  readSnowballCardsOf,
  type SnowballCard,
} from "@/lib/workflows/snowball-candidate-cards";
import { isUnfinishedCheckReason } from "@/lib/workflows/snowball-check-reasons";
import type { ObservedProfilePicture } from "@/lib/workflows/snowball-identity-evidence";
import { pageOffset } from "@/lib/pagination";

export type SnowballCandidateStatus = SnowballCandidate["status"];

/**
 * `identity_unverified` counts every open card, `unfinished` those of them nobody could check.
 * `known` counts the undecided ones that are on a contact in use.
 */
export type SnowballCandidateStats = Record<SnowballCandidateStatus | "known" | "unfinished", number>;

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
      // A promoted row keeps the address that a person confirmed.
      profileUrl: existing.status === "promoted" ? existing.profileUrl : profile.profileUrl,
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
      // Of a dismissed row this stays the time of the decision, which the check doesn't change.
      updatedAt: existing.status === "dismissed" ? existing.updatedAt : now,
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
} {
  const rows = db.select({ history: snowballCandidates.failureHistory })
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
  };
}

// A bulk action gives all its rows the same updated_at, so pages need a second, fixed order.
const NEWEST_FIRST = [desc(snowballCandidates.updatedAt), sql`${snowballCandidates}.rowid desc`];

/** The rows as the runs wrote them. A profile that several runs found has several. */
export function listSnowballCandidates(options: {
  workflowRunId?: string;
  status?: SnowballCandidateStatus;
  page?: number;
  pageSize?: number;
} = {}): { data: SnowballCandidateView[]; total: number } {
  const where = and(
    options.workflowRunId ? eq(snowballCandidates.workflowRunId, options.workflowRunId) : undefined,
    options.status ? eq(snowballCandidates.status, options.status) : undefined,
  );
  const page = options.page ?? 1;
  const pageSize = options.pageSize ?? 50;
  const total = db.select({ value: count() }).from(snowballCandidates).where(where).get()?.value ?? 0;
  const data = db.select().from(snowballCandidates)
    .where(where)
    .orderBy(...NEWEST_FIRST)
    .limit(pageSize)
    .offset(pageOffset(page, pageSize))
    .all()
    .map(serializeSnowballCandidate);
  return { data, total };
}

/** The rows of a run, each with how its person stands now: a decision may have come from another run. */
export type SnowballRunCandidate = SnowballCandidateView & {
  person: Pick<SnowballCard, "status" | "checkFinished" | "contact">;
};

export function listRunSnowballCandidates(workflowRunId: string, pageSize: number): SnowballRunCandidate[] {
  const { data } = listSnowballCandidates({ workflowRunId, pageSize });
  const cards = readSnowballCardsOf(data.map(({ id }) => id));
  return data.map((row) => {
    const { status, checkFinished, contact } = cards.get(row.id)!;
    // A promoted row can stand beside open ones of somebody else, or of the same person after the contact was archived.
    return row.status === "promoted"
      ? { ...row, person: { status: "promoted", checkFinished, contact: null } }
      : { ...row, person: { status, checkFinished, contact } };
  });
}

/** The status a card has in the filters, where `known` stands beside the stored ones. */
function cardFilterStatus({ status }: SnowballCard): SnowballCandidateStatus | "known" {
  return status === "open" ? "identity_unverified" : status;
}

function matchesFilter(card: SnowballCard, filter: SnowballCandidateFilter): boolean {
  const search = filter.search?.trim().toLowerCase();
  const { shown } = card;
  return (!filter.workflowRunId || card.rows.some((row) => row.workflowRunId === filter.workflowRunId))
    && (!filter.status || cardFilterStatus(card) === filter.status)
    && (filter.checkFinished === undefined || card.checkFinished === filter.checkFinished)
    && (!filter.failureReason || shown.failureReason === filter.failureReason)
    // What any run found, so that a person is found under each name, company and seed.
    && (!search || card.rows.some((row) =>
      [row.proposedName, row.proposedCompany, row.proposedTitle, row.seedValue]
        .some((text) => text?.toLowerCase().includes(search))));
}

/** One LinkedIn profile as a person decides it. `id` and what was found are those of the shown row. */
export type SnowballCardView = SnowballCandidateView & {
  /** Null while no contact in use has the profile, and for a card that is decided. */
  knownContact: SnowballCard["contact"];
  foundAgainAt: number | null;
  /** The runs that found the profile, the newest first. */
  foundInRuns: Array<{ workflowRunId: string; at: number }>;
  version: string;
};

/** A profile that several runs found is one card. */
export function listSnowballCards(
  options: SnowballCandidateFilter & { page?: number; pageSize?: number } = {},
  cards = readSnowballCards(),
): { data: SnowballCardView[]; total: number } {
  const matching = cards.filter((card) => matchesFilter(card, options));
  const pageSize = options.pageSize ?? 50;
  const offset = pageOffset(options.page ?? 1, pageSize);
  const onPage = matching.slice(offset, offset + pageSize);
  const rows = new Map(
    db.select().from(snowballCandidates)
      .where(inArray(snowballCandidates.id, onPage.flatMap((card) => card.rows.map(({ id }) => id))))
      .all()
      .map((row) => [row.id, row]),
  );
  return {
    total: matching.length,
    data: onPage.flatMap((card): SnowballCardView[] => {
      const shown = rows.get(card.shown.id);
      if (!shown) return [];
      const status = cardFilterStatus(card);
      return [{
        ...serializeSnowballCandidate(shown),
        status: status === "known" ? "identity_unverified" : status,
        proposedCompany: card.company,
        proposedTitle: card.title,
        lastAttemptAt: card.rows[0].lastAttemptAt,
        attemptCount: card.rows.reduce((sum, { attemptCount }) => sum + attemptCount, 0),
        failureHistory: card.rows
          .flatMap(({ id }) => parseFailureHistory(rows.get(id)?.failureHistory))
          .sort((a, b) => a.at - b.at)
          .slice(-MAX_FAILURE_HISTORY),
        knownContact: card.contact,
        foundAgainAt: card.foundAgainAt,
        foundInRuns: card.rows.map(({ workflowRunId, lastAttemptAt }) => ({ workflowRunId, at: lastAttemptAt })),
        version: card.version,
      }];
    }),
  };
}

export type SnowballCandidateRef = {
  id: string;
  status: SnowballCandidateStatus;
  version: string;
};

/** Every card the filter matches, except promoted ones: those can't be changed from quarantine. */
export function listSelectableSnowballCandidates(
  filter: SnowballCandidateFilter,
  cards = readSnowballCards(),
): SnowballCandidateRef[] {
  return cards.flatMap((card) => {
    const status = cardFilterStatus(card);
    return status === "promoted" || !matchesFilter(card, filter)
      ? []
      : [{ id: card.shown.id, status: status === "known" ? "identity_unverified" as const : status, version: card.version }];
  });
}

export function getSnowballCandidate(id: string): SnowballCandidateView | undefined {
  const candidate = db.select().from(snowballCandidates)
    .where(eq(snowballCandidates.id, id))
    .get();
  return candidate ? serializeSnowballCandidate(candidate) : undefined;
}

/** Cards, not rows. */
export function getSnowballCandidateStats(cards = readSnowballCards()): SnowballCandidateStats {
  const stats: SnowballCandidateStats = {
    identity_unverified: 0,
    promoted: 0,
    dismissed: 0,
    known: 0,
    unfinished: 0,
  };
  for (const card of cards) {
    stats[cardFilterStatus(card)] += 1;
    if (card.status === "open" && !card.checkFinished) stats.unfinished += 1;
  }
  return stats;
}

export type SnowballCandidateReasonCount = { reason: string; count: number };

/** Cards per failure reason under the other filters: the number you get when you pick that reason. */
export function countSnowballCandidateFailureReasons(
  filter: Omit<SnowballCandidateFilter, "failureReason"> = {},
  cards = readSnowballCards(),
): SnowballCandidateReasonCount[] {
  const counts = new Map<string, number>();
  for (const card of cards) {
    if (!matchesFilter(card, { ...filter, failureReason: undefined })) continue;
    counts.set(card.shown.failureReason, (counts.get(card.shown.failureReason) ?? 0) + 1);
  }
  return [...counts].map(([reason, value]) => ({ reason, count: value }))
    .sort((a, b) => a.reason < b.reason ? -1 : 1);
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
  setProfileStatus([id], status, now);
  return getSnowballCandidate(id);
}

/**
 * Dismisses or reopens the profiles of these rows, which counts for the rows of every run that found
 * them. Promoted rows stay. Returns the rows it changed, by the ID of each row that was asked for.
 */
export function setProfileStatus(
  ids: string[],
  status: Extract<SnowballCandidateStatus, "identity_unverified" | "dismissed">,
  now: number,
): Map<string, string[]> {
  const from = status === "dismissed" ? "identity_unverified" : "dismissed";
  const cards = readSnowballCardsOf(ids);
  const changed = new Map(ids.map((id) => [
    id,
    (cards.get(id)?.rows ?? []).flatMap((row) => row.status === from ? [row.id] : []),
  ]));
  db.update(snowballCandidates).set({ status, updatedAt: now })
    .where(and(
      inArray(snowballCandidates.id, [...new Set([...changed.values()].flat())]),
      eq(snowballCandidates.status, from),
    ))
    .run();
  return changed;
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

/**
 * Closes the open rows of the profile that a person confirmed and of the card they promoted, whichever
 * runs wrote them. When the person corrected the address, the old one can belong to somebody else: then
 * only rows with the confirmed name and no other company go along. They normally get the confirmed
 * address, so that the person has one card.
 */
export function markUnverifiedSnowballCandidatesPromotedByProfile(input: {
  profile: { profileUrl: string; profileKey: string };
  /** The profile of the card before the promotion. */
  cardProfileKey: string;
  /** Whether that is another profile, not only another address of the same one. */
  corrected: boolean;
  name: string;
  company: string | null;
  contactId: string;
  identityId: string;
  orgId?: string | null;
  now: number;
}): void {
  const { profileKey, profileUrl } = input.profile;
  const companyKey = normalizeSnowballCandidateText(input.company ?? "");
  const rows = db.select().from(snowballCandidates).where(and(
    eq(snowballCandidates.platform, "linkedin"),
    inArray(snowballCandidates.profileKey, [profileKey, input.cardProfileKey]),
    eq(snowballCandidates.status, "identity_unverified"),
  )).all().filter((row) => row.profileKey === profileKey || !input.corrected ||
    (row.proposedNameKey === normalizeSnowballCandidateText(input.name) &&
      ["", companyKey].includes(normalizeSnowballCandidateText(row.proposedCompany ?? ""))));
  for (const row of rows) {
    applySnowballCandidatePromotion(row.id, input);
    // A run has one row for each key. When another one has this key, only the address of the row changes.
    const taken = db.select({ id: snowballCandidates.id }).from(snowballCandidates).where(and(
      eq(snowballCandidates.workflowRunId, row.workflowRunId),
      eq(snowballCandidates.platform, "linkedin"),
      eq(snowballCandidates.profileKey, profileKey),
    )).get();
    db.update(snowballCandidates).set(taken && taken.id !== row.id ? { profileUrl } : { profileUrl, profileKey })
      .where(eq(snowballCandidates.id, row.id)).run();
  }
}

/** The people a run found, as they stand now: a decision may have come from another run. */
export function summarizeSnowballCandidates(workflowRunId: string): {
  total: number;
  /** Every open one, whether its check finished or not. */
  awaitingVerification: number;
  /** Those of them nobody could check. */
  checkUnfinished: number;
  promoted: number;
  dismissed: number;
  /** Neither dismissed nor promoted by this row, but promoted in another run or on a contact in use. */
  known: number;
} {
  const summary = {
    total: 0, awaitingVerification: 0, checkUnfinished: 0, promoted: 0, dismissed: 0, known: 0,
  };
  const found = db.select({ id: snowballCandidates.id }).from(snowballCandidates)
    .where(eq(snowballCandidates.workflowRunId, workflowRunId))
    .all()
    .map(({ id }) => id);
  const cards = readSnowballCardsOf(found);
  for (const id of found) {
    const card = cards.get(id)!;
    const row = card.rows.find((candidate) => candidate.id === id)!;
    summary.total += 1;
    if (row.status === "promoted") summary.promoted += 1;
    else if (row.status === "dismissed" || card.status === "dismissed") summary.dismissed += 1;
    else if (card.status !== "open") summary.known += 1;
    else {
      summary.awaitingVerification += 1;
      if (!card.checkFinished) summary.checkUnfinished += 1;
    }
  }
  return summary;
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
