import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { resolvePlatformClaim } from "@/lib/db/identity-claims";
import { snowballCandidates } from "@/lib/db/schema";
import type { SnowballCandidate } from "@/lib/db/types";
import { canonicalLinkedInProfile } from "@/lib/workflows/snowball-identity-evidence";
import {
  promoteSnowballCandidate,
  SnowballCandidatePromoteError,
} from "@/lib/workflows/snowball-candidate-promote";
import {
  SnowballCandidateTransitionError,
  snowballCandidateVersion,
  type SnowballCandidateStatus,
} from "@/lib/workflows/snowball-candidates";

export type SnowballCandidateReviewAction = "dismiss" | "reopen";

/** `version` is the row as the caller saw it. Without one, only the status protects the row. */
export type SnowballCandidateTarget = { id: string; version?: string };

export type SnowballCandidatePromotionBlocker =
  | "dismissed"
  | "name_missing"
  | "profile_address"
  | "company_profile";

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

function changedSince(target: SnowballCandidateTarget, row: SnowballCandidate): boolean {
  return target.version !== undefined && target.version !== snowballCandidateVersion(row);
}

/**
 * Dismisses or reopens many rows, with one result per distinct id in the order given. Rows that are
 * promoted, gone, or no longer what the caller saw are reported and left as they are.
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
    const results = unique.map((target): SnowballCandidateReviewResult => {
      const row = rows.get(target.id);
      if (!row) return { id: target.id, name: null, status: null, outcome: "not_found" };
      const kept = { id: row.id, name: row.proposedName, status: row.status };
      if (row.status === "promoted") return { ...kept, outcome: "already_promoted" };
      if (row.status === next) return { ...kept, outcome: "unchanged" };
      if (changedSince(target, row)) return { ...kept, outcome: "changed" };
      return { ...kept, status: next, outcome: done };
    });
    const ids = results.flatMap(({ id, outcome }) => outcome === done ? [id] : []);
    if (ids.length > 0) {
      db.update(snowballCandidates).set({ status: next, updatedAt: now })
        .where(and(
          inArray(snowballCandidates.id, ids),
          eq(snowballCandidates.status, action === "dismiss" ? "identity_unverified" : "dismissed"),
        ))
        .run();
    }
    return results;
  }, { behavior: "immediate" });
}

/** What `promoteSnowballCandidate` would refuse about this row as it is, or null. */
export function snowballCandidatePromotionBlocker(
  candidate: Pick<SnowballCandidate, "status" | "proposedName" | "profileUrl">,
): SnowballCandidatePromotionBlocker | null {
  if (candidate.status === "dismissed") return "dismissed";
  if (!candidate.proposedName.trim()) return "name_missing";
  const identity = canonicalLinkedInProfile(candidate.profileUrl.trim());
  if (!identity) return "profile_address";
  const claim = resolvePlatformClaim("linkedin", identity.platformUserId);
  return claim.claimed && claim.claimant.kind === "org" ? "company_profile" : null;
}

function promoteOne(
  target: SnowballCandidateTarget,
  row: SnowballCandidate | undefined,
  now: number | undefined,
): SnowballCandidatePromoteResult {
  if (!row) return { id: target.id, name: null, status: null, outcome: "not_found" };
  const kept = { id: row.id, name: row.proposedName, status: row.status };
  if (row.status === "promoted") {
    return { ...kept, outcome: "already_promoted", contactId: row.promotedContactId };
  }
  if (changedSince(target, row)) return { ...kept, outcome: "changed" };
  const blocker = snowballCandidatePromotionBlocker(row);
  if (blocker) return { ...kept, outcome: "left_out", blocker };
  try {
    const promoted = promoteSnowballCandidate(row.id, { confirmed: true, now });
    return {
      ...kept,
      status: promoted.status,
      outcome: "promoted",
      contactId: promoted.promotedContactId,
    };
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
 * own, so one row that fails neither stops nor undoes another. Promoting a row also closes the other
 * open rows of that LinkedIn profile; the ones in this selection are reported as added together.
 */
export function promoteSnowballCandidates(
  targets: SnowballCandidateTarget[],
  now?: number,
): SnowballCandidatePromoteResult[] {
  const unique = uniqueTargets(targets);
  const before = loadCandidates(unique);
  const nameByProfile = new Map<string, string>();
  const results = unique.map((target) => {
    const row = before.get(target.id);
    // A row of the same profile already closed this one: the pass below reports it.
    if (row && row.status !== "promoted" && nameByProfile.has(row.profileKey)) return null;
    const result = promoteOne(target, row, now);
    if (row && result.outcome === "promoted") nameByProfile.set(row.profileKey, row.proposedName);
    return result;
  });
  const after = loadCandidates(unique);
  return unique.map((target, index): SnowballCandidatePromoteResult => {
    const result = results[index];
    const row = after.get(target.id);
    if (result?.outcome === "promoted" || before.get(target.id)?.status === "promoted" || !row) {
      return result ?? { id: target.id, name: null, status: null, outcome: "not_found" };
    }
    const togetherWith = nameByProfile.get(row.profileKey);
    if (row.status === "promoted" && togetherWith !== undefined) {
      return {
        id: row.id,
        name: row.proposedName,
        status: row.status,
        outcome: "promoted_together",
        contactId: row.promotedContactId,
        togetherWith,
      };
    }
    return result ?? promoteOne(target, row, now);
  });
}
