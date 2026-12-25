import { MAX_CONTACTS_UNATTENDED } from "@/lib/workflows/dedupe-template";
import { searchDuplicates, type FindDuplicatesOptions } from "./detect";
import { readGroupStates } from "./group-state";
import { inSlices } from "./in-slices";
import { runDedupeMerge, type RunDedupeMergeResult } from "./run-merge";

export const DEDUPE_MERGE_JOB_TYPE = "dedupe-merge";

/** Unattended sweeps stay small so a bad night cannot run away with the graph. */
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
/** How many contacts are compared, the oldest first, unless the schedule says `allContacts`. */
const OLDEST_CONTACTS = 5000;

function readLimit(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.floor(numeric), 1), MAX_LIMIT);
}

/**
 * Cron-driven cleanup pass.
 *
 * Tier 1 at full confidence only, and not configurable: a shared platform handle, or a shared email
 * with names that fit, is the one signal strong enough to act on with nobody watching. Two people
 * can share an address, tier 2 and 3 are inferred from names and graph overlap, and merging is not
 * reversible — those stay in the review panel where a person confirms each group. So do large groups.
 *
 * Returns null when there is nothing to merge, so a quiet night leaves no empty run behind.
 */
export async function runScheduledDedupeMerge(
  payload: Record<string, unknown> = {}
): Promise<RunDedupeMergeResult | null> {
  const foundWith: FindDuplicatesOptions = { tiers: [1], minConfidence: 1, oldest: payload.allContacts === true ? undefined : OLDEST_CONTACTS };
  const { candidates, ...search } = await searchDuplicates({ ...foundWith, limit: Infinity });
  const small = candidates.filter(({ members }) => members.length <= MAX_CONTACTS_UNATTENDED);
  if (small.length === 0) return null;

  const chosen = small.slice(0, readLimit(payload.limit));
  const states = await inSlices(readGroupStates(chosen.map(({ members }) => members.map(({ contactId }) => contactId))));
  return runDedupeMerge({
    startedBy: "schedule",
    templateId: typeof payload.templateId === "string" ? payload.templateId : undefined,
    foundWith,
    search: { ...search, large: candidates.length - small.length },
    groups: chosen.map((candidate, i) => ({
      primaryContactId: candidate.primaryContactId,
      secondaryContactIds: candidate.secondaryContactIds,
      state: states[i],
    })),
  });
}
