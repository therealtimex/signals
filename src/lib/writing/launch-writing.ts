import { existsSync, readFileSync } from "node:fs";
import { getContentItem } from "@/lib/db/queries/content";
import { AgentToolError } from "@/lib/agent-tools/types";
import {
  type LaunchWritingDocument,
  launchWritingPatchSchema,
  launchWritingSchema,
  sourceRefSchema,
  userApprovalSchema,
} from "@/lib/writing/contracts";
import { computeSpineHash, sha256 } from "@/lib/writing/hash";
import { db } from "@/lib/db/client";
import {
  launchCompositionSchema,
  launchObjectiveStateSchema,
  type LaunchComposition,
  type LaunchObjectiveState,
} from "@/lib/writing/contracts";
import { resolveComposedRunAuthorityByToken } from "@/lib/writing/writing-intent-authority";

/**
 * Resolve a presented capability, or refuse the whole call.
 *
 * Presenting a token is an explicit composed-lane attempt, so a malformed, unknown, or mismatched
 * one is an error rather than a silent downgrade to ordinary writing — otherwise a real dispatch
 * whose capability failed to verify would quietly get an unscoped launch and only discover the
 * problem when its first proposal is rejected. Omitting the token remains ordinary writing.
 */
function resolvePresentedWritingScope(token: string | undefined) {
  if (token === undefined) return null;
  const authority = resolveComposedRunAuthorityByToken(db, token);
  if (!authority) {
    throw new AgentToolError("VALIDATION_ERROR", "Writing scope token is invalid or unknown", {
      reason: "writing_scope_token_invalid",
      path: ["writingScopeToken"],
    });
  }
  return authority;
}

/**
 * Stamp the server-owned composition scope onto a launch.
 *
 * Minted only from a dispatch-issued capability token. Naming a composed run in caller-owned
 * `writing.runs` deliberately does **not** mint a scope: a run id is a selector the caller can
 * choose, so honouring it would let any launch claim any composed dispatch. Immutable once stamped,
 * so a later `upsert_launch` can neither shed the mandate nor repoint the association.
 */
function stampLaunchComposition(input: {
  stored: Record<string, unknown>;
  authority: ReturnType<typeof resolvePresentedWritingScope>;
}): LaunchComposition | null {
  const existing = launchCompositionSchema.safeParse(parseObject(input.stored).composition);
  if (existing.success) return existing.data;
  if (!input.authority) return null;
  const { workflowRunId, templateId, composition, objective } = input.authority;
  return launchCompositionSchema.parse({
    schemaVersion: 1,
    workflowRunId,
    templateId,
    consumer: composition.consumer,
    mandate: composition.mandate,
    surfaces: composition.surfaces,
    stampedAt: Math.floor(Date.now() / 1000),
    ...(objective ? { objective } : {}),
  });
}

/**
 * Keep the server-owned objective observation; initialize it when the stamped scope first carries
 * an objective. A caller-supplied `objectiveState` never survives.
 */
function objectiveStateFor(
  stored: Record<string, unknown>,
  composition: LaunchComposition | null,
): LaunchObjectiveState | null {
  const existing = launchObjectiveStateSchema.safeParse(stored.objectiveState);
  if (existing.success) return existing.data;
  if (!composition?.objective) return null;
  return {
    observedSourceHash: composition.objective.sourceHash,
    observedAt: composition.stampedAt,
    status: "current",
    changedPaths: [],
  };
}

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { return parseObject(JSON.parse(value)); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function deepMerge(base: unknown, patch: unknown): unknown {
  if (
    base && patch &&
    typeof base === "object" && !Array.isArray(base) &&
    typeof patch === "object" && !Array.isArray(patch)
  ) {
    const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
      result[key] = deepMerge(result[key], value);
    }
    return result;
  }
  return patch;
}

function validation(message: string, reason: string, details?: unknown): never {
  throw new AgentToolError("VALIDATION_ERROR", message, { reason, ...(details ? { details } : {}) });
}

function normalizeApproval(
  incoming: Record<string, unknown>,
  stored: Record<string, unknown> | undefined,
  field: "contextApproval" | "outputApproval",
): Record<string, unknown> {
  const hasIncoming = Object.prototype.hasOwnProperty.call(incoming, field);
  const candidate = hasIncoming ? incoming[field] : stored?.[field];
  const parsed = userApprovalSchema.safeParse(candidate);
  const result = { ...incoming };
  delete result[field];
  if (parsed.success) result[field] = parsed.data;
  return result;
}

/** The launch's scope before this write, which decided what the caller could see, and after it. */
type LaunchScopes = { stored: "shared" | "local_only"; next: "shared" | "local_only" };

/** True when the stored source was private because of its local_only launch and the write does not mark it public. */
function keepsLaunchLocalOnly(stored: Record<string, unknown>, incomingSensitivity: Record<string, unknown>): boolean {
  const prior = parseObject(stored.sensitivity);
  return prior.level === "private" && prior.reason === "launch_local_only" && incomingSensitivity.level !== "public";
}

/**
 * Keep what the caller couldn't see (#562). `get_writing_context` leaves the excerpt and title out of
 * a hidden URL source and marks it `redacted`, so a caller that sends the entry back can't mean to
 * delete them. A key that is there, also with an empty text, still replaces the stored text. The mark
 * is part of the view and is never stored.
 *
 * Kept text stays hidden: an entry that turns the source public keeps nothing, and an approval that
 * comes without the excerpt is not taken over, because it would open a text the call doesn't have.
 */
function keepHiddenUrlText(
  sourceValue: unknown,
  storedValue: unknown,
  scopes: LaunchScopes,
): Record<string, unknown> {
  // A stored entry that is only normalized again was not sent by a caller.
  if (sourceValue === storedValue) return parseObject(sourceValue);
  const { redacted: _redacted, ...source } = parseObject(sourceValue);
  const stored = parseObject(storedValue);
  if (source.kind !== "url" || stored.kind !== "url" || source.url !== stored.url) return source;
  const priorSensitivity = parseObject(stored.sensitivity);
  const wasHidden = (scopes.stored === "local_only" || priorSensitivity.level === "private")
    && !userApprovalSchema.safeParse(priorSensitivity.contextApproval).success;
  const sensitivity = parseObject(source.sensitivity);
  const staysPrivate = scopes.next === "local_only" || sensitivity.level === "private"
    || keepsLaunchLocalOnly(stored, sensitivity);
  if (!wasHidden || !staysPrivate) return source;
  const missing = ["title", "excerpt"].filter((key) => source[key] === undefined && typeof stored[key] === "string");
  if (missing.length === 0) return source;
  if (userApprovalSchema.safeParse(sensitivity.contextApproval).success) {
    if (source.excerpt !== undefined) return source;
    delete sensitivity.contextApproval;
  }
  return { ...source, sensitivity, ...Object.fromEntries(missing.map((key) => [key, stored[key]])) };
}

function normalizeSource(
  sourceValue: unknown,
  storedValue: unknown,
  scopes: LaunchScopes,
) {
  let source = keepHiddenUrlText(sourceValue, storedValue, scopes);
  const stored = parseObject(storedValue);
  source = normalizeApproval(source, stored, "contextApproval");
  const sensitivity = normalizeApproval(
    parseObject(source.sensitivity),
    parseObject(stored.sensitivity),
    "contextApproval",
  );
  let bodyHash: string | undefined;
  let forcedReason: string | undefined;
  if (source.kind === "content_item" && typeof source.contentItemId === "string") {
    const item = getContentItem(source.contentItemId);
    if (!item) throw new AgentToolError("NOT_FOUND", `Content item not found: ${source.contentItemId}`);
    source = { ...source, contentType: item.contentType, direction: item.direction };
    bodyHash = sha256(item.body ?? "");
    if (item.contentType === "email" || item.contentType === "dm") forcedReason = "private_content_type";
    else if (item.direction === "inbound") forcedReason = "inbound";
  } else if (source.kind === "url") {
    bodyHash = sha256(typeof source.excerpt === "string" ? source.excerpt : "");
  } else if (source.kind === "note") {
    bodyHash = sha256(typeof source.text === "string" ? source.text : "");
  } else if (source.kind === "file" && typeof source.path === "string") {
    if (!existsSync(source.path)) validation("Source file cannot be read", "source_file_not_found", { path: source.path });
    bodyHash = sha256(readFileSync(source.path));
  }
  if (scopes.next === "local_only") forcedReason = "launch_local_only";
  // #554 (d): a source made private because its launch was local_only keeps that label after the
  // launch is widened; only an explicit `level: "public"` on the source clears it.
  else if (!forcedReason && keepsLaunchLocalOnly(stored, sensitivity)) forcedReason = "launch_local_only";
  const currentLevel = sensitivity.level === "private" ? "private" : "public";
  source = {
    ...source,
    ...(bodyHash ? { sha256: bodyHash } : {}),
    sensitivity: {
      ...sensitivity,
      level: forcedReason ? "private" : currentLevel,
      reason: forcedReason ?? (currentLevel === "private" ? "user_marked" : "public_default"),
    },
  };
  const parsed = sourceRefSchema.safeParse(source);
  if (!parsed.success) throw new AgentToolError("VALIDATION_ERROR", "Invalid launch source", parsed.error.flatten());
  return parsed.data;
}

function mergeById(
  incoming: unknown[],
  stored: unknown[],
  normalize: (value: unknown, prior: unknown) => unknown,
): unknown[] {
  const storedById = new Map(stored.map((entry) => [parseObject(entry).id, entry]));
  return incoming.map((entry) => normalize(entry, storedById.get(parseObject(entry).id)));
}

function stripMalformedApprovals(value: Record<string, unknown>): Record<string, unknown> {
  const writing = structuredClone(value);
  const sanitizeSources = (sources: unknown) => {
    if (!Array.isArray(sources)) return;
    for (const raw of sources) {
      const source = parseObject(raw);
      const sensitivity = parseObject(source.sensitivity);
      if (Object.prototype.hasOwnProperty.call(sensitivity, "contextApproval") && !userApprovalSchema.safeParse(sensitivity.contextApproval).success) {
        delete sensitivity.contextApproval;
        source.sensitivity = sensitivity;
      }
    }
  };
  sanitizeSources(writing.sources);
  const spine = parseObject(writing.spine);
  sanitizeSources(spine.sources);
  if (Array.isArray(spine.claims)) {
    for (const raw of spine.claims) {
      const claim = parseObject(raw);
      if (Object.prototype.hasOwnProperty.call(claim, "outputApproval") && !userApprovalSchema.safeParse(claim.outputApproval).success) delete claim.outputApproval;
    }
  }
  if (writing.spine) writing.spine = spine;
  return writing;
}

export function readLaunchWriting(metadata: unknown): LaunchWritingDocument | null {
  const parsed = launchWritingSchema.safeParse(parseObject(metadata).writing);
  return parsed.success ? parsed.data : null;
}

export function mergeLaunchMetadata(input: {
  existingMetadata: unknown;
  incomingMetadata: Record<string, unknown> | undefined;
  launchId: string;
  scope: "shared" | "local_only";
  /** The launch's scope before this write; omitted when the write doesn't change it. */
  storedScope?: "shared" | "local_only";
  /** Dispatch-issued capability; the only way a launch becomes a composed scope. */
  writingScopeToken?: string;
}): { metadata: Record<string, unknown>; writing: LaunchWritingDocument | null; spineChanged: boolean } {
  // Before any early return: a presented capability is validated whatever the metadata shape is.
  const presentedScope = resolvePresentedWritingScope(input.writingScopeToken);
  const existingRoot = parseObject(input.existingMetadata);
  const scopes: LaunchScopes = { stored: input.storedScope ?? input.scope, next: input.scope };
  if (!input.incomingMetadata) {
    return { metadata: existingRoot, writing: readLaunchWriting(existingRoot), spineChanged: false };
  }
  const incomingRoot = { ...input.incomingMetadata };
  if (!Object.prototype.hasOwnProperty.call(incomingRoot, "writing")) {
    return { metadata: { ...existingRoot, ...incomingRoot, ...(existingRoot.writing ? { writing: existingRoot.writing } : {}) }, writing: readLaunchWriting(existingRoot), spineChanged: false };
  }
  const rawWriting = parseObject(incomingRoot.writing);
  const storedWriting = parseObject(existingRoot.writing);
  if (rawWriting.schemaVersion !== 1 && storedWriting.schemaVersion !== 1) {
    const legacy = { ...storedWriting, ...rawWriting };
    const storedSources = new Map(
      (Array.isArray(storedWriting.sources) ? storedWriting.sources : []).map((source) => [parseObject(source).id, parseObject(source)]),
    );
    if (Array.isArray(rawWriting.sources)) {
      legacy.sources = rawWriting.sources.map((value) => {
        const prior = storedSources.get(parseObject(value).id);
        const source = keepHiddenUrlText(value, prior, scopes);
        const sensitivity = normalizeApproval(parseObject(source.sensitivity), parseObject(prior?.sensitivity), "contextApproval");
        let reason = sensitivity.level === "private" ? "user_marked" : "public_default";
        let level = sensitivity.level === "private" ? "private" : "public";
        const normalized = { ...source };
        if (source.kind === "content_item" && typeof source.contentItemId === "string") {
          const item = getContentItem(source.contentItemId);
          if (item) {
            normalized.contentType = item.contentType;
            normalized.direction = item.direction;
            normalized.sha256 = sha256(item.body ?? "");
            if (item.contentType === "email" || item.contentType === "dm") { level = "private"; reason = "private_content_type"; }
            else if (item.direction === "inbound") { level = "private"; reason = "inbound"; }
          }
        }
        if (input.scope === "local_only" || (reason !== "private_content_type" && reason !== "inbound" && keepsLaunchLocalOnly(prior ?? {}, sensitivity))) { level = "private"; reason = "launch_local_only"; }
        normalized.sensitivity = { ...sensitivity, level, reason };
        return normalized;
      });
    }
    const metadata = { ...existingRoot, ...incomingRoot, writing: legacy };
    return { metadata, writing: null, spineChanged: false };
  }
  const sanitizedWriting = stripMalformedApprovals(rawWriting);
  const patch = launchWritingPatchSchema.safeParse(sanitizedWriting);
  if (!patch.success) throw new AgentToolError("VALIDATION_ERROR", "Invalid launch writing metadata", patch.error.flatten());
  const stored = storedWriting;
  const merged: Record<string, unknown> = {
    ...(deepMerge(stored, patch.data) as Record<string, unknown>),
    schemaVersion: 1,
  };
  const incomingSources = Array.isArray(patch.data.sources) ? patch.data.sources : undefined;
  const storedSources = Array.isArray(stored.sources) ? stored.sources : [];
  if (incomingSources) {
    merged.sources = mergeById(incomingSources, storedSources, (value, prior) => normalizeSource(value, prior, scopes));
  } else if (storedSources.length) {
    merged.sources = storedSources.map((value) => normalizeSource(value, value, scopes));
  }
  if (patch.data.spine) {
    const storedSpine = parseObject(stored.spine);
    const incomingSpine: Record<string, unknown> = {
      ...(deepMerge(storedSpine, patch.data.spine) as Record<string, unknown>),
      launchId: input.launchId,
    };
    const sources = mergeById(
      Array.isArray(incomingSpine.sources) ? incomingSpine.sources : [],
      Array.isArray(storedSpine.sources) ? storedSpine.sources : [],
      (value, prior) => normalizeSource(value, prior, scopes),
    );
    const storedClaims = new Map((Array.isArray(storedSpine.claims) ? storedSpine.claims : []).map((claim) => [parseObject(claim).id, parseObject(claim)]));
    const claims = (Array.isArray(incomingSpine.claims) ? incomingSpine.claims : []).map((claimValue: unknown) => {
      const claim = parseObject(claimValue);
      return normalizeApproval(claim, storedClaims.get(claim.id), "outputApproval");
    });
    const candidate: Record<string, unknown> = { ...incomingSpine, sources, claims };
    candidate.hash = computeSpineHash(candidate);
    merged.spine = candidate;
  } else if (stored.spine) {
    const spine = parseObject(stored.spine);
    const sources = (Array.isArray(spine.sources) ? spine.sources : []).map((value) => normalizeSource(value, value, scopes));
    merged.spine = { ...spine, sources, hash: computeSpineHash({ ...spine, sources }) };
  }
  // Composition and the objective observation are server-owned: drop whatever the caller sent and
  // re-derive them.
  delete merged.composition;
  delete merged.objectiveState;
  const composition = stampLaunchComposition({ stored, authority: presentedScope });
  if (composition) merged.composition = composition;
  const objectiveState = objectiveStateFor(stored, composition);
  if (objectiveState) merged.objectiveState = objectiveState;
  const parsed = launchWritingSchema.safeParse(merged);
  if (!parsed.success) throw new AgentToolError("VALIDATION_ERROR", "Incomplete launch writing metadata", parsed.error.flatten());
  if (parsed.data.spine && parsed.data.spine.launchId !== input.launchId) validation("Spine launch does not match launch", "spine_launch_mismatch");
  for (const surface of parsed.data.surfaces ?? []) {
    if (!surface.surface.startsWith(`${surface.platform}/`)) validation("Surface does not match platform", "surface_platform_mismatch", surface);
  }
  const oldHash = readLaunchWriting(existingRoot)?.spine?.hash;
  const newHash = parsed.data.spine?.hash;
  return {
    metadata: { ...existingRoot, ...incomingRoot, writing: parsed.data },
    writing: parsed.data,
    spineChanged: Boolean(oldHash && newHash && oldHash !== newHash),
  };
}
