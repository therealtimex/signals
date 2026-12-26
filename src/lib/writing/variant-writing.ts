import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db, type DbRunner } from "@/lib/db/client";
import { contentItems, graphEdges, launches, mediaAssets, variants } from "@/lib/db/schema";
import type { Variant } from "@/lib/db/types";
import { resolveTargetById } from "@/lib/db/queries/platform-targets";
import { AgentToolError } from "@/lib/agent-tools/types";
import { deriveAuditVerdict, deriveRiskTier, validateAuditFindingSemantics } from "@/lib/writing/audit";
import { getSurfaceCapabilities, needsExplicitApproval } from "@/lib/writing/capabilities";
import { isAssistOnlyIntent } from "@/lib/writing/writing-intent";
import { assertWritingIntentAuthority } from "@/lib/writing/writing-intent-authority";
import { xReplySourceId } from "@/lib/writing/x-reply-source";
import {
  type ApprovalState,
  type LaunchWriting,
  type VariantGeneration,
  type VariantWriting,
  type AuthoritativeVariantWritingInput,
  authoritativeVariantWritingInputSchema,
  completeLaunchWritingSchema,
  variantGenerationSchema,
  variantWritingInputSchema,
  variantWritingSchema,
} from "@/lib/writing/contracts";
import { canonicalJson, computeAuditInputHash } from "@/lib/writing/hash";
import { newWritingId } from "@/lib/writing/ids";
import { syncVariantLineageEdges, type LineageEdgeSummary } from "@/lib/writing/lineage";
import { resolveRepostOf } from "@/lib/writing/repost-source";
import { REPOST_SURFACE } from "@/lib/writing/surfaces";
import { recordPrivateEntries } from "@/lib/writing/text-judgement-record";
import { resolveVoiceProfile } from "@/lib/writing/voice-profile-store";
import type { WritingAuditPersonality, VariantPersonalitySnapshot } from "@/lib/writing/personality-lineage";
import {
  PERSONALITY_SOURCE_STALE_FINDING_CODE,
  personalitySourceStaleFinding,
} from "@/lib/writing/personality-lineage";
import { revokeWritingVariantWithRunner } from "@/lib/writing/personality-revocation";

type PersistInput = {
  id?: string;
  launchId: string;
  label?: string | null;
  body?: string | null;
  status?: Variant["status"];
  predictedScore?: number | null;
  predictionConfidence?: number | null;
  predictedMetrics?: Record<string, unknown>;
  predictionModel?: string | null;
  simulatedAt?: number | null;
  generationMetadata?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

export type PersistPersonalityContext = {
  snapshot: VariantPersonalitySnapshot;
  auditPersonality: WritingAuditPersonality | null;
};

const PUBLISH_LANE_STATUSES = new Set(["queued", "publishing", "published", "scheduled"]);

function object(value: unknown): Record<string, unknown> {
  if (typeof value === "string") { try { return object(JSON.parse(value)); } catch { return {}; } }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function fail(message: string, reason: string, path?: (string | number)[]): never {
  throw new AgentToolError("VALIDATION_ERROR", message, { reason, ...(path ? { path } : {}) });
}

function readGeneration(variant: Variant | undefined): VariantGeneration | null {
  const parsed = variantGenerationSchema.safeParse(object(variant?.generationMetadata));
  return parsed.success ? parsed.data : null;
}

export function isWritingVariant(variant: Variant | undefined): boolean {
  return readGeneration(variant) !== null;
}

function findByRequestHash(
  runner: DbRunner,
  launchId: string,
  requestHash: string,
): Variant | undefined {
  return runner.select().from(variants).where(eq(variants.launchId, launchId)).all()
    .find((variant) => readGeneration(variant)?.requestHash === requestHash);
}

export function deriveHard(input: { units: VariantWriting["units"]; media?: { assetIds: string[] }; limit: number }) {
  const text = input.units.texts.join("\n");
  return {
    units: input.units.count,
    chars: input.units.chars,
    limit: input.limit,
    hashtags: (text.match(/(^|\s)#[\p{L}\p{N}_]+/gu) ?? []).length,
    links: (text.match(/https?:\/\/\S+/g) ?? []).length,
    mediaCount: input.media?.assetIds.length ?? 0,
  };
}

/**
 * Surfaces whose limit is not the platform default.
 *
 * A DM is not a post: X allows 10k characters in a direct message and 280 in a reply, so a single
 * per-platform default would audit every nurture message against the wrong ceiling. Mirrored in
 * `.claude/skills/signals-writing/scripts/writing-cli.cjs`; the skill parity test pins the pair.
 */
const SURFACE_HARD_LIMITS: Record<string, number> = {
  "x/direct_message": 10_000,
  "linkedin/comment": 1_250,
  "linkedin/direct_message": 8_000,
  "facebook/comment": 8_000,
  "facebook/direct_message": 20_000,
};

export function hardLimit(surface: string): number {
  const explicit = SURFACE_HARD_LIMITS[surface];
  if (explicit !== undefined) return explicit;
  if (surface.startsWith("x/")) return 280;
  if (surface.startsWith("linkedin/")) return 3_000;
  if (surface.startsWith("facebook/")) return 63_206;
  if (surface.startsWith("threads/")) return 500;
  if (surface.startsWith("instagram/")) return 2_200;
  if (surface.startsWith("tiktok/")) return 4_000;
  if (surface === "youtube/title") return 100;
  return 5_000;
}

function auditComparable(audit: Record<string, unknown>) {
  const { id: _id, variantId: _variantId, inputHash: _inputHash, ...rest } = audit;
  return rest;
}

function sameHard(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return ["units", "limit", "hashtags", "links", "mediaCount"].every((key) => a[key] === b[key]) &&
    JSON.stringify(a.chars) === JSON.stringify(b.chars);
}

function approvalFor(input: {
  audit: VariantWriting["audit"];
  launch: LaunchWriting;
  spine: NonNullable<LaunchWriting["spine"]>;
  targetKind?: string;
  existing?: VariantWriting;
  unchanged: boolean;
  now: number;
  staleReason?: ApprovalState["revokedReason"];
  /** True for a draft composed under an `assist_only` writing intent (#410), and for a repost (#563). */
  onlyByUser: boolean;
}): ApprovalState {
  const riskTier = input.audit ? deriveRiskTier(input.audit, input.spine, input.targetKind) : "low";
  // An assist-only proposal pins `explicit`: a workspace-wide `auto_low_risk` policy must not
  // approve a touchpoint on the operator's behalf (#377).
  const policy: ApprovalState["policy"] = input.onlyByUser ? "explicit" : input.launch.approvalPolicy;
  if (input.unchanged && input.existing?.approval && input.existing.audit?.id === input.audit?.id) {
    return { ...input.existing.approval, riskTier, policy };
  }
  if (input.existing?.approval.state === "approved") {
    return {
      ...input.existing.approval,
      state: "revoked",
      riskTier,
      policy,
      auditId: input.audit?.id,
      at: input.now,
      revokedReason: input.staleReason ?? "audit_stale",
    };
  }
  if (input.audit && policy === "auto_low_risk" && riskTier === "low" && input.audit.verdict !== "block") {
    return { schemaVersion: 1, state: "approved", riskTier, policy, auditId: input.audit.id, by: "policy", at: input.now };
  }
  return { schemaVersion: 1, state: "pending", riskTier, policy, ...(input.audit ? { auditId: input.audit.id } : {}) };
}

function exactSurfaceUnits(surface: string, count: number): boolean {
  return surface === "x/thread" || surface === "threads/thread" ? count >= 2 : count === 1;
}

function validateCrossDocuments(input: {
  variantId: string;
  body?: string | null;
  writing: AuthoritativeVariantWritingInput;
  generation: VariantGeneration;
  launch: LaunchWriting;
}, runner: DbRunner) {
  const spine = input.launch.spine;
  if (!spine) fail("Launch has no writing spine", "launch_not_writing");
  if (input.writing.spine.id !== spine.id || input.writing.spine.hash !== spine.hash) fail("Variant spine does not match launch", "spine_mismatch", ["metadata", "writing", "spine"]);
  if (!input.writing.surface.startsWith(`${input.writing.platform}/`)) fail("Surface does not match platform", "surface_platform_mismatch");
  if (!exactSurfaceUnits(input.writing.surface, input.writing.units.count)) fail("Surface has invalid ordered units", "thread_units", ["metadata", "writing", "units"]);
  if (input.body !== undefined && input.body !== null && input.body !== input.writing.units.texts[0]) fail("body must equal ordered unit 0", "body_units_mismatch", ["body"]);
  const claimIds = new Set(spine.claims.map((claim) => claim.id));
  const sourceIds = new Set(spine.sources.map((source) => source.id));
  for (const [index, claim] of input.writing.claimMap.entries()) if (!claimIds.has(claim.claimId)) fail("Claim map references an unknown claim", "claim_unknown", ["metadata", "writing", "claimMap", index, "claimId"]);
  for (const [index, sourceId] of input.writing.lineage.sourceIds.entries()) if (!sourceIds.has(sourceId)) fail("Lineage references an unknown source", "lineage_source_unknown", ["metadata", "writing", "lineage", "sourceIds", index]);
  // The ask may lean on evidence only through the spine (#549, spec §6.3): an evidenced customer
  // pain must be a spine claim, never an assertion the draft makes on its own.
  const ask = input.writing.intent?.ask;
  if (ask?.customerPain.status === "evidenced") {
    for (const [index, claimId] of ask.customerPain.claimIds.entries()) if (!claimIds.has(claimId)) fail("Ask customer pain references an unknown claim", "ask_claim_unknown", ["metadata", "writing", "intent", "ask", "customerPain", "claimIds", index]);
  }
  for (const [index, sourceId] of (ask?.evidenceSourceIds ?? []).entries()) if (!sourceIds.has(sourceId)) fail("Ask evidence references an unknown source", "ask_source_unknown", ["metadata", "writing", "intent", "ask", "evidenceSourceIds", index]);
  for (const ref of [input.writing.lineage.derivedFromVariantId, input.writing.lineage.adaptedFromVariantId].filter(Boolean) as string[]) {
    if (!runner.select({ id: variants.id }).from(variants).where(eq(variants.id, ref)).get()) throw new AgentToolError("NOT_FOUND", `Lineage variant not found: ${ref}`, { reason: "lineage_ref_not_found" });
  }
  if (input.writing.lineage.adaptedFromContentItemId && !runner.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.id, input.writing.lineage.adaptedFromContentItemId)).get()) throw new AgentToolError("NOT_FOUND", `Lineage content item not found: ${input.writing.lineage.adaptedFromContentItemId}`, { reason: "lineage_ref_not_found" });
  let targetKind: string | undefined;
  if (input.writing.targetId) {
    const target = resolveTargetById(input.writing.targetId, runner);
    if (!target || target.status !== "active" || target.platform !== input.writing.platform) fail("Target must be active and match platform", "target_invalid", ["metadata", "writing", "targetId"]);
    targetKind = target.kind;
  }
  if (input.launch.voiceProfile && !input.writing.voiceProfile) fail("Launch requires its voice profile", "voice_profile_required", ["metadata", "writing", "voiceProfile"]);
  if (input.writing.voiceProfile) resolveVoiceProfile(input.writing.voiceProfile);
  for (const assetId of input.writing.media?.assetIds ?? []) if (!runner.select({ id: mediaAssets.id }).from(mediaAssets).where(eq(mediaAssets.id, assetId)).get()) throw new AgentToolError("NOT_FOUND", `Media asset not found: ${assetId}`, { reason: "media_asset_not_found" });
  if ((input.generation.mode === "humanize" || input.generation.mode === "revise") && !input.writing.lineage.derivedFromVariantId) fail(`${input.generation.mode} requires a source variant`, "lineage_ref_not_found");
  if (input.generation.mode === "adapt" && !input.writing.lineage.derivedFromVariantId && !input.writing.lineage.adaptedFromVariantId && !input.writing.lineage.adaptedFromContentItemId) fail("adapt requires a source", "lineage_ref_not_found");
  return { spine, targetKind };
}

function deriveLaunchReady(runner: DbRunner, launchId: string, launch: LaunchWriting): void {
  if (!launch.spine || launch.surfaces.length === 0) return;
  const launchRow = runner.select().from(launches).where(eq(launches.id, launchId)).get();
  if (!launchRow || ["live", "completed", "archived"].includes(launchRow.status)) return;
  const rows = runner.select().from(variants).where(eq(variants.launchId, launchId)).all();
  const complete = launch.surfaces.every((expected) => rows.some((row) => {
    const parsed = variantWritingSchema.safeParse(object(row.metadata).writing);
    if (!parsed.success || parsed.data.surface !== expected.surface || parsed.data.spine.hash !== launch.spine!.hash || !parsed.data.audit) return false;
    return parsed.data.audit.inputHash === computeAuditInputHash(row.body, parsed.data);
  }));
  if (complete) runner.update(launches).set({ status: "ready", updatedAt: Math.floor(Date.now() / 1000) }).where(eq(launches.id, launchId)).run();
}

export function persistWritingVariant(
  input: PersistInput,
  personalityContext?: PersistPersonalityContext,
  runner: DbRunner = db,
): { variant: Variant; created: boolean; lineageEdges: LineageEdgeSummary[] } {
  if (input.status === "published" || (input.status && input.status !== "draft" && input.status !== "rejected")) fail("Writing variants accept only draft or rejected status", "writing_status_invalid", ["status"]);
  const launchRow = runner.select().from(launches).where(eq(launches.id, input.launchId)).get();
  if (!launchRow) throw new AgentToolError("NOT_FOUND", `Launch not found: ${input.launchId}`);
  const launchResult = completeLaunchWritingSchema.safeParse(object(launchRow.metadata).writing);
  if (!launchResult.success || !launchResult.data.spine) fail("Launch has no valid writing spine", "launch_not_writing");
  if (!input.metadata || !Object.prototype.hasOwnProperty.call(input.metadata, "writing")) fail("Full metadata.writing is required", "writing_required", ["metadata", "writing"]);
  const writingResult = variantWritingInputSchema.safeParse(input.metadata.writing);
  if (!writingResult.success) throw new AgentToolError("VALIDATION_ERROR", "Invalid variant writing metadata", writingResult.error.flatten());
  const requestedGeneration = input.generationMetadata;
  let existing = input.id ? runner.select().from(variants).where(eq(variants.id, input.id)).get() : undefined;
  const fallbackGeneration = readGeneration(existing);
  const generationResult = variantGenerationSchema.safeParse(requestedGeneration ?? fallbackGeneration);
  if (!generationResult.success) throw new AgentToolError("VALIDATION_ERROR", "Invalid writing generation metadata", generationResult.error.flatten());
  if (!existing && !input.id) existing = findByRequestHash(runner, input.launchId, generationResult.data.requestHash);
  if (input.id && !existing) throw new AgentToolError("NOT_FOUND", `Variant not found: ${input.id}`);
  if (existing && existing.launchId !== input.launchId) fail("Variant launch cannot change", "variant_launch_mismatch", ["launchId"]);
  const existingWritingResult = variantWritingSchema.safeParse(object(existing?.metadata).writing);
  const previous = existingWritingResult.success ? existingWritingResult.data : undefined;
  const selector = writingResult.data.personality;
  if (personalityContext) {
    if (!selector || selector.bindingId !== personalityContext.snapshot.bindingId) {
      fail("Personality selector does not match the authoritative binding", "personality_binding_stale", ["metadata", "writing", "personality", "bindingId"]);
    }
  } else if (selector && selector !== null || previous?.personality) {
    fail("Personality-bound writing must use the guarded application service", "guarded_writer_required", ["metadata", "writing", "personality"]);
  }
  const authoritativeWriting: AuthoritativeVariantWritingInput = authoritativeVariantWritingInputSchema.parse({
    ...writingResult.data,
    ...(personalityContext
      ? { personality: personalityContext.snapshot }
      : selector === null
        ? { personality: null }
        : {}),
  });
  if (existing) {
    const materializedEdge = existing.contentItemId
      ? undefined
      : runner.select().from(graphEdges).where(and(
          eq(graphEdges.srcType, "variant"),
          eq(graphEdges.srcId, existing.id),
          eq(graphEdges.dstType, "content"),
          eq(graphEdges.edgeType, "materialized_as"),
        )).get();
    const contentItemId = existing.contentItemId ?? materializedEdge?.dstId;
    const item = contentItemId
      ? runner.select().from(contentItems).where(eq(contentItems.id, contentItemId)).get()
      : undefined;
    if (item && PUBLISH_LANE_STATUSES.has(item.status)) {
      throw new AgentToolError("CONFLICT", `Cannot revise a variant linked to a ${item.status} content item`, {
        reason: "variant_locked",
        contentItemId: item.id,
        status: item.status,
      });
    }
  }
  const variantId = existing?.id ?? nanoid();
  // The launch carries the server-stamped scope; every caller-supplied pointer is validated against
  // it rather than trusted to select it.
  const launchComposition = launchResult.data.composition ?? null;
  assertWritingIntentAuthority({
    standaloneReplySourceId: xReplySourceId(launchResult.data.spine?.sources ?? []),
    composition: launchComposition,
    intent: authoritativeWriting.intent,
    surface: authoritativeWriting.surface,
    platform: authoritativeWriting.platform,
    targetId: authoritativeWriting.targetId ?? null,
    workflowRunId: generationResult.data.agent.workflowRunId,
  });
  const { spine, targetKind } = validateCrossDocuments({ variantId, body: input.body, writing: authoritativeWriting, generation: generationResult.data, launch: launchResult.data }, runner);
  if (authoritativeWriting.surface === REPOST_SURFACE) {
    authoritativeWriting.repostOf = resolveRepostOf(authoritativeWriting, spine.sources, launchRow.scope);
    // The mark belongs to a view and is never stored.
    delete authoritativeWriting.repostOfRedacted;
  }
  const now = Math.floor(Date.now() / 1000);
  const inputHash = computeAuditInputHash(authoritativeWriting.units.texts[0], authoritativeWriting);
  let audit: VariantWriting["audit"] = null;
  if (authoritativeWriting.audit) {
    const expectedHard = deriveHard({ units: authoritativeWriting.units, media: authoritativeWriting.media, limit: hardLimit(authoritativeWriting.surface) });
    if (!sameHard(authoritativeWriting.audit.hard, expectedHard)) fail("Audit hard counts do not match variant", "audit_hard_mismatch", ["metadata", "writing", "audit", "hard"]);
    if (JSON.stringify(authoritativeWriting.audit.overlay) !== JSON.stringify(authoritativeWriting.overlay) || JSON.stringify(authoritativeWriting.audit.core) !== JSON.stringify(authoritativeWriting.core)) fail("Audit ruleset does not match variant", "audit_overlay_mismatch", ["metadata", "writing", "audit"]);
    const sourceStale = personalityContext?.auditPersonality?.statusAtAudit === "source_stale";
    const findings = [
      ...authoritativeWriting.audit.findings.filter(
        (finding) => finding.code !== PERSONALITY_SOURCE_STALE_FINDING_CODE,
      ),
      ...(sourceStale && personalityContext?.auditPersonality
        ? [personalitySourceStaleFinding(personalityContext.auditPersonality)]
        : []),
    ];
    const provisional = {
      ...authoritativeWriting.audit,
      findings,
      ...(personalityContext ? { personality: personalityContext.auditPersonality } : {}),
      id: previous?.audit?.inputHash === inputHash ? previous.audit.id : newWritingId("aud"),
      variantId,
      inputHash,
      hard: expectedHard,
    };
    const sameAudit = Boolean(previous?.audit && previous.audit.inputHash === inputHash && canonicalJson(auditComparable(previous.audit)) === canonicalJson(auditComparable(provisional)));
    const candidate = { ...provisional, id: sameAudit ? previous!.audit!.id : newWritingId("aud") };
    const expectedVoiceStatus = authoritativeWriting.voicePrecedence === "rules_first"
      ? "rules_first"
      : authoritativeWriting.voiceProfile
        ? "applied"
        : "none";
    if (candidate.voice.status !== expectedVoiceStatus) fail("Audit voice state does not match variant", "audit_voice_mismatch", ["metadata", "writing", "audit", "voice", "status"]);
    if (authoritativeWriting.voicePrecedence === "rules_first" && candidate.findings.some((finding) => "skippedForVoice" in finding && finding.skippedForVoice)) fail("rules_first cannot skip findings for voice", "audit_voice_mismatch", ["metadata", "writing", "audit", "findings"]);
    const semantic = validateAuditFindingSemantics(candidate);
    if (semantic) fail("Audit finding severity/class is invalid", semantic, ["metadata", "writing", "audit", "findings"]);
    const verdict = deriveAuditVerdict(candidate, spine);
    if (!sourceStale && candidate.verdict !== verdict) fail("Submitted audit verdict does not match server verdict", "audit_verdict_mismatch", ["metadata", "writing", "audit", "verdict"]);
    audit = { ...candidate, verdict };
  }
  const unchanged = Boolean(previous?.audit && audit && previous.audit.inputHash === inputHash && previous.audit.id === audit.id);
  // Surface first: the mandate survives a wrong or forged run pointer because it is a property of
  // the artifact, not of the request that created it.
  const onlyByUser = Boolean(launchComposition)
    || needsExplicitApproval(authoritativeWriting.surface)
    || isAssistOnlyIntent(authoritativeWriting.intent);
  const approval = input.status === "rejected"
    ? {
        schemaVersion: 1 as const,
        state: "rejected" as const,
        riskTier: audit ? deriveRiskTier(audit, spine, targetKind) : "low" as const,
        policy: onlyByUser ? ("explicit" as const) : launchResult.data.approvalPolicy,
        ...(audit ? { auditId: audit.id } : {}),
      }
    : approvalFor({
        audit,
        launch: launchResult.data,
        spine,
        targetKind,
        existing: previous,
        unchanged,
        now,
        onlyByUser,
        ...(previous?.audit?.personality
          && audit?.personality
          && previous.audit.personality.currentSourceHash !== audit.personality.currentSourceHash
          ? { staleReason: "personality_source_stale" as const }
          : {}),
      });
  const auditHistory = audit
    ? [{ id: audit.id, auditedAt: audit.auditedAt, verdict: audit.verdict }, ...(previous?.auditHistory ?? []).filter((entry) => entry.id !== audit!.id)].slice(0, 5)
    : (previous?.auditHistory ?? []);
  const writing: VariantWriting = variantWritingSchema.parse({
    ...authoritativeWriting,
    audit,
    auditHistory,
    approval,
    capability: { publish: getSurfaceCapabilities(authoritativeWriting.surface).publish },
    ...(previous?.materializedContentItemId ? { materializedContentItemId: previous.materializedContentItemId } : {}),
    ...(unchanged && previous?.revisionRequest ? { revisionRequest: previous.revisionRequest } : {}),
  });
  if (writing.textJudgement !== undefined) {
    const stored = runner.select({ metadata: variants.metadata }).from(variants).where(eq(variants.launchId, input.launchId)).all();
    writing.textJudgement = recordPrivateEntries(
      writing.textJudgement,
      launchRow,
      stored.map((row) => object(object(row.metadata).writing).textJudgement),
    );
  }
  const rootMetadata = { ...object(existing?.metadata), ...input.metadata, writing };
  const created = !existing;
  const variantType = writing.surface.endsWith("/thread") ? "thread" : "post";
  const labelSuffix = input.label?.trim();
  const label = labelSuffix && labelSuffix !== writing.surface ? `${writing.surface} · ${labelSuffix.replace(new RegExp(`^${writing.surface}\\s*·?\\s*`), "")}` : writing.surface;
  const status: Variant["status"] = input.status ?? (existing?.status === "selected" && !unchanged ? "draft" : (existing?.status ?? "draft"));
  if (existing) {
    runner.update(variants).set({ label, body: writing.units.texts[0], variantType, status, predictedScore: input.predictedScore ?? existing.predictedScore, predictionConfidence: input.predictionConfidence ?? existing.predictionConfidence, predictedMetrics: input.predictedMetrics ? JSON.stringify(input.predictedMetrics) : existing.predictedMetrics, predictionModel: input.predictionModel ?? existing.predictionModel, simulatedAt: input.simulatedAt ?? existing.simulatedAt, generationModel: generationResult.data.model, generationMetadata: JSON.stringify(generationResult.data), metadata: JSON.stringify(rootMetadata), updatedAt: now }).where(eq(variants.id, variantId)).run();
    if (!unchanged && existing.contentItemId) {
      const item = runner.select().from(contentItems).where(eq(contentItems.id, existing.contentItemId)).get();
      if (item?.status === "approved") runner.update(contentItems).set({ status: "draft", updatedAt: now }).where(eq(contentItems.id, item.id)).run();
    }
  } else {
    runner.insert(variants).values({ id: variantId, launchId: input.launchId, label, variantType, body: writing.units.texts[0], status, predictedScore: input.predictedScore ?? null, predictionConfidence: input.predictionConfidence ?? null, predictedMetrics: JSON.stringify(input.predictedMetrics ?? {}), predictionModel: input.predictionModel ?? null, simulatedAt: input.simulatedAt ?? null, generationModel: generationResult.data.model, generationMetadata: JSON.stringify(generationResult.data), metadata: JSON.stringify(rootMetadata) }).run();
  }
  const lineageEdges = syncVariantLineageEdges({ variantId, writing, generation: generationResult.data, spine, scope: launchRow.scope, runner });
  deriveLaunchReady(runner, input.launchId, launchResult.data);
  return { variant: runner.select().from(variants).where(eq(variants.id, variantId)).get()!, created, lineageEdges };
}

export function revokeVariantApproval(variantId: string, reason: ApprovalState["revokedReason"], note?: string) {
  const variant = db.select().from(variants).where(eq(variants.id, variantId)).get();
  if (!variant) throw new AgentToolError("NOT_FOUND", `Variant not found: ${variantId}`);
  return db.transaction((tx) => {
    const result = revokeWritingVariantWithRunner(tx, { variant, reason, note });
    if (result.blocked) throw new AgentToolError("CONFLICT", "Cannot revoke a variant in the publish lane");
    return variantWritingSchema.parse(object(tx.select().from(variants).where(eq(variants.id, variantId)).get()!.metadata).writing).approval;
  });
}

export function revokeVariantsForSpineChange(launchId: string): string[] {
  return db.transaction((tx) => {
    const revoked: string[] = [];
    for (const variant of tx.select().from(variants).where(eq(variants.launchId, launchId)).all()) {
      const parsed = variantWritingSchema.safeParse(object(variant.metadata).writing);
      if (!parsed.success || parsed.data.approval.state !== "approved") continue;
      const result = revokeWritingVariantWithRunner(tx, {
        variant,
        reason: "spine_changed",
        allowQueuedNoop: true,
      });
      if (result.mutated) revoked.push(variant.id);
    }
    return revoked;
  });
}

function writingProposalForDecision(variantId: string, runner: DbRunner = db) {
  const variant = runner.select().from(variants).where(eq(variants.id, variantId)).get();
  if (!variant) throw new AgentToolError("NOT_FOUND", `Variant not found: ${variantId}`);
  const parsed = variantWritingSchema.safeParse(object(variant.metadata).writing);
  if (!parsed.success) {
    throw new AgentToolError("VALIDATION_ERROR", "Variant is not a valid Signals writing proposal", {
      reason: "writing_metadata_invalid",
      issues: parsed.error.issues,
    });
  }
  return { variant, writing: parsed.data };
}

function assertProposalIsMutable(variant: Variant, writing: VariantWriting, runner: DbRunner): void {
  if (writing.materializedContentItemId || variant.contentItemId) {
    throw new AgentToolError("CONFLICT", "A materialized proposal cannot be changed", {
      reason: "proposal_materialized",
    });
  }
  const linked = runner.select().from(graphEdges).where(and(
    eq(graphEdges.srcType, "variant"),
    eq(graphEdges.srcId, variant.id),
    eq(graphEdges.dstType, "content"),
  )).get();
  const contentItemId = variant.contentItemId ?? linked?.dstId;
  const item = contentItemId
    ? runner.select().from(contentItems).where(eq(contentItems.id, contentItemId)).get()
    : undefined;
  if (item && PUBLISH_LANE_STATUSES.has(item.status)) {
    throw new AgentToolError("CONFLICT", `Cannot change a proposal linked to a ${item.status} content item`, {
      reason: "variant_locked",
      contentItemId: item.id,
      status: item.status,
    });
  }
}

export function rejectWritingProposal(
  variantId: string,
  input: { evidence: { kind: "ui"; route: string }; note?: string },
): Variant {
  return db.transaction((tx) => {
    const { variant, writing } = writingProposalForDecision(variantId, tx);
    assertProposalIsMutable(variant, writing, tx);
    if (writing.approval.state === "rejected" || variant.status === "rejected") return variant;
    const now = Math.floor(Date.now() / 1_000);
    const approval: ApprovalState = {
      schemaVersion: 1,
      state: "rejected",
      riskTier: writing.approval.riskTier,
      policy: writing.approval.policy,
      ...(writing.audit ? { auditId: writing.audit.id } : {}),
      by: "user",
      at: now,
      evidence: input.evidence,
      ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    };
    tx.update(variants).set({
      status: "rejected",
      metadata: JSON.stringify({
        ...object(variant.metadata),
        writing: { ...writing, approval },
      }),
      updatedAt: now,
    }).where(eq(variants.id, variant.id)).run();
    return tx.select().from(variants).where(eq(variants.id, variant.id)).get()!;
  });
}

export function requestWritingProposalRevision(
  variantId: string,
  input: { evidence: { kind: "ui"; route: string }; note: string },
): Variant {
  return db.transaction((tx) => {
    const { variant, writing } = writingProposalForDecision(variantId, tx);
    assertProposalIsMutable(variant, writing, tx);
    if (writing.approval.state === "rejected" || variant.status === "rejected") {
      throw new AgentToolError("CONFLICT", "A rejected proposal cannot be revised", {
        reason: "proposal_rejected",
      });
    }
    const now = Math.floor(Date.now() / 1_000);
    const revisionRequest = {
      schemaVersion: 1 as const,
      requestedAt: now,
      note: input.note.trim(),
      evidence: input.evidence,
    };
    const updatedWriting = variantWritingSchema.parse({ ...writing, revisionRequest });
    tx.update(variants).set({
      metadata: JSON.stringify({ ...object(variant.metadata), writing: updatedWriting }),
      updatedAt: now,
    }).where(eq(variants.id, variant.id)).run();
    return tx.select().from(variants).where(eq(variants.id, variant.id)).get()!;
  });
}
