/**
 * Record or withdraw approvals of a launch's sources and claims by ID (#562).
 *
 * The input has no field for a text, so nothing here can change one. A context approval lets an agent
 * read a source; an output approval lets a private claim be published. Neither implies the other.
 * Signals stores what the caller reports and can't tell whether a person said it.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { AgentToolError } from "@/lib/agent-tools/types";
import { db } from "@/lib/db/client";
import { getContentItem } from "@/lib/db/queries/content";
import { getActivePublishJobForContentItem } from "@/lib/db/queries/publish-jobs";
import { listVariantsByLaunchId } from "@/lib/db/queries/variants";
import { launches } from "@/lib/db/schema";
import { launchWritingSchema, variantWritingSchema } from "@/lib/writing/contracts";
import {
  claimBindingHash,
  contextApprovalHolds,
  currentContentHash,
  currentEvidenceRevision,
  isBoundApproval,
  outputApprovalHolds,
  sourceBindingHash,
} from "@/lib/writing/evidence-approval";
import { computeSpineHash } from "@/lib/writing/hash";
import { hiddenSourceIds, storedSourceSensitivity } from "@/lib/writing/source-sensitivity";
import { revokeVariantsForSpineChange } from "@/lib/writing/variant-writing";

type Entry = Record<string, unknown>;

const evidenceIdsSchema = z.array(z.string().min(1)).min(1).max(200);

const threadApprovalSchema = z.object({
  by: z.literal("user"),
  at: z.number().int().nonnegative().describe("Unix seconds of the person's message."),
  evidence: z.object({
    kind: z.literal("thread_message"),
    workspaceSlug: z.string().trim().min(1),
    threadSlug: z.string().trim().min(1),
    note: z.string().trim().min(1).max(4_096).describe("The person's own words, verbatim."),
  }).strict(),
}).strict();

export const approveLaunchEvidenceSchema = z.object({
  launchId: z.string().min(1),
  action: z.enum(["approve", "withdraw"]).optional().default("approve"),
  evidenceRevision: z.string().min(1).optional()
    .describe("Required to approve: launch.writing.evidenceRevision of the get_writing_context answer that the person's approval is based on."),
  context: z.object({
    sourceIds: evidenceIdsSchema,
    approval: threadApprovalSchema.optional().describe("Required to approve."),
  }).strict().optional().describe("Sources an agent may read."),
  output: z.object({
    claimIds: evidenceIdsSchema,
    approval: threadApprovalSchema.optional().describe("Required to approve."),
  }).strict().optional().describe("Private claims that may be published. Their text must already be readable."),
}).strict();

export type ApproveLaunchEvidenceInput = z.infer<typeof approveLaunchEvidenceSchema>;
type ThreadApproval = z.infer<typeof threadApprovalSchema>;

function object(value: unknown): Entry {
  if (typeof value === "string") {
    try { return object(JSON.parse(value)); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : {};
}

/** The entry objects themselves, so that a change lands in the document they belong to. */
function entries(value: unknown): Entry[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is Entry => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry))
    : [];
}

function refuse(message: string, reason: string, details: Entry = {}): never {
  throw new AgentToolError("VALIDATION_ERROR", message, { reason, ...details });
}

type Evidence = {
  /** Every stored copy of a source: `writing.sources` and `writing.spine.sources` can both hold one. */
  sources: Entry[];
  spineSources: Entry[];
  claims: Entry[];
  launchScope: string;
};

function assertKnown(evidence: Evidence, sourceIds: string[], claimIds: string[]): void {
  const knownSources = new Set(evidence.sources.map((source) => source.id));
  const knownClaims = new Set(evidence.claims.map((claim) => claim.id));
  const unknownSourceIds = sourceIds.filter((id) => !knownSources.has(id));
  const unknownClaimIds = claimIds.filter((id) => !knownClaims.has(id));
  if (unknownSourceIds.length || unknownClaimIds.length) {
    refuse("The launch has no source or claim with these IDs; nothing was changed", "evidence_id_unknown", {
      unknownSourceIds,
      unknownClaimIds,
    });
  }
}

/** A claim nobody could read can't have been shown to the person who approves it. */
function assertClaimsReadable(evidence: Evidence, claimIds: string[]): void {
  const hiddenSources = hiddenSourceIds(evidence.spineSources, evidence.launchScope);
  const wanted = new Set(claimIds);
  const hidden = evidence.claims.filter((claim) => wanted.has(String(claim.id)) && hiddenSources.has(claim.sourceId));
  if (hidden.length) {
    refuse(
      "The text of these claims is hidden, so nobody can have been shown it. Approve their sources for context first, in a call of its own. Then read get_writing_context again, show the person the claims, and approve the output",
      "claim_text_hidden",
      {
        claimIds: [...new Set(hidden.map((claim) => claim.id))],
        sourceIds: [...new Set(hidden.map((claim) => claim.sourceId))],
      },
    );
  }
}

type Outcome = "approved" | "alreadyApproved" | "notNeeded" | "withdrawn" | "notApproved";
type Outcomes = Partial<Record<Outcome, string[]>>;

function approveSource(evidence: Evidence, id: string, approval: ThreadApproval, now: number): Outcome {
  const copies = evidence.sources.filter(
    (source) => source.id === id && storedSourceSensitivity(source, evidence.launchScope).level === "private",
  );
  if (copies.length === 0) return "notNeeded";
  const hashes = new Set(copies.map(sourceBindingHash));
  const changed = copies.some((source) =>
    (source.kind === "content_item" || source.kind === "file")
    && typeof source.sha256 === "string"
    && currentContentHash(source) !== source.sha256,
  );
  if (changed || hashes.has(null)) {
    refuse(
      "The source's content can't be read or changed since it was stored. Store the source again with upsert_launch, read get_writing_context and ask the person again",
      "source_changed",
      { sourceIds: [id] },
    );
  }
  if (hashes.size > 1) {
    refuse(
      "The launch stores this source in writing.sources and writing.spine.sources with different content, so it is unclear what was approved. It can be approved by ID only after its complete entry, with title and excerpt, was sent again in both lists",
      "source_copies_differ",
      { sourceIds: [id] },
    );
  }
  const bound = (source: Entry) => isBoundApproval(object(source.sensitivity).contextApproval) && contextApprovalHolds(source);
  if (copies.every(bound)) return "alreadyApproved";
  const [sha256] = hashes;
  for (const source of copies) {
    source.sensitivity = {
      ...object(source.sensitivity),
      contextApproval: { ...approval, boundTo: { sha256, recordedAt: now } },
    };
  }
  return "approved";
}

function approveClaim(evidence: Evidence, id: string, approval: ThreadApproval, now: number): Outcome {
  const copies = evidence.claims.filter((claim) => claim.id === id && claim.sensitivity !== "public");
  if (copies.length === 0) return "notNeeded";
  const hashes = new Set(copies.map(claimBindingHash));
  if (hashes.size > 1) {
    refuse("The launch stores this claim more than once with different content, so it is unclear what was approved", "claim_copies_differ", {
      claimIds: [id],
    });
  }
  if (copies.every((claim) => claim.includeInOutput === true && isBoundApproval(claim.outputApproval) && outputApprovalHolds(claim))) {
    return "alreadyApproved";
  }
  const [sha256] = hashes;
  for (const claim of copies) {
    claim.outputApproval = { ...approval, boundTo: { sha256, recordedAt: now } };
    // The audit blocks a private claim that is not meant for output, whatever its approval says.
    claim.includeInOutput = true;
  }
  return "approved";
}

function withdrawSource(evidence: Evidence, id: string): Outcome {
  let outcome: Outcome = "notApproved";
  for (const source of evidence.sources) {
    const sensitivity = object(source.sensitivity);
    if (source.id !== id || sensitivity.contextApproval === undefined) continue;
    const { contextApproval: _contextApproval, ...rest } = sensitivity;
    source.sensitivity = rest;
    outcome = "withdrawn";
  }
  return outcome;
}

function withdrawClaim(evidence: Evidence, id: string): Outcome {
  let outcome: Outcome = "notApproved";
  for (const claim of evidence.claims) {
    if (claim.id !== id) continue;
    if (claim.outputApproval !== undefined) {
      delete claim.outputApproval;
      outcome = "withdrawn";
    }
    if (claim.sensitivity !== "public" && claim.includeInOutput !== false) {
      claim.includeInOutput = false;
      outcome = "withdrawn";
    }
  }
  return outcome;
}

function collect(ids: string[], decide: (id: string) => Outcome): Outcomes {
  const outcomes: Outcomes = {};
  for (const id of ids) (outcomes[decide(id)] ??= []).push(id);
  return outcomes;
}

type PostNotStopped = { variantId: string; contentItemId: string; publishJobId: string | null; status: string };

const ON_THE_WAY_OUT = new Set(["queued", "scheduled", "publishing"]);

/**
 * Posts written from other evidence than the launch has now that are already on their way out. The
 * publish job has its own copy of the text and no approval is checked again, so nothing here stops
 * them. An X reply that is being sent has no publish job.
 */
function stalePostsInPublishing(launchId: string, spineHash: unknown): PostNotStopped[] {
  return listVariantsByLaunchId(launchId).flatMap((variant): PostNotStopped[] => {
    const writing = variantWritingSchema.safeParse(object(variant.metadata).writing);
    if (!writing.success || writing.data.spine.hash === spineHash || !variant.contentItemId) return [];
    const post = { variantId: variant.id, contentItemId: variant.contentItemId };
    const job = getActivePublishJobForContentItem(variant.contentItemId);
    if (job) return [{ ...post, publishJobId: job.id, status: job.status }];
    const status = getContentItem(variant.contentItemId)?.status;
    return status && ON_THE_WAY_OUT.has(status) ? [{ ...post, publishJobId: null, status }] : [];
  });
}

function requireApproval(part: { approval?: ThreadApproval }, path: string): ThreadApproval {
  return part.approval ?? refuse(`${path}.approval is required to approve`, "approval_required", { path: [path, "approval"] });
}

export function approveLaunchEvidence(input: ApproveLaunchEvidenceInput) {
  if (!input.context && !input.output) {
    refuse("Name sources under context, claims under output, or both", "evidence_required");
  }
  const sourceIds = [...new Set(input.context?.sourceIds ?? [])];
  const claimIds = [...new Set(input.output?.claimIds ?? [])];
  const approving = input.action === "approve";

  // One write transaction around the read and the write, so two calls can't lose each other's result.
  return db.transaction((tx) => {
    const launch = tx.select().from(launches).where(eq(launches.id, input.launchId)).get();
    if (!launch) throw new AgentToolError("NOT_FOUND", `Launch not found: ${input.launchId}`);
    const metadata = object(launch.metadata);
    const writing = object(metadata.writing);
    const spine = object(writing.spine);
    const spineSources = entries(spine.sources);
    const evidence: Evidence = {
      sources: [...entries(writing.sources), ...spineSources],
      spineSources,
      claims: entries(spine.claims),
      launchScope: launch.scope,
    };
    const before = JSON.stringify(metadata);
    const hashBefore = writing.spine ? computeSpineHash(spine) : null;
    const now = Math.floor(Date.now() / 1000);

    let context: Outcomes | undefined;
    let output: Outcomes | undefined;
    if (approving) {
      const contextApproval = input.context && requireApproval(input.context, "context");
      const outputApproval = input.output && requireApproval(input.output, "output");
      if (!input.evidenceRevision) {
        refuse("evidenceRevision from get_writing_context is required to approve", "evidence_revision_required", { path: ["evidenceRevision"] });
      }
      if (input.evidenceRevision !== currentEvidenceRevision(launch.id, writing)) {
        throw new AgentToolError(
          "CONFLICT",
          "The launch's sources or claims changed since they were read; nothing was approved. Read get_writing_context again and ask the person about what it shows now",
          { reason: "evidence_changed" },
        );
      }
      assertKnown(evidence, sourceIds, claimIds);
      // Before any approval of this call counts: both in one call would approve a text nobody saw.
      assertClaimsReadable(evidence, claimIds);
      if (contextApproval) context = collect(sourceIds, (id) => approveSource(evidence, id, contextApproval, now));
      if (outputApproval) output = collect(claimIds, (id) => approveClaim(evidence, id, outputApproval, now));
    } else {
      assertKnown(evidence, sourceIds, claimIds);
      if (input.context) context = collect(sourceIds, (id) => withdrawSource(evidence, id));
      if (input.output) output = collect(claimIds, (id) => withdrawClaim(evidence, id));
    }

    // The stored hash stays as it is, byte for byte, when only bound context approvals changed.
    const hashAfter = writing.spine ? computeSpineHash(spine) : null;
    const spineChanged = hashAfter !== hashBefore;
    if (spineChanged) spine.hash = hashAfter;
    const after = JSON.stringify(metadata);
    let revokedVariantIds: string[] = [];
    if (after !== before) {
      if (approving && writing.schemaVersion === 1) {
        const parsed = launchWritingSchema.safeParse(writing);
        if (!parsed.success) {
          throw new AgentToolError("VALIDATION_ERROR", "The launch's writing metadata is invalid; nothing was approved", parsed.error.flatten());
        }
      }
      tx.update(launches).set({ metadata: after, updatedAt: now }).where(eq(launches.id, launch.id)).run();
      if (spineChanged) revokedVariantIds = revokeVariantsForSpineChange(launch.id);
    }
    const postsNotStopped = stalePostsInPublishing(launch.id, spine.hash);
    return {
      launchId: launch.id,
      action: input.action,
      changed: after !== before,
      ...(context ? { context } : {}),
      ...(output ? { output } : {}),
      writing: { spineHash: typeof spine.hash === "string" ? spine.hash : null, spineChanged, revokedVariantIds, postsNotStopped },
      message: [
        approving ? "Recorded the approvals that the agent reports." : "Withdrew the approvals.",
        ...(spineChanged ? ["The spine hash changed: earlier audits of this launch no longer count, and approved drafts that were not on their way out are back to draft."] : []),
        ...(postsNotStopped.length ? ["The posts in writing.postsNotStopped were handed to publishing before and are not stopped."] : []),
        ...(postsNotStopped.some((post) => post.publishJobId)
          ? ["To stop one that is not out yet, call update_publish_job with its publishJobId as jobId and status failed."]
          : []),
        ...(postsNotStopped.some((post) => !post.publishJobId) ? ["Those without a publishJobId can't be stopped here."] : []),
      ].join(" "),
    };
  }, { behavior: "immediate" });
}
