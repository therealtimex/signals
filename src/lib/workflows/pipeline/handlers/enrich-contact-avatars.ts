import { withUnavatarCooldown } from "@/lib/avatars/unavatar-cooldown";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { validateIdentityAvatarUrl } from "@/lib/contact-avatar-client";
import { recalcContactEnrichment } from "@/lib/db/contact-enrichment-recalc";
import { db } from "@/lib/db/client";
import { contactIdentities, contacts } from "@/lib/db/schema";
import {
  loadContactAvatarUploadAssetId,
  resolveContactPrimaryEmail,
} from "@/lib/db/queries/contact-dto";
import { getIdentityById, updateIdentity } from "@/lib/db/queries/identities";
import type { ContactIdentity } from "@/lib/db/types";
import { isLinkedInNavbarThumbnailUrl, linkedInProfilePhotoAssetId } from "@/lib/platforms/linkedin/profile-photo-url";
import { buildLinkedInUnavatarCandidates } from "@/lib/platforms/linkedin/unavatar-url";
import { scheduleAvatarCacheSweep } from "@/lib/db/queries/avatar-sweep-job";
import { AVATAR_THROTTLE_COOLDOWN_SECONDS, nextRequestedAvatarRetry } from "@/lib/db/queries/profile-pipeline-backlog";
import { AVATAR_FETCH_TIMEOUT_MS, cacheAvatarFromUrl } from "@/lib/avatars/cache-avatar";
import type {
  PipelineContactOutcome,
  PipelineStepContext,
  PipelineStepReport,
} from "@/lib/workflows/pipeline/types";

export const ENRICH_CONTACT_AVATARS_HANDLER = "enrich_contact_avatars";
const GRAVATAR_PROBE_TIMEOUT_MS = 5_000;
const AVATAR_PROBE_TIMEOUT_MS = 5_000;

type AvatarEnrichMetadata = {
  /** true runs the restricted resolver; "sweep" keeps a requested CDN image with the ordinary sweep. */
  autoRequested?: true | "sweep";
  excludedLinkedInAssetIds?: string[];
  gravatarVerifiedAt?: number;
  gravatarMissAt?: number;
  exhaustedAt?: number;
  /** Last transient failure (throttling, 5xx, network). Backs the contact off so the queue moves. */
  throttledAt?: number;
};

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

function pickPrimaryIdentity(identities: ContactIdentity[]): ContactIdentity | undefined {
  if (identities.length === 0) return undefined;
  const explicit = identities.find((identity) => identity.isPrimary);
  if (explicit) return explicit;
  return [...identities].sort((a, b) => {
    const syncA = a.lastSyncedAt ?? a.createdAt;
    const syncB = b.lastSyncedAt ?? b.createdAt;
    return syncB - syncA;
  })[0];
}

function orderIdentitiesForRecovery(identities: ContactIdentity[]): ContactIdentity[] {
  const primary = pickPrimaryIdentity(identities);
  const rest = identities.filter((identity) => identity.id !== primary?.id);
  rest.sort((a, b) => {
    const syncA = a.lastSyncedAt ?? a.createdAt;
    const syncB = b.lastSyncedAt ?? b.createdAt;
    return syncB - syncA;
  });
  return primary ? [primary, ...rest] : rest;
}

function readMetadataObject(metadata: string | null): Record<string, unknown> {
  try {
    return JSON.parse(metadata ?? "{}") as Record<string, unknown>;
  } catch {
    return {};
  }
}

function readAvatarEnrich(metadata: string | null): AvatarEnrichMetadata {
  const root = readMetadataObject(metadata);
  const enrich = root.avatarEnrich;
  if (!enrich || typeof enrich !== "object" || Array.isArray(enrich)) return {};
  const record = enrich as Record<string, unknown>;
  return {
    excludedLinkedInAssetIds: Array.isArray(record.excludedLinkedInAssetIds)
      ? record.excludedLinkedInAssetIds.filter((id): id is string => typeof id === "string")
      : undefined,
    autoRequested: record.autoRequested === "sweep" ? "sweep" : record.autoRequested === true || undefined,
    gravatarVerifiedAt:
      typeof record.gravatarVerifiedAt === "number" ? record.gravatarVerifiedAt : undefined,
    gravatarMissAt:
      typeof record.gravatarMissAt === "number" ? record.gravatarMissAt : undefined,
    exhaustedAt: typeof record.exhaustedAt === "number" ? record.exhaustedAt : undefined,
    throttledAt: typeof record.throttledAt === "number" ? record.throttledAt : undefined,
  };
}

function patchAvatarEnrichMetadata(
  contactId: string,
  patch: Partial<AvatarEnrichMetadata>,
): void {
  const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
  if (!contact) return;

  const root = readMetadataObject(contact.metadata);
  const existing = readAvatarEnrich(contact.metadata);
  root.avatarEnrich = { ...existing, ...patch };

  db.update(contacts)
    .set({
      metadata: JSON.stringify(root),
      updatedAt: nowUnix(),
    })
    .where(eq(contacts.id, contactId))
    .run();
}

/** Called inside the attested write transaction. Retain only the stable asset ID across retries. */
export function excludeSnowballViewerPhoto(contactId: string, viewerUrl: string | null | undefined) {
  const assetId = viewerUrl && linkedInProfilePhotoAssetId(viewerUrl);
  if (!assetId) return;
  const row = db.select({ metadata: contacts.metadata }).from(contacts).where(eq(contacts.id, contactId)).get();
  if (!row) return;
  const excluded = readAvatarEnrich(row.metadata).excludedLinkedInAssetIds ?? [];
  if (!excluded.includes(assetId)) {
    patchAvatarEnrichMetadata(contactId, { excludedLinkedInAssetIds: [...excluded, assetId] });
  }
}

function readLegacyAvatarUrl(metadata: string | null): string | null {
  const root = readMetadataObject(metadata);
  const value = root.legacyAvatarUrl;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function loadActiveIdentities(contactId: string): ContactIdentity[] {
  return db
    .select()
    .from(contactIdentities)
    .where(eq(contactIdentities.contactId, contactId))
    .all()
    .filter((identity) => identity.isActive);
}

/**
 * Only a locally stored avatar counts as present. An identity carrying a remote URL still needs a
 * cache pass — that URL is what breaks when the resolver throttles (#431).
 */
function hasAvatarPresent(contactId: string): boolean {
  return Boolean(loadContactAvatarUploadAssetId(contactId));
}

/** A remote URL already on an identity, ready to be pulled local. */
function existingRemoteAvatar(
  identities: ContactIdentity[],
): { identity: ContactIdentity; avatarUrl: string } | undefined {
  for (const identity of orderIdentitiesForRecovery(identities)) {
    const avatarUrl = identity.avatarUrl?.trim();
    if (avatarUrl) return { identity, avatarUrl };
  }
  return undefined;
}

function readPlatformDataObject(platformData: string | null | undefined): Record<string, unknown> {
  if (!platformData) return {};
  try {
    return JSON.parse(platformData) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function readPlatformAvatarCandidate(parsed: Record<string, unknown>): string | undefined {
  const profileImageUrl = parsed.profile_image_url;
  if (typeof profileImageUrl === "string" && profileImageUrl.trim()) {
    return profileImageUrl.replace("_normal", "_400x400");
  }

  const picture = parsed.picture;
  if (typeof picture === "string" && picture.trim()) {
    return picture;
  }

  const photoUrl = parsed.photoUrl;
  if (typeof photoUrl === "string" && photoUrl.trim()) {
    return photoUrl;
  }

  return undefined;
}

function tryValidateAvatarUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return validateIdentityAvatarUrl(raw);
  } catch {
    return undefined;
  }
}

function recoverAvatarFromPlatformData(
  identities: ContactIdentity[],
): { identity: ContactIdentity; avatarUrl: string } | undefined {
  for (const identity of orderIdentitiesForRecovery(identities)) {
    if (identity.avatarUrl?.trim()) continue;
    const candidate = readPlatformAvatarCandidate(readPlatformDataObject(identity.platformData));
    const avatarUrl = tryValidateAvatarUrl(candidate);
    if (avatarUrl) {
      return { identity, avatarUrl };
    }
  }
  return undefined;
}

function recoverAvatarFromLegacyMetadata(
  metadata: string | null,
  identities: ContactIdentity[],
): { identity: ContactIdentity; avatarUrl: string } | undefined {
  const legacyUrl = readLegacyAvatarUrl(metadata);
  const avatarUrl = tryValidateAvatarUrl(legacyUrl ?? undefined);
  if (!avatarUrl) return undefined;

  const primary = pickPrimaryIdentity(identities);
  if (!primary) return undefined;
  return { identity: primary, avatarUrl };
}

type AvatarCandidate = { identity?: ContactIdentity; avatarUrl: string; source: string };

function identityAvatarCandidates(identity: ContactIdentity): string[] {
  if (identity.platform === "x" && identity.platformHandle?.trim()) {
    const cleanHandle = identity.platformHandle.trim().replace(/^@/, "");
    if (/^[a-zA-Z0-9_]{1,15}$/.test(cleanHandle)) {
      return [`https://unavatar.io/x/${cleanHandle}`];
    }
    return [];
  }
  if (identity.platform === "linkedin") {
    const slug = identity.platformHandle?.trim() || identity.platformUserId?.trim() || "";
    return buildLinkedInUnavatarCandidates(slug);
  }
  return [];
}

/**
 * Ordered by durability, not convenience. A URL already scraped from the platform CDN
 * (`media.licdn.com`, `pbs.twimg.com`) has no request quota; the `unavatar.io` resolver is capped
 * near 50/day, so it is genuinely last (#431).
 */
function buildAvatarCandidates(
  metadata: string | null,
  identities: ContactIdentity[],
): AvatarCandidate[] {
  const candidates: AvatarCandidate[] = [];

  const existing = existingRemoteAvatar(identities);
  if (existing) {
    candidates.push({ ...existing, source: "identity_avatar" });
  }

  for (const identity of orderIdentitiesForRecovery(identities)) {
    if (identity.avatarUrl?.trim()) continue;
    const fromPlatformData = tryValidateAvatarUrl(
      readPlatformAvatarCandidate(readPlatformDataObject(identity.platformData)),
    );
    if (fromPlatformData) {
      candidates.push({ identity, avatarUrl: fromPlatformData, source: "platform_data" });
    }
  }

  const legacy = tryValidateAvatarUrl(readLegacyAvatarUrl(metadata) ?? undefined);
  const primary = pickPrimaryIdentity(identities);
  if (legacy && primary) {
    candidates.push({ identity: primary, avatarUrl: legacy, source: "legacy_metadata" });
  }

  for (const identity of orderIdentitiesForRecovery(identities)) {
    if (identity.avatarUrl?.trim()) continue;
    for (const avatarUrl of identityAvatarCandidates(identity)) {
      candidates.push({ identity, avatarUrl, source: "identity_platform" });
    }
  }

  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.avatarUrl)) return false;
    seen.add(candidate.avatarUrl);
    return true;
  });
}

type AvatarCommit =
  | { status: "cached"; candidate: AvatarCandidate; mediaAssetId: string }
  | { status: "none" }
  | { status: "transient"; message: string };

function rememberAvatarSourceOnIdentity(identity: ContactIdentity | undefined, avatarUrl: string): void {
  if (!identity) return;
  const current = getIdentityById(identity.id);
  if (!current || current.avatarUrl?.trim()) return;
  if (
    current.platform !== identity.platform ||
    current.platformUserId !== identity.platformUserId ||
    current.platformHandle !== identity.platformHandle
  ) return;
  // Keep the source URL on the identity for provenance; rendering uses the cached bytes.
  updateIdentity(current.id, {
    avatarUrl,
    writePrecondition: {
      platform: current.platform,
      platformUserId: current.platformUserId,
      platformHandle: current.platformHandle,
      blankAvatarUrl: true,
    },
  });
}

/**
 * One network round trip per candidate: the download *is* the probe. Probing and then fetching
 * would spend two of a ~50/day allowance to land one avatar.
 */
async function commitFirstWorkingCandidate(
  contactId: string,
  candidates: AvatarCandidate[],
  fetchImpl: typeof fetch,
): Promise<AvatarCommit> {
  let transient: string | undefined;

  for (const candidate of candidates) {
    const result = await cacheAvatarFromUrl(contactId, candidate.avatarUrl, withUnavatarCooldown(fetchImpl));
    if (result.status === "cached") {
      rememberAvatarSourceOnIdentity(candidate.identity, candidate.avatarUrl);
      return { status: "cached", candidate, mediaAssetId: result.mediaAssetId };
    }
    if (result.status === "transient") {
      transient ??= result.message;
    }
  }

  return transient ? { status: "transient", message: transient } : { status: "none" };
}

function gravatarProbeUrl(email: string): string {
  const normalized = email.trim().toLowerCase();
  const hash = createHash("md5").update(normalized).digest("hex");
  return `https://www.gravatar.com/avatar/${hash}?d=404`;
}

async function probeGravatar(
  email: string,
  fetchImpl: typeof fetch,
): Promise<{ status: "verified" } | { status: "miss" } | { status: "failed"; message: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GRAVATAR_PROBE_TIMEOUT_MS);

  try {
    const response = await fetchImpl(gravatarProbeUrl(email), {
      method: "HEAD",
      signal: controller.signal,
    });

    if (response.status === 200) {
      return { status: "verified" };
    }
    if (response.status === 404) {
      return { status: "miss" };
    }
    return { status: "failed", message: `Gravatar probe returned ${response.status}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Gravatar probe failed";
    return { status: "failed", message };
  } finally {
    clearTimeout(timeout);
  }
}

const AUTO_AVATAR_HOSTS = new Set([
  "cdn.bsky.app", "www.gravatar.com", "unavatar.io",
]);

function allowedAutoUrl(raw: string, requiredHost?: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      (requiredHost ? url.hostname === requiredHost : AUTO_AVATAR_HOSTS.has(url.hostname));
  } catch {
    return false;
  }
}

type AvatarOutcome = "cached" | "queued" | "not_found";
const pendingAvatarRequests = new Map<string, Promise<AvatarOutcome>>();

function isPlatformImageForSweep(candidate: AvatarCandidate): boolean {
  try {
    const url = new URL(candidate.avatarUrl);
    // Identity URLs may be http(s); the sweep downloads either, so both are handed to it.
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.port) return false;
    return ["licdn.com", "twimg.com", "fbcdn.net", "cdninstagram.com"].some(
      domain => url.hostname === domain || url.hostname.endsWith("." + domain),
    );
  } catch {
    return false;
  }
}

function permittedByEvidence(candidate: AvatarCandidate, state: AvatarEnrichMetadata): boolean {
  if (isLinkedInNavbarThumbnailUrl(candidate.avatarUrl)) return false;
  const id = linkedInProfilePhotoAssetId(candidate.avatarUrl);
  return !id || !state.excludedLinkedInAssetIds?.includes(id);
}

/** Decide from local state only. The tool returns before the network worker starts. */
export function queueContactAvatar(contactId: string, afterResponse?: (work: () => Promise<void>) => void): AvatarOutcome {
  try {
    if (hasAvatarPresent(contactId)) return "cached";
    const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
    if (!contact) return "not_found";
    const identities = loadActiveIdentities(contactId);
    const state = readAvatarEnrich(contact.metadata);
    const candidates = buildAvatarCandidates(contact.metadata, identities)
      .filter(candidate => permittedByEvidence(candidate, state));
    const deferred = candidates.some(isPlatformImageForSweep);
    if (!deferred && !candidates.some(candidate => allowedAutoUrl(candidate.avatarUrl)) && !identities.some(identity => identity.platform === "bluesky") &&
        !resolveContactPrimaryEmail(contactId)) return "not_found";

    if (deferred) {
      // A known platform image belongs to the ordinary sweep, even when a resolver is available.
      patchAvatarEnrichMetadata(contactId, {
        autoRequested: "sweep", exhaustedAt: undefined, gravatarVerifiedAt: undefined,
      });
      scheduleAvatarCacheSweep(Math.max(nowUnix(),
        (state.throttledAt ?? 0) + AVATAR_THROTTLE_COOLDOWN_SECONDS + 1));
    } else {
      const fetchImpl = fetch;
      const work = async () => { await requestContactAvatar(contactId, fetchImpl).catch(() => undefined); };
      if (afterResponse) afterResponse(work);
      else setImmediate(() => { void work(); });
    }
    return "queued";
  } catch {
    return "not_found";
  }
}

function requestContactAvatar(contactId: string, fetchImpl: typeof fetch = fetch) {
  const pending = pendingAvatarRequests.get(contactId);
  if (pending) return pending;
  const attempt = attemptContactAvatar(contactId, fetchImpl)
    .then((outcome): AvatarOutcome => {
      if (outcome !== "queued") return outcome;
      const retryAt = nextRequestedAvatarRetry(contactId);
      if (retryAt === null) return "not_found";
      scheduleAvatarCacheSweep(retryAt);
      return "queued";
    })
    .catch((): AvatarOutcome => "not_found")
    .finally(() => pendingAvatarRequests.delete(contactId));
  pendingAvatarRequests.set(contactId, attempt);
  return attempt;
}

async function attemptContactAvatar(contactId: string, fetchImpl: typeof fetch): Promise<AvatarOutcome> {
  try {
    if (hasAvatarPresent(contactId)) return "cached";
    const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
    if (!contact) return "not_found";
    const state = readAvatarEnrich(contact.metadata);
    const identities = loadActiveIdentities(contactId);
    const email = resolveContactPrimaryEmail(contactId);
    if (!identities.length && !email) {
      // The request flag alone admits the contact to the backlog; with no source left, drop it.
      if (state.autoRequested) patchAvatarEnrichMetadata(contactId, { autoRequested: undefined });
      return "not_found";
    }
    patchAvatarEnrichMetadata(contactId, {
      autoRequested: true, exhaustedAt: undefined, gravatarVerifiedAt: undefined,
    });
    if (state.throttledAt && nowUnix() - state.throttledAt < AVATAR_THROTTLE_COOLDOWN_SECONDS) {
      return "queued";
    }
    const deadline = AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS);
    const boundedFetch: typeof fetch = (url, init) => fetchImpl(url, {
      ...init, signal: deadline, redirect: "error", credentials: "omit",
    });
    const candidates = buildAvatarCandidates(contact.metadata, identities)
      .filter(candidate => allowedAutoUrl(candidate.avatarUrl) && permittedByEvidence(candidate, state));
    // Bluesky accounts in recovery order: every eligible stored image first, then each public
    // profile, at the position of the first Bluesky candidate (or up front when there is none).
    // The loop stops at the first cache, a transient failure or the shared deadline.
    const bluesky = orderIdentitiesForRecovery(identities).filter(identity => identity.platform === "bluesky");
    const storedBluesky = bluesky.flatMap((identity): AvatarCandidate[] => {
      const avatarUrl = tryValidateAvatarUrl(identity.avatarUrl?.trim() ||
        readPlatformAvatarCandidate(readPlatformDataObject(identity.platformData)));
      if (!avatarUrl || !allowedAutoUrl(avatarUrl)) return [];
      const candidate = { identity, avatarUrl, source: "identity_avatar" };
      return permittedByEvidence(candidate, state) ? [candidate] : [];
    });
    const blueskyIds = new Set(bluesky.map(identity => identity.id));
    const at = Math.max(0, candidates.findIndex(candidate => candidate.identity && blueskyIds.has(candidate.identity.id)));
    const steps: (AvatarCandidate | { lookup: ContactIdentity })[] = [...candidates];
    steps.splice(at, 0, ...storedBluesky, ...bluesky.map(identity => ({ lookup: identity })));
    if (email) steps.push({ source: "gravatar", avatarUrl: gravatarProbeUrl(email) });
    const tried = new Set<string>();
    let transient = false;
    for (const step of steps) {
      if (deadline.aborted) {
        // Out of time: retry later rather than charge the resolver for our own deadline.
        transient = true;
        break;
      }
      let avatarUrl: string;
      let identity: ContactIdentity | undefined;
      if ("lookup" in step) {
        identity = step.lookup;
        const actor = (step.lookup.platformHandle || step.lookup.platformUserId).replace(/^@/, "");
        const profile = await boundedFetch(
          "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=" + encodeURIComponent(actor),
        );
        if (profile.status === 429 || profile.status >= 500) {
          transient = true;
          break;
        }
        if (!profile.ok) continue;
        const avatar: unknown = (await profile.json())?.avatar;
        if (typeof avatar !== "string" || !allowedAutoUrl(avatar, "cdn.bsky.app")) continue;
        avatarUrl = avatar;
      } else {
        identity = step.identity;
        avatarUrl = step.avatarUrl;
      }
      if (tried.has(avatarUrl)) continue;
      tried.add(avatarUrl);
      const result = await cacheAvatarFromUrl(contactId, avatarUrl, withUnavatarCooldown(boundedFetch));
      if (result.status === "cached") {
        rememberAvatarSourceOnIdentity(identity, avatarUrl);
        patchAvatarEnrichMetadata(contactId, { autoRequested: undefined });
        recalcContactEnrichment(contactId);
        return "cached";
      }
      if (result.status === "transient") {
        transient = true;
        break;
      }
    }
    patchAvatarEnrichMetadata(contactId, transient ? { throttledAt: nowUnix() } : { exhaustedAt: nowUnix() });
    return transient ? "queued" : "not_found";
  } catch {
    try {
      patchAvatarEnrichMetadata(contactId, { autoRequested: true, throttledAt: nowUnix() });
    } catch { /* The contact write has already committed. */ }
    return "queued";
  }
}

async function enrichOneContact(
  contactId: string,
  ctx: PipelineStepContext,
): Promise<PipelineContactOutcome> {
  const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
  if (!contact) {
    return { contactId, status: "failed", reason: "Contact not found" };
  }

  const identities = loadActiveIdentities(contactId);

  if (hasAvatarPresent(contactId)) {
    return { contactId, status: "skipped", reason: "avatar_present" };
  }

  const state = readAvatarEnrich(contact.metadata);
  if (state.autoRequested === true) {
    const outcome = await requestContactAvatar(contactId, ctx.fetchImpl);
    if (outcome === "cached") return { contactId, status: "updated" };
    const current = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
    const throttledAt = readAvatarEnrich(current?.metadata ?? null).throttledAt;
    const transient = throttledAt && nowUnix() - throttledAt < AVATAR_THROTTLE_COOLDOWN_SECONDS;
    return { contactId, status: transient ? "failed" : "skipped", reason: outcome };
  }

  if (identities.length === 0) {
    return { contactId, status: "skipped", reason: "no_identity" };
  }

  const commit = await commitFirstWorkingCandidate(
    contactId,
    buildAvatarCandidates(contact.metadata, identities)
      .filter(candidate => permittedByEvidence(candidate, state)),
    ctx.fetchImpl,
  );
  if (commit.status === "cached") {
    if (state.autoRequested === "sweep") patchAvatarEnrichMetadata(contactId, { autoRequested: undefined });
    recalcContactEnrichment(contactId);
    return {
      contactId,
      status: "updated",
      detail: {
        source: commit.candidate.source,
        identityId: commit.candidate.identity?.id,
        mediaAssetId: commit.mediaAssetId,
      },
    };
  }
  // Throttling is not a verdict on the contact, so it stays in the backlog — but it must not stay
  // at the *head* of it. The planner orders deterministically, so without a cooldown the same
  // throttled batch is re-selected forever and everything behind it starves.
  if (commit.status === "transient") {
    patchAvatarEnrichMetadata(contactId, { throttledAt: nowUnix() });
    return {
      contactId,
      status: "failed",
      reason: commit.message,
      detail: { source: "avatar_cache" },
    };
  }

  const email = resolveContactPrimaryEmail(contactId);
  if (email) {
    const probe = await probeGravatar(email, ctx.fetchImpl);
    if (probe.status === "verified") {
      patchAvatarEnrichMetadata(contactId, { autoRequested: undefined, gravatarVerifiedAt: nowUnix() });
      return { contactId, status: "verified", detail: { source: "gravatar" } };
    }
    if (probe.status === "failed") {
      if (state.autoRequested === "sweep") patchAvatarEnrichMetadata(contactId, { throttledAt: nowUnix() });
      return { contactId, status: "failed", reason: probe.message, detail: { source: "gravatar" } };
    }
    patchAvatarEnrichMetadata(contactId, { gravatarMissAt: nowUnix() });
  }

  patchAvatarEnrichMetadata(contactId, { autoRequested: undefined, exhaustedAt: nowUnix() });
  return { contactId, status: "skipped", reason: "no_source" };
}

/** Deterministic avatar enrichment for pipeline code steps (§6). */
export async function enrichContactAvatars(
  contactIds: string[],
  ctx: PipelineStepContext,
): Promise<PipelineStepReport> {
  const outcomes: PipelineContactOutcome[] = [];
  for (const contactId of contactIds) {
    const startedAtMs = Date.now();
    const outcome = await enrichOneContact(contactId, ctx);
    outcomes.push(outcome);
    ctx.recordContactOutcome?.(outcome, {
      durationMs: Date.now() - startedAtMs,
    });
  }

  return {
    stepId: ctx.stepId,
    outcomes,
    aborted: false,
  };
}
