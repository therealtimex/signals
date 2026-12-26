import { and, eq, gt, gte, inArray, ne, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db, type DbRunner } from "@/lib/db/client";
import { assembleRunbookEvidence } from "@/lib/db/queries/runbook-evidence";
import { isNotProposed } from "@/lib/db/queries/interaction-proposals";
import { SEEN_POST_INTERACTION_TYPE } from "@/lib/db/queries/seen-posts";
import { contactRunbooks, interactions, runbookJobs } from "@/lib/db/schema";
import type { ContactRunbook } from "@/lib/db/types";
import type { RelationshipGoal } from "@/lib/relationship-goals";
import type {
  LiveHook,
  ProfileDelta,
  RunbookScope,
  RunbookStep,
  RunbookSynthesis,
} from "@/lib/runbook/contract";

export type ContactRunbookView = Omit<ContactRunbook, "liveHooks" | "steps" | "profileDeltas" | "sourceWindow"> & {
  liveHooks: LiveHook[];
  steps: RunbookStep[];
  profileDeltas: ProfileDelta[];
  sourceWindow: Record<string, unknown>;
};

export type RunbookFreshness = "fresh" | "stale" | "expired" | "missing";
export type RunbookStaleReason = "expired" | "evidence_changed" | "new_interaction";

export type ContactRunbookState = {
  freshness: RunbookFreshness;
  /** Why it isn't fresh; every reason that applies. */
  reasons: RunbookStaleReason[];
  /** Posts seen on the contact since the runbook was written. A count, never a reason. */
  newSeenPosts: number;
  runbookId: string | null;
  scope: RunbookScope | null;
  /** The content, or null when there is none or when it is private and wasn't asked for. */
  runbook: ContactRunbookView | null;
};

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export function serializeContactRunbook(row: ContactRunbook): ContactRunbookView {
  return {
    ...row,
    liveHooks: JSON.parse(row.liveHooks) as LiveHook[],
    steps: JSON.parse(row.steps) as RunbookStep[],
    profileDeltas: JSON.parse(row.profileDeltas) as ProfileDelta[],
    sourceWindow: JSON.parse(row.sourceWindow) as Record<string, unknown>,
  };
}

/** One runbook, active or superseded. A private one is reported as private, without its content. */
export function getContactRunbookById(id: string): { private: boolean; runbook: ContactRunbookView | null } | null {
  const row = db.select().from(contactRunbooks).where(eq(contactRunbooks.id, id)).get();
  if (!row) return null;
  // Anything but an explicit "shared" is treated as private.
  return row.scope === "shared"
    ? { private: false, runbook: serializeContactRunbook(row) }
    : { private: true, runbook: null };
}

/**
 * The active runbook for a contact and goal, and whether it still holds. A private (`local_only`)
 * runbook keeps its freshness and id here but not its content, unless `includeLocalOnly` is set: a
 * caller must be able to say "private", and must not mistake it for `missing`. With `sharedOnly`, for a
 * run that may know nothing private, a private runbook is `missing` and private exchanges don't count.
 */
export function getContactRunbookState(
  contactId: string,
  goal: RelationshipGoal,
  options: { includeLocalOnly?: boolean; sharedOnly?: boolean; now?: number } = {},
): ContactRunbookState {
  const row = db
    .select()
    .from(contactRunbooks)
    .where(
      and(
        eq(contactRunbooks.contactId, contactId),
        eq(contactRunbooks.goal, goal),
        eq(contactRunbooks.status, "active"),
      ),
    )
    .get();
  if (!row || (options.sharedOnly && row.scope !== "shared")) {
    return { freshness: "missing", reasons: [], newSeenPosts: 0, runbookId: null, scope: null, runbook: null };
  }

  const reasons: RunbookStaleReason[] = [];
  if ((options.now ?? nowSec()) >= row.expiresAt) reasons.push("expired");
  if (assembleRunbookEvidence(contactId, goal)?.evidenceHash !== row.evidenceHash) reasons.push("evidence_changed");
  if (hasNewInboundInteraction(contactId, researchStart(row), options.sharedOnly)) reasons.push("new_interaction");

  return {
    freshness: reasons.length === 0 ? "fresh" : reasons[0] === "expired" ? "expired" : "stale",
    reasons,
    newSeenPosts: countSeenPostsSince(contactId, row.generatedAt),
    runbookId: row.id,
    scope: row.scope,
    runbook: row.scope === "shared" || options.includeLocalOnly ? serializeContactRunbook(row) : null,
  };
}

/** The runbook rests on what was known when its job started; the agent saw nothing that came in later. */
function researchStart(runbook: ContactRunbook): number {
  const job = db
    .select({ startedAt: runbookJobs.createdAt })
    .from(runbookJobs)
    .where(eq(runbookJobs.resultRunbookId, runbook.id))
    .get();
  return job?.startedAt ?? runbook.generatedAt;
}

/**
 * Something the contact said or did, recorded at `since` or later. By `created_at`, so an older exchange
 * imported later counts. Our own outbound steps don't: following the runbook must not make it stale.
 */
function hasNewInboundInteraction(contactId: string, since: number, sharedOnly = false): boolean {
  return (
    db
      .select({ id: interactions.id })
      .from(interactions)
      .where(
        and(
          eq(interactions.contactId, contactId),
          gte(interactions.createdAt, since),
          inArray(interactions.direction, ["inbound", "mutual"]),
          ne(interactions.interactionType, SEEN_POST_INTERACTION_TYPE),
          sharedOnly ? eq(interactions.scope, "shared") : undefined,
          isNotProposed(),
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

function countSeenPostsSince(contactId: string, since: number): number {
  return (
    db
      .select({ n: sql<number>`count(*)` })
      .from(interactions)
      .where(
        and(
          eq(interactions.contactId, contactId),
          gt(interactions.createdAt, since),
          eq(interactions.interactionType, SEEN_POST_INTERACTION_TYPE),
        ),
      )
      .get()?.n ?? 0
  );
}

/** Replaces the active runbook for the contact and goal. Call it inside the transaction that completes the job. */
export function replaceActiveRunbook(
  input: {
    contactId: string;
    goal: RelationshipGoal;
    synthesis: RunbookSynthesis;
    scope: RunbookScope;
    evidenceHash: string;
    sourceWindow: Record<string, unknown>;
    model: string | null;
    workflowRunId: string;
    now: number;
  },
  runner: DbRunner,
): ContactRunbookView {
  const { synthesis, now } = input;
  runner
    .update(contactRunbooks)
    .set({ status: "superseded", supersededAt: now, updatedAt: now })
    .where(
      and(
        eq(contactRunbooks.contactId, input.contactId),
        eq(contactRunbooks.goal, input.goal),
        eq(contactRunbooks.status, "active"),
      ),
    )
    .run();
  const row = runner
    .insert(contactRunbooks)
    .values({
      id: `rb_${nanoid()}`,
      contactId: input.contactId,
      goal: input.goal,
      status: "active",
      scope: input.scope,
      archetype: synthesis.archetype,
      recommendedChannel: synthesis.recommendedChannel,
      channelHandleOrUrl: synthesis.channelHandleOrUrl,
      channelRationale: synthesis.channelRationale,
      headline: synthesis.headline,
      strategy: synthesis.strategy,
      liveHooks: JSON.stringify(synthesis.liveHooks),
      steps: JSON.stringify(synthesis.steps),
      profileDeltas: JSON.stringify(synthesis.profileDeltas),
      confidence: synthesis.confidence,
      evidenceHash: input.evidenceHash,
      sourceWindow: JSON.stringify(input.sourceWindow),
      liveReconAt: now,
      expiresAt: now + synthesis.ttlHours * 3600,
      model: input.model,
      workflowRunId: input.workflowRunId,
      generatedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
  return serializeContactRunbook(row);
}
