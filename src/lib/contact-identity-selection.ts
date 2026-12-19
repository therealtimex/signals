/** Shared, client-safe identity preference for the Target Playbook preview and nurture dispatch. */
export type GoalTacticIdentityEvidence = {
  platform: string;
  platformHandle?: string | null;
  isPrimary?: boolean | number | null;
  lastSyncedAt?: number | null;
  statsUpdatedAt?: number | null;
  metricSnapshotAt?: number | null;
  createdAt?: number | null;
};

export function goalTacticIdentityActivityAt(identity: GoalTacticIdentityEvidence): number {
  return Math.max(
    identity.lastSyncedAt ?? 0,
    identity.statsUpdatedAt ?? 0,
    identity.metricSnapshotAt ?? 0,
  );
}

function createdAtOrder(identity: GoalTacticIdentityEvidence): number {
  return identity.createdAt ?? Number.MAX_SAFE_INTEGER;
}

function compareCreatedAt(
  a: GoalTacticIdentityEvidence,
  b: GoalTacticIdentityEvidence,
): number {
  return createdAtOrder(a) - createdAtOrder(b);
}

function comparePreference(
  a: GoalTacticIdentityEvidence,
  b: GoalTacticIdentityEvidence,
): number {
  const aPrimary = Boolean(a.isPrimary);
  const bPrimary = Boolean(b.isPrimary);
  if (aPrimary !== bPrimary) return aPrimary ? -1 : 1;
  const activity = goalTacticIdentityActivityAt(b) - goalTacticIdentityActivityAt(a);
  if (activity !== 0) return activity;
  return compareCreatedAt(a, b);
}

function preferredIdentity<T extends GoalTacticIdentityEvidence>(identities: readonly T[]): T | undefined {
  return [...identities].sort(comparePreference)[0];
}

/** The first imported identity, with input order breaking missing or equal timestamps. */
export function firstImportedGoalTacticIdentity<T extends GoalTacticIdentityEvidence>(
  identities: readonly T[],
): T | undefined {
  return [...identities].sort(compareCreatedAt)[0];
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
