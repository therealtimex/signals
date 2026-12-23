import { isPlatformTargetPlatform } from "@/lib/platforms/target-identity";
import type { RelationshipGoal } from "@/lib/relationship-goals";

/** Shared, client-safe identity preference for the Target Playbook preview and nurture dispatch. */
export type GoalTacticIdentityEvidence = {
  platform: string;
  platformHandle?: string | null;
  isPrimary?: boolean | number | null;
  lastSyncedAt?: number | null;
  statsUpdatedAt?: number | null;
  metricSnapshotAt?: number | null;
  /** Place in insertion order, for a list that is in another order. */
  importOrder?: number;
};

export function goalTacticIdentityActivityAt(identity: GoalTacticIdentityEvidence): number {
  return Math.max(
    identity.lastSyncedAt ?? 0,
    identity.statsUpdatedAt ?? 0,
    identity.metricSnapshotAt ?? 0,
  );
}

/** Whether an identity can serve the goal: a connection request exists only on LinkedIn. */
export function isGoalTacticIdentityEligible(
  goal: RelationshipGoal | string | null | undefined,
  identity: Pick<GoalTacticIdentityEvidence, "platform">,
): boolean {
  return goal !== "connect" || identity.platform === "linkedin";
}

/**
 * What dispatch may use instead when the selected identity's acting target is refused: the first
 * imported identity, as before there was a preference. When that one is a mailbox, the contact's
 * social identities come first. The input is in insertion order.
 */
export function fallbackGoalTacticIdentities<T extends GoalTacticIdentityEvidence>(
  identities: readonly T[],
  goal?: RelationshipGoal | string | null,
): T[] {
  const [first] = identities;
  if (!first) return [];
  const social = isPlatformTargetPlatform(first.platform)
    ? []
    : identities.filter((identity) => isPlatformTargetPlatform(identity.platform));
  return [...social, first].filter((identity) => isGoalTacticIdentityEligible(goal, identity));
}

/**
 * The identity a goal tactic is written for. In order: one that can serve the goal, one on a
 * platform with acting targets (a mailbox can't take a follow or a comment), the primary one, the
 * most recently synced or measured one, the first imported one. A contact with nothing better keeps
 * the identity it has, so its dispatch or refusal is about that one.
 */
export function selectGoalTacticIdentity<T extends GoalTacticIdentityEvidence>(
  identities: readonly T[] | undefined,
  options: { goal?: RelationshipGoal | string | null } = {},
): T | undefined {
  const rank = (identity: T) => [
    Number(isGoalTacticIdentityEligible(options.goal, identity)),
    Number(isPlatformTargetPlatform(identity.platform)),
    Number(Boolean(identity.isPrimary)),
    goalTacticIdentityActivityAt(identity),
  ];
  // Ties go to the first imported: by importOrder if every identity has one, else by input order.
  // Mixing the two could go in a circle. createdAt can't tell, since batch imports share one second.
  const list = identities ?? [];
  const hasImportOrder = list.every((identity) => identity.importOrder !== undefined);
  return list
    .map((identity, index) => ({
      identity,
      rank: rank(identity),
      order: hasImportOrder ? identity.importOrder! : index,
    }))
    .sort((a, b) => {
      const at = a.rank.findIndex((value, index) => value !== b.rank[index]);
      if (at === -1) return a.order - b.order;
      return b.rank[at]! - a.rank[at]!;
    })[0]?.identity;
}
