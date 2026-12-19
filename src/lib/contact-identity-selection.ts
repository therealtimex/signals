/** Shared, client-safe identity preference for the Target Playbook preview and nurture dispatch. */
export type GoalTacticIdentityEvidence = {
  platform: string;
  platformHandle?: string | null;
  isPrimary?: boolean | number | null;
  lastSyncedAt?: number | null;
  statsUpdatedAt?: number | null;
  metricSnapshotAt?: number | null;
};

export function goalTacticIdentityActivityAt(identity: GoalTacticIdentityEvidence): number {
  return Math.max(
    identity.lastSyncedAt ?? 0,
    identity.statsUpdatedAt ?? 0,
    identity.metricSnapshotAt ?? 0,
  );
}

function comparePreference(
  a: GoalTacticIdentityEvidence,
  b: GoalTacticIdentityEvidence,
): number {
  const aPrimary = Boolean(a.isPrimary);
  const bPrimary = Boolean(b.isPrimary);
  if (aPrimary !== bPrimary) return aPrimary ? -1 : 1;
  return goalTacticIdentityActivityAt(b) - goalTacticIdentityActivityAt(a);
}

function preferredIdentity<T extends GoalTacticIdentityEvidence>(identities: readonly T[]): T | undefined {
  // Array.prototype.sort is stable, so rows tied on primary and activity keep input order — and
  // both readers pass identities in insertion order. A createdAt comparison must not reorder them:
  // base dispatch used the first row regardless of timestamps, and the compatibility fallback
  // exists to preserve exactly that behavior.
  return [...identities].sort(comparePreference)[0];
}

/** The first imported identity: the first row of the input, which both readers return in insertion order. */
export function firstImportedGoalTacticIdentity<T extends GoalTacticIdentityEvidence>(
  identities: readonly T[],
): T | undefined {
  return identities[0];
}

/**
 * Prefer the primary identity, then the most recently synced/measured one, then import order.
 * When that preferred identity is ineligible, preserve the formerly valid first-imported path if
 * that identity is eligible; otherwise keep the preferred identity so the refusal describes it.
 */
export function selectGoalTacticIdentity<T extends GoalTacticIdentityEvidence>(
  identities: readonly T[] | undefined,
  options: { isEligible?: (identity: T) => boolean } = {},
): T | undefined {
  const rows = identities ?? [];
  const preferred = preferredIdentity(rows);
  if (!preferred) return undefined;
  if (!options.isEligible || options.isEligible(preferred)) return preferred;
  const firstImported = firstImportedGoalTacticIdentity(rows);
  if (firstImported && options.isEligible(firstImported)) return firstImported;
  return preferred;
}
