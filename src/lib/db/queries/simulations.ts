import { and, asc, count, desc, eq, exists, inArray, SQL } from "drizzle-orm";
import { worksAtLinkedSql } from "@/lib/db/works-at-current";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import {
  contactIdentities,
  contacts,
  graphEdges,
  interactions,
  niches,
  orgs,
  simulationAgents,
  simulationRuns,
  simulationTranscripts,
  variants,
} from "@/lib/db/schema";
import { getActivePersona } from "@/lib/db/queries/personas";
import { accountLabelForModel, contactNameForModel, NAME_NOT_KNOWN } from "@/lib/privacy/contact-labels";
import { pickCurrentEmployerCandidate, resolveContactCareerSummary } from "@/lib/db/queries/contact-employments";
import { resolveContactProfile } from "@/lib/db/queries/resolve-contact-profile";
import { isNotProposed } from "@/lib/db/queries/interaction-proposals";
import { DEFAULT_SAMPLE_SIZE } from "@/lib/launches-display";
import { isContactArchived } from "@/lib/db/contact-archive";
import { resolveSurvivingContactId } from "@/lib/contacts/dedupe/merge";
import { getLaunchById } from "@/lib/db/queries/launches";
import { getVariantById } from "@/lib/db/queries/variants";
import {
  listCalibrationsForRun,
  serializeCalibration,
} from "@/lib/db/queries/calibrations";
import { assertSimulationOutcome } from "@/lib/db/simulation-outcomes";
import {
  assertEngagementScore,
  assertPredictionConfidence,
  normalizePredictedMetrics,
  parsePredictedActions,
} from "@/lib/db/simulation-validation";
import { resolvePredictedScoreFromMetrics } from "@/lib/db/simulation-scoring";
import {
  SimulationAgentOwnershipError,
  SimulationRunStateError,
  SimulationScopeError,
} from "@/lib/db/queries/simulation-errors";
import type { PaginatedResult, SimulationAgent, SimulationRun, Variant } from "@/lib/db/types";
import { pageOffset } from "@/lib/pagination";

export type PopulationSpec = {
  contactIds?: string[];
  nicheIds?: string[];
  orgIds?: string[];
  sampleSize?: number;
  seed?: number;
};

export type CreateSimulationRunInput = {
  variantId: string;
  populationSpec?: PopulationSpec;
  batchId?: string | null;
  predictionModel?: string | null;
  config?: Record<string, unknown>;
  workflowRunId?: string | null;
  source?: "agent" | "workflow";
};

export type SimulationAgentWithGrounding = Omit<
  SimulationAgent,
  "grounding" | "predictedActions"
> & {
  grounding: Record<string, unknown>;
  predictedActions: Record<string, unknown>[] | Record<string, unknown>;
  transcript?: SimulationAgentTranscript | null;
};

export type SimulationAgentTranscript = {
  content: unknown;
  byteSize: number;
  tokenCount: number | null;
};

export type CreateSimulationRunResult = {
  run: SimulationRun;
  agents: SimulationAgentWithGrounding[];
};

export type SimulationAgentResultInput = {
  agentId: string;
  engagementScore?: number | null;
  outcome?: string | null;
  predictedActions?: Record<string, unknown>[] | Record<string, unknown>;
  transcript?: unknown;
};

export type CompleteSimulationRunInput = {
  status?: "completed" | "failed" | "cancelled";
  predictedScore?: number;
  predictionConfidence?: number;
  predictedMetrics?: Record<string, unknown>;
  error?: string;
};

const TERMINAL_STATUSES = new Set<SimulationRun["status"]>([
  "completed",
  "failed",
  "cancelled",
]);

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

function parseJsonRecord(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export type NamedContact = { id: string; name: string; isArchived: boolean };

/** Merges in a row that are followed for a named contact: more than come about, and an end for a circle. */
const NAMED_CONTACT_MERGE_HOPS = 1_000;

/**
 * The contacts that a launch names one by one, as they are today: a merged one as the contact it was
 * merged into, each once. `missing` counts those that aren't in Signals.
 */
export function findNamedContacts(contactIds: string[]): { contacts: NamedContact[]; missing: number } {
  const ids = [...new Set(contactIds.map((id) => resolveSurvivingContactId(id, NAMED_CONTACT_MERGE_HOPS)))];
  const found = ids.flatMap((id): NamedContact[] => {
    const row = db
      .select({ name: contacts.name, metadata: contacts.metadata })
      .from(contacts)
      .where(eq(contacts.id, id))
      .get();
    return row ? [{ id, name: row.name, isArchived: isContactArchived(row.metadata) }] : [];
  });
  return { contacts: found, missing: ids.length - found.length };
}

/** Whom a simulation takes of the contacts that a launch names. Anything but a list of IDs stays as it is. */
function namedContactIds(stored: string[] | undefined): string[] | undefined {
  if (!Array.isArray(stored) || !stored.every((id) => typeof id === "string")) return stored;
  return findNamedContacts(stored).contacts.flatMap((contact) => (contact.isArchived ? [] : [contact.id]));
}

/** Everyone a launch's audience names, before the sample is taken. */
export function listLaunchAudienceContactIds(audienceSpec: string | null | undefined): string[] {
  return listPopulationContactIds(mergePopulationSpec(undefined, audienceSpec));
}

function mergePopulationSpec(
  explicit: PopulationSpec | undefined,
  launchAudienceSpec: string | null | undefined,
): PopulationSpec {
  const fromLaunch = parseJsonRecord(launchAudienceSpec) as PopulationSpec;
  return {
    contactIds: explicit?.contactIds ?? namedContactIds(fromLaunch.contactIds),
    nicheIds: explicit?.nicheIds ?? fromLaunch.nicheIds,
    orgIds: explicit?.orgIds ?? fromLaunch.orgIds,
    sampleSize: explicit?.sampleSize ?? fromLaunch.sampleSize,
    seed: explicit?.seed ?? fromLaunch.seed,
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleContactIds(contactIds: string[], sampleSize: number, seed?: number): string[] {
  if (contactIds.length <= sampleSize) return contactIds;
  const rng = mulberry32(seed ?? Date.now());
  const scored = contactIds.map((id) => ({ id, score: rng() }));
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, sampleSize).map((row) => row.id);
}

/**
 * A deletion takes the contact's links with it since #8. A link that an earlier one left can still be
 * there. A condition and not a join, so that the order of the people, and with it the choice for a
 * seed, stays the same.
 */
function linkedContactExists(): SQL {
  return exists(db.select({ id: contacts.id }).from(contacts).where(eq(contacts.id, graphEdges.srcId)));
}

function contactsForNiches(nicheIds: string[]): string[] {
  if (nicheIds.length === 0) return [];
  return db
    .select({ contactId: graphEdges.srcId })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "belongs_to_niche"),
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.dstType, "niche"),
        eq(graphEdges.scope, "shared"),
        inArray(graphEdges.dstId, nicheIds),
        linkedContactExists(),
      ),
    )
    .all()
    .map((row) => row.contactId);
}

function contactsForOrgs(orgIds: string[]): string[] {
  if (orgIds.length === 0) return [];
  return db
    .select({ contactId: graphEdges.srcId })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "works_at"),
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.dstType, "org"),
        eq(graphEdges.scope, "shared"),
        inArray(graphEdges.dstId, orgIds),
        linkedContactExists(),
        worksAtLinkedSql,
      ),
    )
    .all()
    .map((row) => row.contactId);
}

/** Everyone a population names, each person once, before the sample is taken. */
export function listPopulationContactIds(spec: PopulationSpec): string[] {
  const ids = new Set<string>(spec.contactIds ?? []);
  for (const id of contactsForNiches(spec.nicheIds ?? [])) ids.add(id);
  for (const id of contactsForOrgs(spec.orgIds ?? [])) ids.add(id);
  return [...ids];
}

export function resolvePopulationContactIds(
  spec: PopulationSpec,
  launchAudienceSpec?: string | null,
): string[] {
  const merged = mergePopulationSpec(spec, launchAudienceSpec);
  const sampleSize = merged.sampleSize ?? DEFAULT_SAMPLE_SIZE;
  return sampleContactIds(listPopulationContactIds(merged), sampleSize, merged.seed);
}

function primaryOrgIdForContact(contactId: string): string | undefined {
  const edges = db
    .select({ orgId: graphEdges.dstId })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "works_at"),
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.srcId, contactId),
        eq(graphEdges.dstType, "org"),
        eq(graphEdges.scope, "shared"),
        // Only a current employer grounds the agent; a former one is history, not a fallback.
        worksAtLinkedSql,
      ),
    )
    // Among several current employers, the one contact.company names; then the most recently
    // seen, then a stable id order.
    .orderBy(desc(graphEdges.lastSeenAt), asc(graphEdges.id))
    .all();
  const edge = pickCurrentEmployerCandidate(contactId, edges, (row) => row.orgId);
  return edge?.orgId;
}

function sharedNichesForContact(
  contactId: string,
): { name: string; nicheType: string; weight: number | null }[] {
  const edges = db
    .select({
      nicheId: graphEdges.dstId,
      weight: graphEdges.weight,
    })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "belongs_to_niche"),
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.srcId, contactId),
        eq(graphEdges.dstType, "niche"),
        eq(graphEdges.scope, "shared"),
      ),
    )
    .all();

  const results: { name: string; nicheType: string; weight: number | null }[] = [];
  for (const edge of edges) {
    const niche = db.select().from(niches).where(eq(niches.id, edge.nicheId)).get();
    if (!niche || niche.scope !== "shared") continue;
    results.push({
      name: niche.name,
      nicheType: niche.nicheType,
      weight: edge.weight ?? null,
    });
  }
  return results;
}

function sharedInteractionCount(contactId: string): number {
  return (
    db
      .select({ value: count() })
      .from(interactions)
      .where(and(eq(interactions.contactId, contactId), eq(interactions.scope, "shared"), isNotProposed()))
      .get()?.value ?? 0
  );
}

/** Public-grounding projection — §8.2 allowlist; the only simulation CRM read surface. */
export function assembleAgentGrounding(contactId: string): Record<string, unknown> {
  const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
  if (!contact) {
    throw new Error(`Contact not found: ${contactId}`);
  }

  const identityRows = db
    .select()
    .from(contactIdentities)
    .where(eq(contactIdentities.contactId, contactId))
    .all();

  const identities = identityRows.map((identity) => ({
      platform: identity.platform,
      platformHandle: accountLabelForModel(identity.platform, identity.platformHandle),
      displayName: accountLabelForModel(identity.platform, identity.displayName),
      bio: identity.bio,
      isVerified: identity.isVerified,
      followersCount: identity.followersCount,
      followingCount: identity.followingCount,
      postsCount: identity.postsCount,
      platformCreatedAt: identity.platformCreatedAt,
    }));

  const profile = resolveContactProfile({ identities: identityRows });

  const persona = getActivePersona(contactId);
  const personaFields =
    persona && persona.scope === "shared"
      ? {
          archetype: persona.archetype,
          tone: persona.tone,
          summary: persona.summary,
          interests: JSON.parse(persona.interests ?? "[]") as string[],
          conversionTriggers: JSON.parse(persona.conversionTriggers ?? "[]") as string[],
          engagementFormats: JSON.parse(persona.engagementFormats ?? "[]") as string[],
        }
      : null;

  const orgId = primaryOrgIdForContact(contactId);
  let orgFields: Record<string, unknown> | null = null;
  if (orgId) {
    const org = db.select().from(orgs).where(eq(orgs.id, orgId)).get();
    if (org && org.scope === "shared") {
      orgFields = {
        name: org.name,
        orgType: org.orgType,
        domain: org.domain,
        description: org.description,
      };
    }
  }

  const career = resolveContactCareerSummary(contactId);

  return {
    contact: {
      name: contactNameForModel(contact.name) ?? NAME_NOT_KNOWN,
      title: career.title,
      company: career.company,
      location: profile.location,
      bio: profile.bio,
    },
    identities,
    persona: personaFields,
    org: orgFields,
    niches: sharedNichesForContact(contactId),
    interactions: { sharedCount: sharedInteractionCount(contactId) },
  };
}

function assertSharedLaunchForVariant(variantId: string): void {
  const variant = getVariantById(variantId);
  if (!variant) {
    throw new Error(`Variant not found: ${variantId}`);
  }
  const launch = getLaunchById(variant.launchId);
  if (!launch) {
    throw new Error(`Launch not found: ${variant.launchId}`);
  }
  if (launch.scope !== "shared") {
    throw new SimulationScopeError(
      "Simulation requires a shared launch — mark the launch shared, or keep it out of the Wind Tunnel",
    );
  }
}

function materializeAgents(
  runId: string,
  contactIds: string[],
): SimulationAgentWithGrounding[] {
  return contactIds.map((contactId) => {
    const persona = getActivePersona(contactId);
    const personaId = persona && persona.scope === "shared" ? persona.id : null;
    const grounding = assembleAgentGrounding(contactId);
    const agentId = nanoid();

    db.insert(simulationAgents)
      .values({
        id: agentId,
        simulationRunId: runId,
        contactId,
        orgId: primaryOrgIdForContact(contactId) ?? null,
        contactPersonaId: personaId,
        grounding: JSON.stringify(grounding),
      })
      .run();

    const agent = db.select().from(simulationAgents).where(eq(simulationAgents.id, agentId)).get()!;
    const { grounding: groundingRaw, predictedActions: predictedActionsRaw, ...rest } = agent;
    return {
      ...rest,
      grounding,
      predictedActions: parsePredictedActions(predictedActionsRaw),
    };
  });
}

export function createSimulationRun(input: CreateSimulationRunInput): CreateSimulationRunResult {
  return db.transaction(() => {
    assertSharedLaunchForVariant(input.variantId);
    const variant = getVariantById(input.variantId)!;
    const launch = getLaunchById(variant.launchId)!;
    const populationSpec = mergePopulationSpec(input.populationSpec, launch.audienceSpec);
    const contactIds = resolvePopulationContactIds(populationSpec, launch.audienceSpec);
    const runId = nanoid();

    db.insert(simulationRuns)
      .values({
        id: runId,
        variantId: input.variantId,
        batchId: input.batchId ?? null,
        status: "pending",
        populationSpec: JSON.stringify(populationSpec),
        agentCount: contactIds.length,
        predictionModel: input.predictionModel ?? null,
        config: JSON.stringify(input.config ?? {}),
        scope: "shared",
        source: input.source ?? "agent",
        workflowRunId: input.workflowRunId ?? null,
      })
      .run();

    const agents = materializeAgents(runId, contactIds);
    const run = db.select().from(simulationRuns).where(eq(simulationRuns.id, runId)).get()!;
    return { run, agents };
  });
}

export function startSimulationRun(runId: string): SimulationRun {
  const run = db.select().from(simulationRuns).where(eq(simulationRuns.id, runId)).get();
  if (!run) {
    throw new Error(`Simulation run not found: ${runId}`);
  }
  if (run.status === "running") return run;
  if (run.status !== "pending") {
    throw new SimulationRunStateError(
      `Cannot start simulation run in status '${run.status}' — expected 'pending'`,
    );
  }

  const now = nowUnix();
  db.update(simulationRuns)
    .set({ status: "running", startedAt: now, updatedAt: now })
    .where(eq(simulationRuns.id, runId))
    .run();

  return db.select().from(simulationRuns).where(eq(simulationRuns.id, runId)).get()!;
}

/** Agent-tool path: create + start atomically (§4.4a). */
export function createAndStartSimulationRun(
  input: CreateSimulationRunInput,
): CreateSimulationRunResult {
  return db.transaction(() => {
    const created = createSimulationRun({ ...input, source: input.source ?? "agent" });
    const run = startSimulationRun(created.run.id);
    return { run, agents: created.agents };
  });
}

function parseAgentTranscript(
  row: typeof simulationTranscripts.$inferSelect | undefined,
): SimulationAgentTranscript | null {
  if (!row) return null;
  try {
    return {
      content: JSON.parse(row.content) as unknown,
      byteSize: row.byteSize,
      tokenCount: row.tokenCount,
    };
  } catch {
    return {
      content: [],
      byteSize: row.byteSize,
      tokenCount: row.tokenCount,
    };
  }
}

function upsertAgentTranscript(agentId: string, transcript: unknown): void {
  const content = JSON.stringify(transcript);
  const byteSize = Buffer.byteLength(content, "utf8");
  const tokenCount =
    typeof transcript === "object" &&
    transcript !== null &&
    "tokenCount" in transcript &&
    typeof (transcript as { tokenCount?: unknown }).tokenCount === "number"
      ? (transcript as { tokenCount: number }).tokenCount
      : null;

  const existing = db
    .select()
    .from(simulationTranscripts)
    .where(eq(simulationTranscripts.simulationAgentId, agentId))
    .get();

  if (existing) {
    db.update(simulationTranscripts)
      .set({ content, byteSize, tokenCount })
      .where(eq(simulationTranscripts.id, existing.id))
      .run();
    return;
  }

  db.insert(simulationTranscripts)
    .values({
      id: nanoid(),
      simulationAgentId: agentId,
      content,
      byteSize,
      tokenCount,
    })
    .run();
}

function parseAgentGrounding(
  agent: SimulationAgent,
  opts?: { includeTranscript?: boolean },
): SimulationAgentWithGrounding {
  const { grounding: groundingRaw, predictedActions: predictedActionsRaw, ...rest } = agent;
  const transcriptRow = opts?.includeTranscript
    ? db
        .select()
        .from(simulationTranscripts)
        .where(eq(simulationTranscripts.simulationAgentId, agent.id))
        .get()
    : undefined;

  return {
    ...rest,
    grounding: parseJsonRecord(groundingRaw),
    predictedActions: parsePredictedActions(predictedActionsRaw),
    ...(opts?.includeTranscript
      ? { transcript: parseAgentTranscript(transcriptRow) }
      : {}),
  };
}

export function listSimulationRuns(opts?: {
  variantId?: string;
  launchId?: string;
  batchId?: string;
  status?: SimulationRun["status"];
  page?: number;
  pageSize?: number;
}): PaginatedResult<SimulationRun> {
  const page = opts?.page ?? 1;
  const pageSize = opts?.pageSize ?? 20;
  const conditions: SQL[] = [];

  if (opts?.variantId) {
    conditions.push(eq(simulationRuns.variantId, opts.variantId));
  }
  if (opts?.batchId) {
    conditions.push(eq(simulationRuns.batchId, opts.batchId));
  }
  if (opts?.status) {
    conditions.push(eq(simulationRuns.status, opts.status));
  }
  if (opts?.launchId) {
    conditions.push(eq(variants.launchId, opts.launchId));
  }

  const where = conditions.length ? and(...conditions) : undefined;

  const countFrom = opts?.launchId
    ? db
        .select({ value: count() })
        .from(simulationRuns)
        .innerJoin(variants, eq(simulationRuns.variantId, variants.id))
    : db.select({ value: count() }).from(simulationRuns);

  const total = countFrom.where(where).get()?.value ?? 0;

  const rows = opts?.launchId
    ? db
        .select({ run: simulationRuns })
        .from(simulationRuns)
        .innerJoin(variants, eq(simulationRuns.variantId, variants.id))
        .where(where)
        .orderBy(desc(simulationRuns.createdAt))
        .limit(pageSize)
        .offset(pageOffset(page, pageSize))
        .all()
    : db
        .select()
        .from(simulationRuns)
        .where(where)
        .orderBy(desc(simulationRuns.createdAt))
        .limit(pageSize)
        .offset(pageOffset(page, pageSize))
        .all();

  const data = rows.map((row) => ("run" in row ? row.run : row) as SimulationRun);
  return { data, total };
}

export function getSimulationRun(
  id: string,
  opts?: { includeAgents?: boolean; includeTranscripts?: boolean; includeCalibration?: boolean },
): (SimulationRun & {
  agents?: SimulationAgentWithGrounding[];
  latestCalibration?: ReturnType<typeof serializeCalibration>;
  calibrations?: ReturnType<typeof serializeCalibration>[];
}) | undefined {
  const run = db.select().from(simulationRuns).where(eq(simulationRuns.id, id)).get();
  if (!run) return undefined;

  const calibrationFields = opts?.includeCalibration
    ? (() => {
        const rows = listCalibrationsForRun(run.id);
        const calibrations = rows.map((row) => serializeCalibration(row));
        const latestCalibration = calibrations[0];
        return {
          ...(latestCalibration ? { latestCalibration } : {}),
          calibrations,
        };
      })()
    : {};

  if (!opts?.includeAgents) {
    return { ...run, ...calibrationFields };
  }

  const agents = db
    .select()
    .from(simulationAgents)
    .where(eq(simulationAgents.simulationRunId, id))
    .all()
    .map((agent) =>
      parseAgentGrounding(agent, { includeTranscript: opts?.includeTranscripts }),
    );

  return { ...run, agents, ...calibrationFields };
}

/** Tri-state transcript lookup for lazy-load REST route (ui-4.1 §4.7). */
export function getSimulationAgentTranscript(
  runId: string,
  agentId: string,
): SimulationAgentTranscript | null | undefined {
  const agent = db
    .select()
    .from(simulationAgents)
    .where(
      and(eq(simulationAgents.simulationRunId, runId), eq(simulationAgents.id, agentId)),
    )
    .get();
  if (!agent) return undefined;

  const transcriptRow = db
    .select()
    .from(simulationTranscripts)
    .where(eq(simulationTranscripts.simulationAgentId, agentId))
    .get();

  return parseAgentTranscript(transcriptRow);
}

function assertRunIsRunning(run: SimulationRun): void {
  if (run.status !== "running") {
    throw new SimulationRunStateError(
      `Simulation run must be 'running' — current status is '${run.status}'`,
    );
  }
}

function projectVariantFromRunIfLatest(run: SimulationRun, now: number): void {
  if (run.status !== "completed") return;

  const latest = db
    .select()
    .from(simulationRuns)
    .where(
      and(eq(simulationRuns.variantId, run.variantId), eq(simulationRuns.status, "completed")),
    )
    .orderBy(desc(simulationRuns.completedAt), desc(simulationRuns.id))
    .get();

  if (!latest || latest.id !== run.id) return;

  const variant = getVariantById(run.variantId);
  if (!variant) return;

  const variantUpdate: {
    predictedScore: number | null;
    predictionConfidence: number | null;
    predictedMetrics: string;
    predictionModel: string | null;
    simulatedAt: number | null;
    status?: Variant["status"];
    updatedAt: number;
  } = {
    predictedScore: run.predictedScore,
    predictionConfidence: run.predictionConfidence,
    predictedMetrics: run.predictedMetrics ?? "{}",
    predictionModel: run.predictionModel,
    simulatedAt: run.completedAt,
    updatedAt: now,
  };

  if (variant.status === "draft") {
    variantUpdate.status = "simulated";
  }

  db.update(variants).set(variantUpdate).where(eq(variants.id, run.variantId)).run();
}

export function recordSimulationAgentResults(
  runId: string,
  results: SimulationAgentResultInput[],
): void {
  const run = db.select().from(simulationRuns).where(eq(simulationRuns.id, runId)).get();
  if (!run) {
    throw new Error(`Simulation run not found: ${runId}`);
  }
  assertRunIsRunning(run);

  if (results.length === 0) return;

  db.transaction(() => {
    for (const result of results) {
      const agent = db
        .select()
        .from(simulationAgents)
        .where(eq(simulationAgents.id, result.agentId))
        .get();

      if (!agent || agent.simulationRunId !== runId) {
        throw new SimulationAgentOwnershipError(
          `Agent ${result.agentId} does not belong to simulation run ${runId}`,
        );
      }

      const outcome =
        result.outcome === undefined || result.outcome === null
          ? agent.outcome
          : assertSimulationOutcome(result.outcome);

      const predictedActions =
        result.predictedActions === undefined
          ? agent.predictedActions
          : JSON.stringify(result.predictedActions);

      let engagementScore = agent.engagementScore;
      if (result.engagementScore !== undefined) {
        engagementScore =
          result.engagementScore === null
            ? null
            : assertEngagementScore(result.engagementScore);
      }

      db.update(simulationAgents)
        .set({
          engagementScore,
          outcome,
          predictedActions,
        })
        .where(eq(simulationAgents.id, result.agentId))
        .run();

      if (result.transcript !== undefined) {
        upsertAgentTranscript(result.agentId, result.transcript);
      }
    }
  });
}

export function completeSimulationRun(
  runId: string,
  input: CompleteSimulationRunInput = {},
): SimulationRun {
  const run = db.select().from(simulationRuns).where(eq(simulationRuns.id, runId)).get();
  if (!run) {
    throw new Error(`Simulation run not found: ${runId}`);
  }

  const targetStatus = input.status ?? "completed";
  const now = nowUnix();

  if (TERMINAL_STATUSES.has(run.status)) {
    if (run.status === targetStatus) {
      return run;
    }
    throw new SimulationRunStateError(
      `Cannot transition simulation run from '${run.status}' to '${targetStatus}'`,
    );
  }

  if (targetStatus === "completed") {
    if (run.status !== "running") {
      throw new SimulationRunStateError(
        `Cannot complete simulation run in status '${run.status}' — expected 'running'`,
      );
    }
    if (input.predictedScore === undefined || input.predictionConfidence === undefined) {
      throw new SimulationRunStateError(
        "Completing a simulation run requires predictedScore and predictionConfidence",
      );
    }
    if (input.predictedMetrics === undefined) {
      throw new SimulationRunStateError(
        "Completing a simulation run requires predictedMetrics (engagement_metrics keyspace) for engagement-v1 score alignment",
      );
    }

    const predictionConfidence = assertPredictionConfidence(input.predictionConfidence);
    const predictedMetrics = normalizePredictedMetrics(input.predictedMetrics);
    const predictedScore = resolvePredictedScoreFromMetrics(
      predictedMetrics,
      input.predictedScore,
    );

    db.transaction(() => {
      db.update(simulationRuns)
        .set({
          status: "completed",
          predictedScore,
          predictionConfidence,
          predictedMetrics: JSON.stringify(predictedMetrics),
          completedAt: now,
          updatedAt: now,
          error: null,
        })
        .where(eq(simulationRuns.id, runId))
        .run();

      const completed = db.select().from(simulationRuns).where(eq(simulationRuns.id, runId)).get()!;
      projectVariantFromRunIfLatest(completed, now);
    });
  } else if (targetStatus === "failed") {
    if (run.status !== "pending" && run.status !== "running") {
      throw new SimulationRunStateError(
        `Cannot fail simulation run in status '${run.status}'`,
      );
    }
    if (!input.error) {
      throw new SimulationRunStateError("Failing a simulation run requires error");
    }
    db.update(simulationRuns)
      .set({
        status: "failed",
        error: input.error,
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(simulationRuns.id, runId))
      .run();
  } else if (targetStatus === "cancelled") {
    if (run.status !== "pending" && run.status !== "running") {
      throw new SimulationRunStateError(
        `Cannot cancel simulation run in status '${run.status}'`,
      );
    }
    db.update(simulationRuns)
      .set({
        status: "cancelled",
        error: input.error ?? run.error,
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(simulationRuns.id, runId))
      .run();
  } else {
    throw new SimulationRunStateError(`Unsupported terminal status: ${targetStatus}`);
  }

  return db.select().from(simulationRuns).where(eq(simulationRuns.id, runId)).get()!;
}
