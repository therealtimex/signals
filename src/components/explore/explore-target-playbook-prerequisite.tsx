import type {
  ContactGoalContext,
  GoalTacticReadiness,
} from "@/lib/personas/goal-tactics";

function formatSignalTime(timestamp: number): string {
  return `${new Date(timestamp * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function evidenceFacts(contact: ContactGoalContext): {
  seenPostCount: number;
  lastSignalAt: number | null;
  completenessScore: number | null;
} {
  const times: number[] = [];
  for (const post of contact.seenPosts ?? []) {
    if (typeof post.seenAt === "number") times.push(post.seenAt);
  }
  for (const interaction of contact.interactions ?? []) {
    if (typeof interaction.occurredAt === "number") times.push(interaction.occurredAt);
  }
  for (const identity of contact.identities ?? []) {
    for (const time of [identity.metricSnapshotAt, identity.statsUpdatedAt, identity.lastSyncedAt]) {
      if (typeof time === "number") times.push(time);
    }
  }
  return {
    seenPostCount: contact.seenPosts?.length ?? 0,
    lastSignalAt: times.length > 0 ? Math.max(...times) : null,
    completenessScore: contact.completenessScore ?? null,
  };
}

export function PrerequisiteState({
  readiness,
  contact,
}: {
  readiness: Exclude<GoalTacticReadiness, "ready">;
  contact: ContactGoalContext;
}) {
  const facts = evidenceFacts(contact);
  const completeness = facts.completenessScore ?? 0;
  return (
    <div className="rounded-lg border border-amber-500/20 bg-amber-500/[0.04] p-3.5 space-y-2">
      <p className="text-xs font-semibold text-foreground">
        {readiness === "no_goal" ? "No relationship goal set" : "Thin evidence"}
      </p>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {readiness === "no_goal"
          ? "Signals will not invent a default follow-back plan. Choose a goal above when there is enough evidence to act on it."
          : "Signals does not have enough grounded evidence to recommend steps or write copy for this goal. Enrich the profile, log seen posts, or record interactions first."}
      </p>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        <span>{facts.seenPostCount} recent seen posts</span>
        <span>Profile completeness {completeness}%</span>
        <span>{facts.lastSignalAt ? `Last signal ${formatSignalTime(facts.lastSignalAt)}` : "No recent signal timestamp"}</span>
      </div>
    </div>
  );
}
