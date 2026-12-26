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
import {
  claimsApprovalById,
  contextApprovalHolds,
  EVIDENCE_KEY,
  incomingApproval,
  isBoundApproval,
  outputApprovalHolds,
} from "@/lib/writing/evidence-approval";
import { settleMessage } from "@/lib/writing/fact-use";
import { canonicalJson, computeSpineHash, sha256 } from "@/lib/writing/hash";
import { settleHiddenClaim, settleSentTexts, withoutClaimMarks } from "@/lib/writing/launch-texts";
import { baseSensitivity, hiddenClaimSourceIds, hiddenSourceIds, isHiddenSource, storedSourceSensitivity } from "@/lib/writing/source-sensitivity";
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
  // A view shows a source's approval only as `true`: for one given by ID that says nothing new.
  const hasIncoming = Object.prototype.hasOwnProperty.call(incoming, field)
    && !(incoming[field] === true && isBoundApproval(stored?.[field]));
  const approval = incomingApproval(hasIncoming ? incoming[field] : stored?.[field], stored?.[field]);
  const result = { ...incoming };
  delete result[field];
  if (approval) result[field] = approval;
  return result;
}

/** Drop a context approval that was bound to something else than the source is now (#562). */
function dropFallenContextApproval<T extends Record<string, unknown>>(source: T): T {
  const { contextApproval, ...sensitivity } = parseObject(source.sensitivity);
  return isBoundApproval(contextApproval) && !contextApprovalHolds(source) ? { ...source, sensitivity } : source;
}

/** Drop an output approval that was bound to another claim than this one is now (#562). */
function dropFallenOutputApproval(claim: Record<string, unknown>): Record<string, unknown> {
  const { outputApproval, ...rest } = claim;
  return isBoundApproval(outputApproval) && !outputApprovalHolds(claim) ? rest : claim;
}

/**
 * The evidence key is server-owned: a caller's value never survives. A write that sends evidence
 * ends the stored key too. Otherwise an unchanged revision would confirm a guess of a hidden text.
 * `upsertLaunch` does the same for a brief.
 */
function keepStoredEvidenceKey(
  writing: Record<string, unknown>,
  stored: Record<string, unknown>,
  incoming: Record<string, unknown>,
): void {
  delete writing[EVIDENCE_KEY];
  delete writing.evidenceRevision;
  const sendsEvidence = incoming.sources !== undefined || incoming.spine !== undefined;
  if (!sendsEvidence && stored[EVIDENCE_KEY] !== undefined) writing[EVIDENCE_KEY] = stored[EVIDENCE_KEY];
}

/** The launch's scope before this write, which decided what the caller could see, and after it. */
export type LaunchScopes = { stored: "shared" | "local_only"; next: "shared" | "local_only" };

/** True when the stored source was private because of its local_only launch and the write does not mark it public. */
function keepsLaunchLocalOnly(stored: Record<string, unknown>, incomingSensitivity: Record<string, unknown>): boolean {
  const prior = parseObject(stored.sensitivity);
  return prior.level === "private" && prior.reason === "launch_local_only" && incomingSensitivity.level !== "public";
}

/** The stored entry of a source: in the list being written, else its copy in the launch's other list. */
type StoredSource = { own?: Record<string, unknown>; copy?: Record<string, unknown> };

export function samePlace(source: Record<string, unknown>, stored: Record<string, unknown>): boolean {
  if (source.kind !== stored.kind) return false;
  switch (source.kind) {
    case "url": return source.url === stored.url;
    case "content_item": return source.contentItemId === stored.contentItemId;
    case "file": return source.path === stored.path;
    case "brief": return source.launchId === stored.launchId;
    default: return source.kind === "note";
  }
}

/**
 * Whether a private stored source stays private although the entry doesn't say so (#562). Only "public"
 * makes it public: a level that is missing or misspelled says nothing, and a source that turned public would stay readable
 * after its approval is withdrawn. As before, a web page that comes with a text of its own and names no
 * level at all turns public, except while it is approved by ID.
 */
export function staysPrivate(source: Record<string, unknown>, stored: Record<string, unknown>, storedScope: string): boolean {
  const { level } = parseObject(source.sensitivity);
  if (level === "public" || level === "private" || !samePlace(source, stored)) return false;
  if (storedSourceSensitivity(stored, storedScope).level !== "private") return false;
  const ownExcerpt = source.kind === "url" && typeof source.excerpt === "string" && source.excerpt.trim() !== "";
  return level !== undefined || !ownExcerpt || isBoundApproval(parseObject(stored.sensitivity).contextApproval);
}

/**
 * What such an entry says about its source. An approval that came through `upsert_launch`
 * goes with it, because the entry used to turn public and nobody may lose access by the new rule. An
 * email, an inbound item and a `local_only` launch were hidden then too, so there it stays behind.
 */
function privateSensitivity(source: Record<string, unknown>, stored: Record<string, unknown>, scopes: LaunchScopes): Record<string, unknown> {
  const { contextApproval: sent, ...sensitivity } = parseObject(source.sensitivity);
  const older = parseObject(stored.sensitivity).contextApproval;
  const item = source.kind === "content_item" ? getContentItem(String(source.contentItemId)) : undefined;
  const wasShown = scopes.next !== "local_only" && !(item && baseSensitivity(item).level === "private");
  const approval = userApprovalSchema.safeParse(sent).success ? sent : wasShown && !isBoundApproval(older) ? older : undefined;
  return { ...sensitivity, level: "private", ...(approval ? { contextApproval: approval } : {}) };
}

/**
 * The body of a content item belongs to the view. An entry that already holds one keeps it as it is,
 * so that its spine hash doesn't change.
 */
function withoutViewedBody(source: Record<string, unknown>, own: Record<string, unknown> | undefined) {
  if (source.kind !== "content_item") return source;
  const { body: _body, ...rest } = source;
  return own?.body !== undefined && samePlace(source, own) ? { ...rest, body: own.body } : rest;
}

/**
 * `itemRedacted` says that the view left out the title of an item of another, private launch. The mark
 * isn't stored, and the title stays, so that an entry sent back as read changes nothing. An approval
 * would show that title, so an entry that comes with one keeps nothing the caller hasn't read.
 */
function withoutItemMark(source: Record<string, unknown>, stored: Record<string, unknown>, storedScope: string) {
  const { itemRedacted, ...entry } = source;
  if (itemRedacted === undefined) return source;
  const keepsTitle = entry.title === undefined && typeof stored.title === "string" && samePlace(entry, stored)
    && !isHiddenSource(stored, storedScope) && parseObject(entry.sensitivity).contextApproval === undefined;
  return keepsTitle ? { ...entry, title: stored.title } : entry;
}

/** The texts of its own that the view leaves out of a hidden source. */
const TEXTS_LEFT_OUT: Record<string, string[]> = { url: ["title", "excerpt"], content_item: ["title"], note: ["text"] };

/**
 * What a sent source entry means when the caller read it in `get_writing_context` (#562). The view
 * leaves the excerpt and title out of a hidden source, and the text out of a hidden note, so an entry
 * without them can't mean to delete them. A key that is there, also with an empty text, still replaces the stored text. The view's
 * `redacted` and the body of a content item are never stored.
 *
 * Kept text stays hidden: an entry that turns the source public keeps nothing, and an approval that comes without a page's excerpt is not
 * taken over, because it would open a text the call doesn't have.
 *
 * An approval given by ID also reaches an entry that is new in this list, such as a spine stored after
 * its sources were approved. Its binding decides whether it holds for the entry.
 */
function readSentSource(sourceValue: unknown, stored: StoredSource, scopes: LaunchScopes): Record<string, unknown> {
  const { redacted: _redacted, ...entry } = parseObject(sourceValue);
  const prior = stored.own ?? stored.copy ?? {};
  const source = withoutItemMark(withoutViewedBody(entry, stored.own), prior, scopes.stored);
  const priorApproval = parseObject(prior.sensitivity).contextApproval;
  const known = stored.own || isBoundApproval(priorApproval) ? { contextApproval: priorApproval } : {};
  const sent = parseObject(source.sensitivity);
  const sensitivity = normalizeApproval(
    staysPrivate(source, prior, scopes.stored) ? privateSensitivity(source, prior, scopes) : sent,
    known,
    "contextApproval",
  );
  const result = Object.keys(sensitivity).length > 0 ? { ...source, sensitivity } : source;

  const texts = TEXTS_LEFT_OUT[String(source.kind)];
  if (!texts || !samePlace(source, prior) || !isHiddenSource(prior, scopes.stored)) return result;
  const missing = texts.filter((key) => source[key] === undefined && typeof prior[key] === "string");
  const keepsText = scopes.next === "local_only" || sensitivity.level === "private" || keepsLaunchLocalOnly(prior, sent);
  if (missing.length === 0 || !keepsText) return result;
  if (sensitivity.contextApproval !== undefined && !isBoundApproval(sensitivity.contextApproval)) {
    if (source.kind === "content_item" || source.excerpt !== undefined) return result;
    delete sensitivity.contextApproval;
  }
  return {
    ...source,
    ...Object.fromEntries(missing.map((key) => [key, prior[key]])),
    sensitivity,
  };
}

/**
 * Whether a claim sent without its text is the stored one. Nothing else may differ, and it may not
 * release the claim: whoever can't read a text can't make it public or approve it for publishing.
 * Taking the claim out of the output is possible.
 */
function isStoredClaim(claim: Record<string, unknown>, prior: Record<string, unknown>): boolean {
  const rest = ({ text: _text, redacted: _redacted, includeInOutput: _include, outputApproval: _approval, ...fields }: Record<string, unknown>) => fields;
  return canonicalJson(rest(claim)) === canonicalJson(rest(prior))
    && (claim.includeInOutput === false || claim.includeInOutput === prior.includeInOutput)
    && (claim.outputApproval === undefined || canonicalJson(claim.outputApproval) === canonicalJson(prior.outputApproval ?? null));
}

/**
 * What a sent claim means when its stored source is hidden (#562). Without its text, as the view shows
 * it, it is the stored claim, and one that differs is refused. With a text it ends an approval given by ID, whether the text is right
 * or not: the caller can't have read it, and a different answer would confirm a guess.
 */
function readSentClaim(
  claimValue: unknown,
  prior: Record<string, unknown> | undefined,
  hiddenBefore: Set<unknown>,
  hiddenAfter: Set<unknown>,
): Record<string, unknown> {
  const { redacted: _redacted, ...read } = parseObject(claimValue);
  const sent = prior && hiddenBefore.has(prior.sourceId) && hiddenAfter.has(read.sourceId)
    ? settleHiddenClaim(read, prior)
    : withoutClaimMarks(read);
  const claim = normalizeApproval(sent, prior, "outputApproval");
  if (!prior || !hiddenBefore.has(prior.sourceId)) return claim;
  if (typeof sent.text === "string") {
    if (isBoundApproval(claim.outputApproval)) delete claim.outputApproval;
  } else {
    if (!hiddenAfter.has(prior.sourceId) || !isStoredClaim(claim, prior)) {
      validation(
        "A claim whose text is hidden can only be sent back as it was read, or with includeInOutput false. Get its source approved for context and read again before you change, approve or release it.",
        "claim_text_hidden",
        { claimId: prior.id },
      );
    }
    claim.text = prior.text;
  }
  return claim;
}

/** A hidden source that comes back with the view's mark and stays private and unapproved has its text still. */
function withUnreadText(source: Record<string, unknown>, prior: Record<string, unknown> | undefined, scopes: LaunchScopes) {
  if (source.redacted !== true || !prior || !samePlace(source, prior) || !isHiddenSource(prior, scopes.stored)) return source;
  const { redacted: _mark, ...entry } = source;
  if (!isHiddenSource(entry, scopes.next)) return source;
  const missing = (TEXTS_LEFT_OUT[String(source.kind)] ?? []).filter((key) => entry[key] === undefined && typeof prior[key] === "string");
  return { ...entry, ...Object.fromEntries(missing.map((key) => [key, prior[key]])) };
}

/**
 * A spine in a launch without a schema version is stored as it is sent. Only what belongs to an
 * approval given by ID, the view's body and mark of a content item, a private source without a level,
 * the hidden texts and the reasons are settled here. `sources` is the launch's own list after this write.
 */
function settleLegacySpine(
  spineValue: unknown,
  stored: Record<string, unknown>,
  sources: unknown,
  hiddenTexts: ReadonlySet<string>,
  scopes: LaunchScopes,
): unknown {
  const spine = settleSentTexts(parseObject(spineValue), parseObject(stored.spine), hiddenTexts);
  const storedSpine = parseObject(stored.spine);
  const own = entriesById(storedSpine.sources);
  const copies = entriesById(stored.sources);
  const claims = entriesById(storedSpine.claims);
  const hidden = hiddenClaimSourceIds(stored, scopes.stored);
  const settled: Record<string, unknown> = {
    ...spine,
    ...(Array.isArray(spine.sources) ? {
      sources: spine.sources.map((value) => {
        const { id } = parseObject(value);
        const prior = own.get(id) ?? copies.get(id);
        const entry = withoutItemMark(withoutViewedBody(parseObject(value), own.get(id)), prior ?? {}, scopes.stored);
        const source = withUnreadText(prior && staysPrivate(entry, prior, scopes.stored)
          ? { ...entry, sensitivity: { reason: parseObject(prior.sensitivity).reason, ...privateSensitivity(entry, prior, scopes) } }
          : entry, prior, scopes);
        const sensitivity = parseObject(source.sensitivity);
        const priorSensitivity = parseObject(prior?.sensitivity);
        if (!claimsApprovalById(sensitivity.contextApproval) && !isBoundApproval(priorSensitivity.contextApproval)) return source;
        return dropFallenContextApproval({
          ...source,
          sensitivity: normalizeApproval(sensitivity, priorSensitivity, "contextApproval"),
        });
      }),
    } : {}),
    ...(Array.isArray(spine.claims) ? {
      claims: spine.claims.map((value) => {
        const read = parseObject(value);
        const prior = claims.get(read.id);
        // A claim that comes back without its hidden text, for the same source, is the stored one.
        const isUnread = prior !== undefined && hidden.has(prior.sourceId) && read.sourceId === prior.sourceId && (read.text ?? null) === null;
        const claim = isUnread ? { ...settleHiddenClaim(read, prior), text: prior.text } : read;
        if (!claimsApprovalById(claim.outputApproval) && !isBoundApproval(prior?.outputApproval)) return isUnread ? claim : value;
        const approved = normalizeApproval(claim, prior, "outputApproval");
        if (hidden.has(prior?.sourceId) && typeof claim.text === "string" && isBoundApproval(approved.outputApproval)) delete approved.outputApproval;
        return dropFallenOutputApproval(approved);
      }),
    } : {}),
  };
  if (spine.message === undefined) return settled;
  return {
    ...settled,
    message: settleMessage(
      { spine: settled, hiddenSources: hiddenClaimSourceIds({ sources, spine: settled }, scopes.next) },
      { spine: storedSpine, hiddenSources: hidden },
      true,
    ),
  };
}

function entriesById(value: unknown): Map<unknown, Record<string, unknown>> {
  return new Map((Array.isArray(value) ? value : []).map((entry) => [parseObject(entry).id, parseObject(entry)]));
}

function normalizeSource(
  sourceValue: unknown,
  storedSource: StoredSource,
  scopes: LaunchScopes,
) {
  const stored = storedSource.own ?? {};
  // A stored entry that is only normalized again was not sent by a caller.
  const isStored = sourceValue === storedSource.own;
  let source = isStored ? stored : readSentSource(sourceValue, storedSource, scopes);
  source = normalizeApproval(source, stored, "contextApproval");
  const sensitivity = isStored
    ? normalizeApproval(parseObject(source.sensitivity), parseObject(stored.sensitivity), "contextApproval")
    : parseObject(source.sensitivity);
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
  return dropFallenContextApproval(parsed.data);
}

/** Normalize a sent list against the stored one, and against the launch's other list for new entries. */
function mergeSources(sent: unknown[], own: unknown, other: unknown, scopes: LaunchScopes): unknown[] {
  const ownById = entriesById(own);
  const otherById = entriesById(other);
  return sent.map((entry) => {
    const { id } = parseObject(entry);
    return normalizeSource(entry, { own: ownById.get(id), copy: otherById.get(id) }, scopes);
  });
}

function renormalizeSources(stored: unknown[], scopes: LaunchScopes): unknown[] {
  return stored.map((entry) => {
    const own = parseObject(entry);
    return normalizeSource(own, { own }, scopes);
  });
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
  /** IDs of the stored texts that an agent can't read (`hiddenLaunchTexts`). */
  hiddenTexts?: ReadonlySet<string>;
}): { metadata: Record<string, unknown>; writing: LaunchWritingDocument | null; spineChanged: boolean } {
  // Before any early return: a presented capability is validated whatever the metadata shape is.
  const presentedScope = resolvePresentedWritingScope(input.writingScopeToken);
  const existingRoot = parseObject(input.existingMetadata);
  const scopes: LaunchScopes = { stored: input.storedScope ?? input.scope, next: input.scope };
  const hiddenTexts = input.hiddenTexts ?? new Set<string>();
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
    const storedSources = entriesById(storedWriting.sources);
    const spineSources = entriesById(parseObject(storedWriting.spine).sources);
    if (Array.isArray(rawWriting.sources)) {
      legacy.sources = rawWriting.sources.map((value) => {
        const { id } = parseObject(value);
        const prior = storedSources.get(id);
        const source = readSentSource(value, { own: prior, copy: spineSources.get(id) }, scopes);
        const sensitivity = parseObject(source.sensitivity);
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
        return dropFallenContextApproval(normalized);
      });
    }
    if (rawWriting.spine && typeof rawWriting.spine === "object") {
      legacy.spine = settleLegacySpine(rawWriting.spine, storedWriting, legacy.sources, hiddenTexts, scopes);
    }
    keepStoredEvidenceKey(legacy, storedWriting, rawWriting);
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
    merged.sources = mergeSources(incomingSources, storedSources, parseObject(stored.spine).sources, scopes);
  } else if (storedSources.length) {
    merged.sources = renormalizeSources(storedSources, scopes);
  }
  if (patch.data.spine) {
    const storedSpine = parseObject(stored.spine);
    const incomingSpine: Record<string, unknown> = {
      ...(deepMerge(storedSpine, settleSentTexts(patch.data.spine, storedSpine, hiddenTexts)) as Record<string, unknown>),
      launchId: input.launchId,
    };
    const spineSources = Array.isArray(incomingSpine.sources) ? incomingSpine.sources : [];
    // The merge keeps the stored list itself when the call sends none.
    const sources = spineSources === storedSpine.sources
      ? renormalizeSources(spineSources, scopes)
      : mergeSources(spineSources, storedSpine.sources, storedSources, scopes);
    const storedClaims = entriesById(storedSpine.claims);
    const hiddenBefore = hiddenSourceIds(storedSpine.sources, scopes.stored);
    const hiddenAfter = hiddenSourceIds(sources, scopes.next);
    const claims = (Array.isArray(incomingSpine.claims) ? incomingSpine.claims : []).map((claimValue: unknown) =>
      dropFallenOutputApproval(incomingSpine.claims === storedSpine.claims
        ? parseObject(claimValue)
        : readSentClaim(claimValue, storedClaims.get(parseObject(claimValue).id), hiddenBefore, hiddenAfter)));
    const candidate: Record<string, unknown> = { ...incomingSpine, sources, claims };
    candidate.message = settleMessage(
      { spine: candidate, hiddenSources: hiddenAfter },
      { spine: storedSpine, hiddenSources: hiddenBefore },
      parseObject(patch.data.spine.message).selection !== undefined,
    );
    candidate.hash = computeSpineHash(candidate);
    merged.spine = candidate;
  } else if (stored.spine) {
    const spine = parseObject(stored.spine);
    const sources = renormalizeSources(Array.isArray(spine.sources) ? spine.sources : [], scopes);
    // A source can hold another text now, so a reason that was written for the old one can't stay.
    const message = settleMessage(
      { spine: { ...spine, sources }, hiddenSources: hiddenSourceIds(sources, scopes.next) },
      { spine, hiddenSources: hiddenSourceIds(spine.sources, scopes.stored) },
      false,
    );
    merged.spine = { ...spine, sources, message, hash: computeSpineHash({ ...spine, sources, message }) };
  }
  // Composition and the objective observation are server-owned: drop whatever the caller sent and
  // re-derive them.
  delete merged.composition;
  delete merged.objectiveState;
  keepStoredEvidenceKey(merged, stored, rawWriting);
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
