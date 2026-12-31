import { inArray } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { findLinkedInProfileClaims, type ContactPlatformClaimant } from "@/lib/db/identity-claims";
import { contacts, snowballCandidates } from "@/lib/db/schema";
import type { SnowballCandidate } from "@/lib/db/types";
import {
  readSnowballCards,
  readSnowballCardsOf,
  type SnowballCard,
} from "@/lib/workflows/snowball-candidate-cards";
import { canonicalLinkedInProfile } from "@/lib/workflows/snowball-identity-evidence";
import {
  promoteSnowballCandidate,
  SnowballCandidatePromoteError,
} from "@/lib/workflows/snowball-candidate-promote";
import {
  normalizeSnowballCandidateProfile,
  setProfileStatus,
  SnowballCandidateTransitionError,
  type SnowballCandidateStatus,
} from "@/lib/workflows/snowball-candidates";

export type SnowballCandidateReviewAction = "dismiss" | "reopen";

/** `version` is the card as the caller saw it. Without one, only the status protects it. */
export type SnowballCandidateTarget = { id: string; version?: string };

export type SnowballCandidatePromotionBlocker =
  | "dismissed"
  | "name_missing"
  | "profile_address"
  | "company_profile"
  /** Only on the page: promoting would add a second contact for this person. */
  | "in_contacts";

type NamedCandidate = { id: string; name: string };

/** What promoting an open row would do. `profileKey` is the same for every address of a profile. */
export type SnowballCandidatePromotionPreview =
  | { blocker: Exclude<SnowballCandidatePromotionBlocker, "company_profile"> }
  | { blocker: "company_profile"; profileKey: string }
  | {
      blocker: null;
      profileKey: string;
      /** The contact that already has this profile. Promotion adds none then. */
      contact: { id: string; name: string; archived: boolean } | null;
      /** The other open cards that promotion closes with this one, such as one with a country's address. */
      closes: NamedCandidate[];
    };

export type SnowballCandidateReviewOutcome =
  | "dismissed"
  | "reopened"
  | "unchanged"
  | "already_promoted"
  | "changed"
  | "not_found";

export type SnowballCandidateReviewResult = {
  id: string;
  name: string | null;
  /** The status after the action, null when the row doesn't exist. */
  status: SnowballCandidateStatus | null;
  outcome: SnowballCandidateReviewOutcome;
  /** The rows of other runs that found the same profile and changed with it, unless they were sent, too. */
  alsoChanged?: string[];
};

export type SnowballCandidatePromoteResult = {
  id: string;
  name: string | null;
  status: SnowballCandidateStatus | null;
  outcome:
    | "promoted"
    | "promoted_together"
    | "left_out"
    | "failed"
    | "already_promoted"
    | "changed"
    | "not_found";
  contactId?: string | null;
  /** For promoted: other open cards of the same profile that were not in the request and are closed too. */
  alsoPromoted?: NamedCandidate[];
  /** For promoted_together: the name on the row that made the contact. */
  togetherWith?: string;
  blocker?: SnowballCandidatePromotionBlocker;
  message?: string;
};

function uniqueTargets(targets: SnowballCandidateTarget[]): SnowballCandidateTarget[] {
  return [...new Map(targets.map((target) => [target.id, target])).values()];
}

function loadCandidates(targets: SnowballCandidateTarget[]): Map<string, SnowballCandidate> {
  const rows = db.select().from(snowballCandidates)
    .where(inArray(snowballCandidates.id, targets.map(({ id }) => id)))
    .all();
  return new Map(rows.map((row) => [row.id, row]));
}

function changedSince(target: SnowballCandidateTarget, card: SnowballCard | undefined): boolean {
  return target.version !== undefined && target.version !== card?.version;
}

/** The cards of these profiles that have open rows and aren't promoted, under the row that stands for each. */
function openCards(profileKeys: string[]): Array<NamedCandidate & { profileKey: string }> {
  return readSnowballCards(profileKeys).flatMap(({ status, shown, rows }) =>
    status !== "promoted" && rows.some((row) => row.status === "identity_unverified")
      ? [{ id: shown.id, name: shown.proposedName, profileKey: shown.profileKey }]
      : []
  );
}

/**
 * Dismisses or reopens many profiles, with one result per distinct id in the order given. A decision
 * counts for the rows of every run that found the profile. Rows that are promoted, gone, or no longer
 * what the caller saw are reported and left as they are.
 */
export function reviewSnowballCandidates(
  action: SnowballCandidateReviewAction,
  targets: SnowballCandidateTarget[],
  now = Math.floor(Date.now() / 1_000),
): SnowballCandidateReviewResult[] {
  const next = action === "dismiss" ? "dismissed" : "identity_unverified";
  const done = action === "dismiss" ? "dismissed" : "reopened";
  const unique = uniqueTargets(targets);
  return db.transaction(() => {
    const rows = loadCandidates(unique);
    const cards = readSnowballCardsOf([...rows.keys()]);
    const sent = new Set(rows.keys());
    const results = unique.map((target): SnowballCandidateReviewResult => {
      const row = rows.get(target.id);
      if (!row) return { id: target.id, name: null, status: null, outcome: "not_found" };
      const kept = { id: row.id, name: row.proposedName, status: row.status };
      if (row.status === "promoted") return { ...kept, outcome: "already_promoted" };
      const card = cards.get(row.id);
      const changes = card?.rows.filter(({ status }) => status !== next && status !== "promoted") ?? [];
      if (changes.length === 0) return { ...kept, outcome: "unchanged" };
      if (changedSince(target, card)) return { ...kept, outcome: "changed" };
      const others = changes.flatMap(({ id }) => sent.has(id) ? [] : [id]);
      return {
        ...kept,
        status: next,
        outcome: done,
        ...(others.length > 0 ? { alsoChanged: others } : {}),
      };
    });
    setProfileStatus(results.flatMap(({ id, outcome }) => outcome === done ? [id] : []), next, now);
    return results;
  }, { behavior: "immediate" });
}

/** The profile a promotion of this row goes to: `vn.linkedin.com/in/x` and `www.` are the same. */
function promotionProfile(candidate: Pick<SnowballCandidate, "profileUrl">) {
  const identity = canonicalLinkedInProfile(candidate.profileUrl.trim());
  const profile = identity && normalizeSnowballCandidateProfile(identity.platformUrl);
  return profile ? { ...profile, platformUserId: identity.platformUserId } : null;
}

type PromotionCheck =
  | { blocker: Exclude<SnowballCandidatePromotionBlocker, "company_profile"> }
  | { blocker: "company_profile"; profileKey: string }
  | {
      blocker: null;
      profileKey: string;
      claimant: ContactPlatformClaimant | null;
      /** The address to promote with: the one on the contact that has the profile, if any. */
      profileUrl: string;
    };

type PromotionRow = Pick<SnowballCandidate, "status" | "proposedName" | "profileUrl">;

/**
 * Whether each row can be promoted, in the order given. Who holds a profile is looked up without
 * regard to the case of the handle, because promoting one spelling closes the rows of all of them.
 */
function checkPromotions(candidates: PromotionRow[]): PromotionCheck[] {
  const profiles = candidates.map(promotionProfile);
  const claims = findLinkedInProfileClaims(
    profiles.flatMap((profile) => profile ? [profile.platformUserId] : []),
  );
  return candidates.map((candidate, index): PromotionCheck => {
    if (candidate.status === "dismissed") return { blocker: "dismissed" };
    if (!candidate.proposedName.trim()) return { blocker: "name_missing" };
    const profile = profiles[index];
    if (!profile) return { blocker: "profile_address" };
    const { platformUserId, profileKey, profileUrl } = profile;
    const claim = claims.get(platformUserId.toLowerCase());
    if (claim?.heldByOrg) return { blocker: "company_profile", profileKey };
    const claimant = claim?.contacts.find((contact) => contact.platformUserId === platformUserId) ??
      claim?.contacts[0];
    return {
      blocker: null,
      profileKey,
      claimant: claimant ?? null,
      profileUrl: claimant
        ? `https://www.linkedin.com/in/${claimant.platformUserId}/`
        : profileUrl,
    };
  });
}

/** What promoting each row on its own would do, for the confirmation. In the order given. */
export function previewSnowballCandidatePromotions(
  candidates: Array<
    Pick<SnowballCandidate, "id" | "status" | "proposedName" | "profileUrl" | "profileKey">
  >,
): SnowballCandidatePromotionPreview[] {
  const checks = checkPromotions(candidates);
  const ready = checks.flatMap((check) => check.blocker === null ? [check] : []);
  const open = openCards(ready.map(({ profileKey }) => profileKey));
  const nameById = new Map(
    db.select({ id: contacts.id, name: contacts.name }).from(contacts)
      .where(inArray(
        contacts.id,
        ready.flatMap(({ claimant }) => claimant ? [claimant.contactId] : []),
      ))
      .all()
      .map(({ id, name }) => [id, name]),
  );
  return checks.map((check, index) => {
    if (check.blocker !== null) return check;
    const { profileKey, claimant } = check;
    return {
      blocker: null,
      profileKey,
      contact: claimant && {
        id: claimant.contactId,
        name: nameById.get(claimant.contactId) ?? "",
        archived: claimant.archived,
      },
      closes: open.flatMap((row) =>
        row.profileKey === profileKey && row.profileKey !== candidates[index].profileKey
          ? [{ id: row.id, name: row.name }]
          : []
      ),
    };
  });
}

function promoteOne(
  target: SnowballCandidateTarget,
  row: SnowballCandidate | undefined,
  options: {
    now: number | undefined;
    selected: ReadonlyMap<string, unknown>;
    cards: ReadonlyMap<string, SnowballCard>;
    /** Per profile, the first row that was promoted and the address it was promoted with. */
    firstByProfile: Map<string, { name: string; profileUrl: string }>;
  },
): SnowballCandidatePromoteResult {
  if (!row) return { id: target.id, name: null, status: null, outcome: "not_found" };
  const kept = { id: row.id, name: row.proposedName, status: row.status };
  if (row.status === "promoted") {
    return { ...kept, outcome: "already_promoted", contactId: row.promotedContactId };
  }
  const card = options.cards.get(row.id);
  if (changedSince(target, card)) return { ...kept, outcome: "changed" };
  let promotedAs: { profileKey: string; profileUrl: string } | undefined;
  try {
    const result = db.transaction((): SnowballCandidatePromoteResult => {
      // Again, directly before the write: a company can have taken the profile since the tick.
      const [check] = checkPromotions([row]);
      if (check.blocker !== null) return { ...kept, outcome: "left_out", blocker: check.blocker };
      const profileUrl = options.firstByProfile.get(check.profileKey)?.profileUrl ??
        check.profileUrl;
      const alsoPromoted = openCards([check.profileKey]).flatMap(({ id, name, profileKey }) =>
        options.selected.has(id) || profileKey === row.profileKey ? [] : [{ id, name }]
      );
      const promoted = promoteSnowballCandidate(row.id, {
        confirmed: true,
        now: options.now,
        profileUrl,
        // What the card showed, also when its row has no company and no title of its own.
        ...(card?.shown.id === row.id ? { company: card.company, title: card.title } : {}),
      });
      promotedAs = { profileKey: check.profileKey, profileUrl };
      return {
        ...kept,
        status: promoted.status,
        outcome: "promoted",
        contactId: promoted.promotedContactId,
        alsoPromoted,
      };
    }, { behavior: "immediate" });
    if (promotedAs && !options.firstByProfile.has(promotedAs.profileKey)) {
      options.firstByProfile.set(promotedAs.profileKey, {
        name: row.proposedName,
        profileUrl: promotedAs.profileUrl,
      });
    }
    return result;
  } catch (error) {
    const expected = error instanceof SnowballCandidatePromoteError ||
      error instanceof SnowballCandidateTransitionError;
    if (!expected) console.error("[quarantine] promotion failed", error);
    return {
      ...kept,
      outcome: "failed",
      message: expected ? error.message : "Signals could not add this person.",
    };
  }
}

/**
 * Promotes rows a person confirmed one by one. Each goes through `promoteSnowballCandidate` on its
 * own, so one row that fails neither stops nor undoes another. Rows of one LinkedIn profile are
 * reported together with the first of them that is promoted. That promotion closes the open rows
 * with the usual address; a row with another address of the profile, such as `vn.linkedin.com`,
 * stays open and is promoted after it, to the same identity.
 */
export function promoteSnowballCandidates(
  targets: SnowballCandidateTarget[],
  now?: number,
): SnowballCandidatePromoteResult[] {
  const unique = uniqueTargets(targets);
  const before = loadCandidates(unique);
  const firstByProfile = new Map<string, { name: string; profileUrl: string }>();
  const options = { now, selected: before, cards: readSnowballCardsOf([...before.keys()]), firstByProfile };
  const results = unique.map((target) => {
    const row = before.get(target.id);
    const profile = row && row.status !== "promoted" ? promotionProfile(row) : null;
    // The pass below settles the other rows of a profile that is promoted already.
    if (profile && firstByProfile.has(profile.profileKey)) return null;
    return promoteOne(target, row, options);
  });
  const after = loadCandidates(unique);
  return unique.map((target, index): SnowballCandidatePromoteResult => {
    const result = results[index];
    if (result?.outcome === "promoted" || result?.outcome === "already_promoted") return result;
    const row = after.get(target.id);
    const first = row && firstByProfile.get(promotionProfile(row)?.profileKey ?? "");
    if (!row || !first) {
      return result ?? { id: target.id, name: null, status: null, outcome: "not_found" };
    }
    const own = row.status === "promoted"
      ? null
      : result ?? promoteOne(target, row, options);
    if (own && own.outcome !== "promoted") return own;
    return {
      id: row.id,
      name: row.proposedName,
      status: "promoted",
      outcome: "promoted_together",
      contactId: own ? own.contactId : row.promotedContactId,
      togetherWith: first.name,
    };
  });
}
