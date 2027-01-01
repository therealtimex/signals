import { and, count, desc, eq, SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { assertPlatform } from "@/lib/db/platforms";
import { AgentToolError } from "@/lib/agent-tools/types";
import { launches, variants } from "@/lib/db/schema";
import { getNeighbors } from "@/lib/db/queries/graph";
import { listVariantsByLaunchId } from "@/lib/db/queries/variants";
import { hasNeedle, searchConditions } from "@/lib/db/search-fold";
import type { Launch, PaginatedResult } from "@/lib/db/types";
import { withoutEvidenceKey } from "@/lib/writing/evidence-approval";
import { mergeLaunchMetadata } from "@/lib/writing/launch-writing";
import { hiddenLaunchTexts, recordLaunchTexts } from "@/lib/writing/launch-texts";
import { settleSentSources } from "@/lib/writing/sent-sources";
import { revokeVariantsForSpineChange } from "@/lib/writing/variant-writing";
import { pageOffset } from "@/lib/pagination";

export type LaunchVariantSummary = {
  id: string;
  label: string | null;
  status: string;
  predictedScore: number | null;
  variantType: string;
  predictionConfidence: number | null;
  simulatedAt: number | null;
  contentItemId: string | null;
};

/** Dashboard-internal variant row; includes sort tiebreak fields not exposed on REST/agent summaries. */
export type LaunchVariantBoardItem = LaunchVariantSummary & {
  createdAt: number;
};

export function toLaunchVariantSummary(variant: LaunchVariantBoardItem): LaunchVariantSummary {
  const { createdAt: _createdAt, ...summary } = variant;
  return summary;
}

export type LaunchWithDetails = Launch & {
  variants: LaunchVariantBoardItem[];
  goalIds: string[];
};

export function listLaunches(opts?: {
  search?: string;
  status?: Launch["status"];
  page?: number;
  pageSize?: number;
  includeLocalOnly?: boolean;
}): PaginatedResult<LaunchWithDetails> {
  const page = opts?.page ?? 1;
  const pageSize = opts?.pageSize ?? 20;
  const conditions: SQL[] = [];

  if (!opts?.includeLocalOnly) {
    conditions.push(eq(launches.scope, "shared"));
  }
  if (opts?.status) {
    conditions.push(eq(launches.status, opts.status));
  }
  conditions.push(...searchConditions(opts?.search, (needle) => hasNeedle(needle, launches.name)));

  const where = conditions.length ? and(...conditions) : undefined;
  const total = db.select({ value: count() }).from(launches).where(where).get()?.value ?? 0;

  const rows = db
    .select()
    .from(launches)
    .where(where)
    .orderBy(desc(launches.updatedAt))
    .limit(pageSize)
    .offset(pageOffset(page, pageSize))
    .all();

  const data = rows.map((launch) => ({
    ...launch,
    variants: summarizeVariants(launch.id),
    goalIds: getLaunchGoalIds(launch.id, opts?.includeLocalOnly),
  }));

  return { data, total };
}

export function getLaunchById(id: string): Launch | undefined {
  return db.select().from(launches).where(eq(launches.id, id)).get();
}

export function getLaunchWithDetails(
  id: string,
  opts?: { includeLocalOnly?: boolean },
): LaunchWithDetails | undefined {
  const launch = getLaunchById(id);
  if (!launch) return undefined;
  return {
    ...launch,
    variants: summarizeVariants(id),
    goalIds: getLaunchGoalIds(id, opts?.includeLocalOnly),
  };
}

function summarizeVariants(launchId: string): LaunchVariantBoardItem[] {
  return listVariantsByLaunchId(launchId).map((variant) => ({
    id: variant.id,
    label: variant.label,
    status: variant.status,
    predictedScore: variant.predictedScore,
    variantType: variant.variantType,
    predictionConfidence: variant.predictionConfidence,
    simulatedAt: variant.simulatedAt,
    contentItemId: variant.contentItemId,
    createdAt: variant.createdAt,
  }));
}

function getLaunchGoalIds(launchId: string, includeLocalOnly?: boolean): string[] {
  return getNeighbors("launch", launchId, {
    edgeTypes: ["contributes_to"],
    direction: "outgoing",
    includeLocalOnly,
  })
    .filter((edge) => edge.dstType === "goal")
    .map((edge) => edge.dstId);
}

export type UpsertLaunchInput = {
  id?: string;
  name: string;
  brief?: string | null;
  status?: Launch["status"];
  primaryPlatform?: string | null;
  audienceSpec?: Record<string, unknown>;
  workflowTemplateId?: string | null;
  scope?: Launch["scope"];
  metadata?: Record<string, unknown>;
  launchedAt?: number | null;
  completedAt?: number | null;
  /** Dispatch-issued capability token; see `writing-scope-token.ts`. */
  writingScopeToken?: string;
};

function normalizePrimaryPlatform(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return assertPlatform(value);
}

export type UpsertLaunchResult = Launch & {
  writing?: { spineHash: string | null; revokedVariantIds: string[] };
};

/**
 * The update reads, merges and writes the whole writing document, so it holds the write lock
 * throughout: an approval that another process records or withdraws in between is never undone (#562).
 */
export function upsertLaunch(input: UpsertLaunchInput): UpsertLaunchResult {
  return input.id
    ? db.transaction(() => writeLaunch(input), { behavior: "immediate" })
    : writeLaunch(input);
}

function writeLaunch(input: UpsertLaunchInput): UpsertLaunchResult {
  const now = Math.floor(Date.now() / 1000);

  if (input.id) {
    const existing = getLaunchById(input.id);
    if (!existing) {
      throw new Error(`Launch not found: ${input.id}`);
    }

    // #554: a content write must not widen a private launch as a side effect. Widening stays a
    // scope-only update (no metadata.writing); narrowing is accepted in any call.
    if (
      existing.scope === "local_only" &&
      input.scope === "shared" &&
      input.metadata !== undefined &&
      Object.prototype.hasOwnProperty.call(input.metadata, "writing")
    ) {
      throw new AgentToolError(
        "VALIDATION_ERROR",
        "This launch is local_only, and a call that carries metadata.writing cannot also widen it to shared. Widen it first with a scope-only update (scope: \"shared\" and no metadata.writing), then send the content write.",
        { reason: "launch_scope_widening", launchId: existing.id, path: ["scope"] },
      );
    }
    const scope = input.scope ?? existing.scope;
    const merged = mergeLaunchMetadata({
      existingMetadata: existing.metadata,
      incomingMetadata: settleSentSources(input, existing.id, existing).metadata,
      hiddenTexts: hiddenLaunchTexts(existing, false),
      launchId: existing.id,
      scope,
      storedScope: existing.scope,
      writingScopeToken: input.writingScopeToken,
    });
    const audienceSpec = input.audienceSpec ? JSON.stringify(input.audienceSpec) : existing.audienceSpec;
    const metadata = recordLaunchTexts({
      before: existing,
      after: {
        id: existing.id, name: input.name.trim(), brief: input.brief !== undefined ? input.brief : existing.brief, scope, audienceSpec,
        metadata: merged.metadata,
      },
      sent: input,
    });
    const revokedVariantIds = db.transaction(() => {
      db.update(launches)
        .set({
        name: input.name.trim(),
        brief: input.brief !== undefined ? input.brief : existing.brief,
        status: input.status ?? existing.status,
        primaryPlatform:
          input.primaryPlatform !== undefined
            ? normalizePrimaryPlatform(input.primaryPlatform)
            : existing.primaryPlatform,
        audienceSpec,
        workflowTemplateId:
          input.workflowTemplateId !== undefined
            ? input.workflowTemplateId
            : existing.workflowTemplateId,
        scope,
        // A brief can be a hidden source too: an unchanged revision would confirm a guess of it.
        metadata: JSON.stringify(input.brief !== undefined ? withoutEvidenceKey(metadata) : metadata),
        launchedAt: input.launchedAt !== undefined ? input.launchedAt : existing.launchedAt,
        completedAt:
          input.completedAt !== undefined ? input.completedAt : existing.completedAt,
        updatedAt: now,
        })
        .where(eq(launches.id, existing.id))
        .run();
      return merged.spineChanged ? revokeVariantsForSpineChange(existing.id) : [];
    });

    return {
      ...getLaunchById(input.id)!,
      ...(merged.writing
        ? { writing: { spineHash: merged.writing.spine?.hash ?? null, revokedVariantIds } }
        : {}),
    };
  }

  const id = nanoid();
  const scope = input.scope ?? "shared";
  const merged = mergeLaunchMetadata({
    existingMetadata: {},
    incomingMetadata: settleSentSources(input, id, null).metadata,
    launchId: id,
    scope,
    writingScopeToken: input.writingScopeToken,
  });
  const audienceSpec = JSON.stringify(input.audienceSpec ?? {});
  const metadata = recordLaunchTexts({
    before: null,
    after: { id, name: input.name.trim(), brief: input.brief ?? null, scope, audienceSpec, metadata: merged.metadata },
    sent: input,
  });
  db.insert(launches)
    .values({
      id,
      name: input.name.trim(),
      brief: input.brief ?? null,
      status: input.status ?? "draft",
      primaryPlatform: normalizePrimaryPlatform(input.primaryPlatform) ?? null,
      audienceSpec,
      workflowTemplateId: input.workflowTemplateId ?? null,
      scope,
      source: "agent",
      metadata: JSON.stringify(metadata),
      launchedAt: input.launchedAt ?? null,
      completedAt: input.completedAt ?? null,
    })
    .run();

  return {
    ...getLaunchById(id)!,
    ...(merged.writing
      ? { writing: { spineHash: merged.writing.spine?.hash ?? null, revokedVariantIds: [] } }
      : {}),
  };
}
