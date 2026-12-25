import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { validateIdentityAvatarUrl } from "@/lib/contact-avatar-client";
import { resolveSurvivingContactId } from "@/lib/contacts/dedupe/merge";
import { recalcContactEnrichment } from "@/lib/db/contact-enrichment-recalc";
import { db } from "@/lib/db/client";
import { contactIdentities, contacts } from "@/lib/db/schema";
import {
  loadContactAvatarUploadAssetId,
  resolveContactPrimaryEmail,
} from "@/lib/db/queries/contact-dto";
import { requestAvatarCacheSweep } from "@/lib/db/queries/avatar-sweep-job";
import { getIdentityById, updateIdentity } from "@/lib/db/queries/identities";
import {
  AVATAR_ENRICH_RETRY_SECONDS,
  AVATAR_THROTTLE_COOLDOWN_SECONDS,
  isProfilePipelineContact,
} from "@/lib/db/queries/profile-pipeline-backlog";
import type { ContactIdentity } from "@/lib/db/types";
import {
  isLinkedInNavbarThumbnailUrl,
  linkedInProfilePhotoAssetId,
} from "@/lib/platforms/linkedin/profile-photo-url";
import { buildLinkedInUnavatarCandidates } from "@/lib/platforms/linkedin/unavatar-url";
import { AVATAR_FETCH_TIMEOUT_MS, cacheAvatarFromUrl } from "@/lib/avatars/cache-avatar";
import {
  readAvatarEnrich,
  readMetadataObject,
  type AvatarEnrichMetadata,
} from "@/lib/avatars/avatar-search-notes";
import { noteUnavatarRefusals, withUnavatarCooldown } from "@/lib/avatars/unavatar-cooldown";
import { isAwaitingXProfile } from "@/lib/workflows/pipeline/handlers/hydrate-x-profiles";
import type {
  PipelineContactOutcome,
  PipelineStepContext,
  PipelineStepReport,
} from "@/lib/workflows/pipeline/types";

export const ENRICH_CONTACT_AVATARS_HANDLER = "enrich_contact_avatars";
export const PICTURE_HOST_LIMITED_REASON = "picture_host_limited";
/** What an agent passes as `avatarUrl` to have Signals look for a picture. */
export const AUTO_AVATAR = "auto";
const GRAVATAR_PROBE_TIMEOUT_MS = 5_000;
const AVATAR_PROBE_TIMEOUT_MS = 5_000;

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

/** The ID of the open request for this contact's picture. */
function openRequest(contactId: string): string | undefined {
  const row = db.select({ metadata: contacts.metadata }).from(contacts).where(eq(contacts.id, contactId)).get();
  return readAvatarEnrich(row?.metadata ?? null).autoRequested;
}

/** What ends a request. */
const REQUEST_ENDED: Partial<AvatarEnrichMetadata> = { autoRequested: undefined, blueskyAnswered: undefined };

/** Called inside the attested write. Keeps the stable ID of the photo, for every later lookup. */
export function excludeSnowballViewerPhoto(contactId: string, viewerUrl: string | null | undefined): void {
  const assetId = viewerUrl && linkedInProfilePhotoAssetId(viewerUrl);
  if (!assetId) return;
  const row = db.select({ metadata: contacts.metadata }).from(contacts).where(eq(contacts.id, contactId)).get();
  if (!row) return;
  const excluded = readAvatarEnrich(row.metadata).excludedLinkedInAssetIds ?? [];
  if (excluded.includes(assetId)) return;
  patchAvatarEnrichMetadata(contactId, { excludedLinkedInAssetIds: [...excluded, assetId] });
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
    return (JSON.parse(platformData) ?? {}) as Record<string, unknown>;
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

/** Whether this address can be the contact's picture, and not that of the signed-in person. */
function isPermittedByEvidence(
  { avatarUrl }: AvatarCandidate,
  state: AvatarEnrichMetadata,
  isRequested: boolean,
): boolean {
  if (isRequested && isLinkedInNavbarThumbnailUrl(avatarUrl)) return false;
  const assetId = linkedInProfilePhotoAssetId(avatarUrl);
  return !assetId || !state.excludedLinkedInAssetIds?.includes(assetId);
}

/** An account whose public Bluesky profile is asked for the address of its picture. */
type BlueskyLookup = { identity: ContactIdentity; blueskyActor: string; source: "bluesky_profile" };
type AvatarSource = AvatarCandidate | BlueskyLookup;

const BLUESKY_IMAGE_HOST = "cdn.bsky.app";
const BLUESKY_PROFILE_URL = "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=";

/** The address that is asked for this source. */
function sourceUrl(source: AvatarSource): string {
  return "blueskyActor" in source
    ? BLUESKY_PROFILE_URL + encodeURIComponent(source.blueskyActor)
    : source.avatarUrl;
}

/** The sources of a contact an agent asked for: stored pictures come before any profile lookup. */
function withBlueskyProfiles(
  candidates: AvatarCandidate[],
  identities: ContactIdentity[],
  state: AvatarEnrichMetadata,
): AvatarSource[] {
  const accounts = orderIdentitiesForRecovery(identities).filter(({ platform }) => platform === "bluesky");
  if (accounts.length === 0) return candidates;
  const stored = accounts.flatMap((identity): AvatarCandidate[] => {
    const avatarUrl = tryValidateAvatarUrl(
      identity.avatarUrl?.trim() || readPlatformAvatarCandidate(readPlatformDataObject(identity.platformData)),
    );
    if (!avatarUrl || !isAutoLookupUrl(avatarUrl)) return [];
    const candidate = { identity, avatarUrl, source: "identity_avatar" };
    return isPermittedByEvidence(candidate, state, true) ? [candidate] : [];
  });
  const lookups = accounts.map((identity): BlueskyLookup => ({
    identity,
    blueskyActor: (identity.platformHandle || identity.platformUserId).replace(/^@/, ""),
    source: "bluesky_profile",
  }));
  return [
    ...candidates.filter(({ source }) => source !== "identity_platform"),
    ...stored,
    ...lookups,
    ...candidates.filter(({ source }) => source === "identity_platform"),
  ];
}

/**
 * What a search for this contact's picture asks, in this order, by what is stored now. Gravatar comes
 * last, and only a requested picture is loaded from there.
 */
function listSources(contactId: string, isRequested: boolean): AvatarSource[] {
  const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
  const identities = loadActiveIdentities(contactId);
  if (!contact || identities.length === 0) return [];
  const state = readAvatarEnrich(contact.metadata);
  const candidates = buildAvatarCandidates(contact.metadata, identities)
    .filter((candidate) => isPermittedByEvidence(candidate, state, isRequested));
  const email = resolveContactPrimaryEmail(contactId);
  return [
    ...(isRequested ? withBlueskyProfiles(candidates, identities, state) : candidates),
    ...(email ? [{ avatarUrl: gravatarProbeUrl(email), source: GRAVATAR_SOURCE }] : []),
  ];
}

/** The same source is the same address for the same account. */
function sourceKey(source: AvatarSource): string {
  const { id, platform, platformUserId, platformHandle } = source.identity ?? {};
  return JSON.stringify([id, platform, platformUserId, platformHandle, sourceUrl(source)]);
}

function sourceKeys(contactId: string, isRequested: boolean): string[] {
  return listSources(contactId, isRequested).map(sourceKey).sort();
}

/**
 * Asked before each request and before a picture is stored, because each takes a while: whether the
 * contact may still be looked up, has no picture yet, and still has this account with this address.
 */
function isStillSource(contactId: string, source: AvatarSource, isRequested: boolean): boolean {
  return !hasAvatarPresent(contactId) && isProfilePipelineContact(contactId) &&
    sourceKeys(contactId, isRequested).includes(sourceKey(source));
}

type BlueskyPicture =
  | { status: "found"; avatarUrl: string }
  | { status: "none" }
  | { status: "transient"; message: string; isLimited?: boolean };

/** Reads one public profile, without signing in, and takes nothing from it but the picture address. */
async function readBlueskyPicture(url: string, fetchImpl: typeof fetch): Promise<BlueskyPicture> {
  try {
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS),
    });
    if (response.status === 429 || response.status >= 500) {
      return {
        status: "transient",
        message: `Bluesky profile returned ${response.status}`,
        isLimited: response.status === 429,
      };
    }
    if (!response.ok) return { status: "none" };
    const profile = (await response.json()) as { avatar?: unknown } | null;
    const avatarUrl = profile?.avatar;
    return typeof avatarUrl === "string" && isAutoLookupUrl(avatarUrl) &&
      new URL(avatarUrl).hostname === BLUESKY_IMAGE_HOST
      ? { status: "found", avatarUrl } : { status: "none" };
  } catch (error) {
    return { status: "transient", message: error instanceof Error ? error.message : "Bluesky profile failed" };
  }
}

type AvatarCommit =
  | { status: "cached"; candidate: AvatarCandidate; mediaAssetId: string }
  | { status: "none" }
  | { status: "transient"; message: string }
  /** The only sources left have reached their limit earlier in this press. */
  | { status: "limited"; host: string }
  /** The contact is no longer what it was when the search began. Nothing was stored. */
  | { status: "changed" };

const GRAVATAR = "gravatar.com";
const GRAVATAR_SOURCE = "gravatar";
/** Services that know pictures of many people. All hosts below such a name share one limit. */
const LOOKUP_SERVICES = ["unavatar.io", GRAVATAR];

/** The name under which a limit counts: that of the lookup service, or else the host itself. */
function pictureHost(url: string): string {
  if (!URL.canParse(url)) return "";
  const { hostname } = new URL(url);
  return LOOKUP_SERVICES.find((service) => hostname === service || hostname.endsWith(`.${service}`)) ?? hostname;
}

/**
 * Keep the source URL on the identity for provenance; rendering uses the cached bytes. The download
 * took a while: an account that was changed in the meantime keeps what it has.
 */
function rememberAvatarSource(identity: ContactIdentity, avatarUrl: string): void {
  const current = getIdentityById(identity.id);
  if (
    !current ||
    current.avatarUrl?.trim() ||
    current.platform !== identity.platform ||
    current.platformUserId !== identity.platformUserId ||
    current.platformHandle !== identity.platformHandle
  ) return;
  updateIdentity(identity.id, { avatarUrl }, ["avatarUrl"], current);
}

type AvatarSearch = {
  contactId: string;
  isRequested: boolean;
  fetchImpl: typeof fetch;
  limitedHosts?: Set<string>;
  /** The addresses that had no picture. */
  answered: Set<string>;
  /** Set for a lookup an agent asked for: it ends there, or at the first refusal. */
  deadline?: AbortSignal;
};

/**
 * One network round trip per candidate: the download *is* the probe. Probing and then fetching
 * would spend two of a ~50/day allowance to land one avatar.
 */
async function commitFirstWorkingCandidate(
  sources: AvatarSource[],
  { contactId, isRequested, fetchImpl, limitedHosts, answered, deadline }: AvatarSearch,
): Promise<AvatarCommit> {
  let transient: string | undefined;
  let limitedHost: string | undefined;
  let isChanged = false;
  const tried = new Set<string>();
  // Bluesky is asked at its two hosts only, so a redirect to another one is not followed.
  const fetchBluesky: typeof fetch = (url, init) =>
    fetchImpl(url, { ...init, redirect: "error", credentials: "omit" });

  for (const source of sources) {
    // Out of time: that is no verdict of the next source, so it isn't asked.
    if (deadline?.aborted) transient ??= "Avatar lookup ran out of time";
    if (deadline && transient) break;
    let host = pictureHost(sourceUrl(source));
    if (limitedHosts?.has(host)) {
      limitedHost ??= host;
      continue;
    }
    const isStill = () => isStillSource(contactId, source, isRequested);
    isChanged = !isStill();
    if (isChanged) break;
    let candidate: AvatarCandidate;
    if ("blueskyActor" in source) {
      const picture = await readBlueskyPicture(sourceUrl(source), fetchBluesky);
      if (picture.status === "transient") {
        transient ??= picture.message;
        if (picture.isLimited) limitedHosts?.add(host);
      }
      if (picture.status === "none") answered.add(sourceUrl(source));
      if (picture.status !== "found") continue;
      isChanged = !isStill();
      if (isChanged) break;
      candidate = { identity: source.identity, avatarUrl: picture.avatarUrl, source: source.source };
      host = BLUESKY_IMAGE_HOST;
    } else {
      candidate = source;
    }
    if (tried.has(candidate.avatarUrl)) continue;
    tried.add(candidate.avatarUrl);
    const result = await cacheAvatarFromUrl(
      contactId, candidate.avatarUrl, host === BLUESKY_IMAGE_HOST ? fetchBluesky : fetchImpl, isStill,
    );
    if (result.status === "cached") {
      if (candidate.identity) rememberAvatarSource(candidate.identity, candidate.avatarUrl);
      return { status: "cached", candidate, mediaAssetId: result.mediaAssetId };
    }
    isChanged = result.status === "outdated";
    if (isChanged) break;
    if (result.status === "miss") answered.add(candidate.avatarUrl).add(sourceUrl(source));
    if (result.status === "transient") {
      transient ??= result.message;
      if (result.isLimited) limitedHosts?.add(host);
    }
  }

  if (transient) return { status: "transient", message: transient };
  if (isChanged) return { status: "changed" };
  return limitedHost ? { status: "limited", host: limitedHost } : { status: "none" };
}

function gravatarProbeUrl(email: string): string {
  const normalized = email.trim().toLowerCase();
  const hash = createHash("md5").update(normalized).digest("hex");
  return `https://www.${GRAVATAR}/avatar/${hash}?d=404`;
}

async function probeGravatar(
  email: string,
  fetchImpl: typeof fetch,
): Promise<
  { status: "verified" } | { status: "miss" } | { status: "failed"; message: string; isLimited?: boolean }
> {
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
    return {
      status: "failed",
      message: `Gravatar probe returned ${response.status}`,
      isLimited: response.status === 429,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Gravatar probe failed";
    return { status: "failed", message };
  } finally {
    clearTimeout(timeout);
  }
}

/** Not asked, because the host refuses everybody now. The contact waits like one that was refused. */
function leaveOutLimitedHost(
  contactId: string,
  host: string,
  wait: Partial<AvatarEnrichMetadata>,
): PipelineContactOutcome {
  patchAvatarEnrichMetadata(contactId, wait);
  return { contactId, status: "skipped", reason: PICTURE_HOST_LIMITED_REASON, detail: { host } };
}

/**
 * From when a pipeline run may ask X again who this contact is. Only a run that has just asked X
 * starts the wait: the picture sweep never asks, and would keep the contact from every run (#183).
 */
function nextXProfileDueAt(contact: { metadata: string | null }, ctx: PipelineStepContext): number {
  if (ctx.hasXProfileStepRun) return nowUnix() + AVATAR_THROTTLE_COOLDOWN_SECONDS;
  return readAvatarEnrich(contact.metadata).xProfileDueAt ?? nowUnix();
}

/** By host, because an account can also hold an address of unavatar.io or Gravatar as its picture. */
function isLookupServiceUrl(url: string): boolean {
  return LOOKUP_SERVICES.includes(pictureHost(url));
}

/**
 * A contact that waits for X comes back every few hours, but unavatar.io and Gravatar were asked
 * already: they rest for 30 days when there was no picture, and for six hours after a picture source
 * refused. For contacts picked by hand they are asked again, as always.
 */
function areLookupServicesResting(
  contact: { metadata: string | null },
  ctx: PipelineStepContext,
): boolean {
  if (ctx.isExplicitSelection) return false;
  const { exhaustedAt = 0, throttledAt = 0 } = readAvatarEnrich(contact.metadata);
  const now = nowUnix();
  return exhaustedAt >= now - AVATAR_ENRICH_RETRY_SECONDS ||
    throttledAt >= now - AVATAR_THROTTLE_COOLDOWN_SECONDS;
}

/**
 * `lookup` is set right after an agent asked, and not for a sweep or a pipeline. `answered` has the
 * addresses that had no picture a moment ago; they aren't asked again, and this search adds its own.
 */
async function enrichOneContact(
  contactId: string,
  ctx: PipelineStepContext,
  answered: Set<string>,
  lookup?: { deadline: AbortSignal },
): Promise<PipelineContactOutcome> {
  const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
  if (!contact) {
    return { contactId, status: "failed", reason: "Contact not found" };
  }

  const identities = loadActiveIdentities(contactId);
  const limitedHosts = ctx.runScope?.limitedPictureHosts;

  // The list of a sweep can be some minutes old.
  if (!isProfilePipelineContact(contactId)) {
    return { contactId, status: "skipped", reason: "contact_gone" };
  }

  const state = readAvatarEnrich(contact.metadata);
  const isRequested = state.autoRequested !== undefined;
  const skipWithPicture = (): PipelineContactOutcome => {
    if (openRequest(contactId)) patchAvatarEnrichMetadata(contactId, REQUEST_ENDED);
    return { contactId, status: "skipped", reason: "avatar_present" };
  };
  if (hasAvatarPresent(contactId)) return skipWithPicture();

  if (identities.length === 0) {
    return { contactId, status: "skipped", reason: "no_identity" };
  }

  // X has not said yet who this is: no verdict on the contact, whatever the picture sources say
  // (#183). It gets a wait of its own for X, after which a run can ask again.
  const isXPending = identities.some((identity) => isAwaitingXProfile(identity, nowUnix()));
  const xProfileDueAt = isXPending ? nextXProfileDueAt(contact, ctx) : undefined;
  // X has answered since the last search. That search ended without a picture while nobody knew who
  // this is, so it says nothing any more: when a source refuses now, the contact must come back.
  const hasXAnswered = !isXPending && state.xProfileDueAt !== undefined;
  // Counted from the refusal, not from the start: a request can take a while.
  const waitAfterRefusal = (): Partial<AvatarEnrichMetadata> => ({
    throttledAt: nowUnix(),
    xProfileDueAt,
    ...(hasXAnswered ? { exhaustedAt: undefined } : {}),
  });
  /** The next search for the same request doesn't ask Bluesky again, also not after a merge. */
  const noteBlueskyAnswers = () => {
    const blueskyAnswered = [...answered].filter((url) => url.startsWith(BLUESKY_PROFILE_URL));
    const survivor = resolveSurvivingContactId(contactId);
    if (isRequested && blueskyAnswered.length > 0 && openRequest(survivor) === state.autoRequested) {
      patchAvatarEnrichMetadata(survivor, { blueskyAnswered });
    }
  };

  const isResting = isXPending && areLookupServicesResting(contact, ctx);
  const fetchImpl = lookup ? ctx.fetchImpl : noteUnavatarRefusals(ctx.fetchImpl);
  for (const url of state.blueskyAnswered ?? []) answered.add(url);
  const sources = listSources(contactId, isRequested);
  const keysBefore = sources.map(sourceKey).sort().join();
  const isAnswered = (source: AvatarSource) => answered.has(sourceUrl(source));
  /** The contact is gone or got a picture, other accounts or addresses: no verdict on what it is now. */
  const isChanged = () => hasAvatarPresent(contactId) || !isProfilePipelineContact(contactId) ||
    sourceKeys(contactId, isRequested).join() !== keysBefore;
  const skipChanged = (): PipelineContactOutcome =>
    hasAvatarPresent(contactId) ? skipWithPicture() : { contactId, status: "skipped", reason: "contact_changed" };

  /** Asks these sources in turn. Undefined when none of them has a picture. */
  const trySources = async (from: AvatarSource[]): Promise<PipelineContactOutcome | undefined> => {
    const commit = await commitFirstWorkingCandidate(from, {
      contactId, isRequested, fetchImpl, limitedHosts, answered, deadline: lookup?.deadline,
    });
    if (commit.status === "cached") {
      if (openRequest(contactId)) patchAvatarEnrichMetadata(contactId, REQUEST_ENDED);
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
    noteBlueskyAnswers();
    // Throttling is not a verdict on the contact, so it stays in the backlog — but it must not stay
    // at the *head* of it. The planner orders deterministically, so without a cooldown the same
    // throttled batch is re-selected forever and everything behind it starves.
    if (commit.status === "transient") {
      patchAvatarEnrichMetadata(contactId, waitAfterRefusal());
      return {
        contactId,
        status: "failed",
        reason: commit.message,
        detail: { source: "avatar_cache" },
      };
    }
    if (commit.status === "limited") return leaveOutLimitedHost(contactId, commit.host, waitAfterRefusal());
    return commit.status === "changed" || isChanged() ? skipChanged() : undefined;
  };

  const outcome = await trySources(sources.filter((source) =>
    source.source !== GRAVATAR_SOURCE &&
    !isAnswered(source) &&
    (!lookup || isAutoLookupSource(source)) &&
    (!isResting || !("blueskyActor" in source || isLookupServiceUrl(source.avatarUrl)))));
  if (outcome) return outcome;

  if (isResting) {
    patchAvatarEnrichMetadata(contactId, { xProfileDueAt });
    return { contactId, status: "skipped", reason: "x_profile_pending" };
  }

  const email = resolveContactPrimaryEmail(contactId);
  if (email && isRequested) {
    // Asked for, so it is stored like every other picture instead of being shown from Gravatar.
    const gravatar = await trySources(sources.filter((source) =>
      source.source === GRAVATAR_SOURCE && !isAnswered(source)));
    if (gravatar) return gravatar;
    patchAvatarEnrichMetadata(contactId, { gravatarMissAt: nowUnix(), gravatarVerifiedAt: undefined });
  } else if (email) {
    if (limitedHosts?.has(GRAVATAR)) return leaveOutLimitedHost(contactId, GRAVATAR, waitAfterRefusal());
    const probe = await probeGravatar(email, fetchImpl);
    if (probe.status !== "failed" && isChanged()) return skipChanged();
    if (probe.status === "verified") {
      patchAvatarEnrichMetadata(contactId, { gravatarVerifiedAt: nowUnix() });
      return { contactId, status: "verified", detail: { source: "gravatar" } };
    }
    if (probe.status === "failed") {
      if (probe.isLimited) limitedHosts?.add(GRAVATAR);
      if (probe.isLimited || hasXAnswered) patchAvatarEnrichMetadata(contactId, waitAfterRefusal());
      return { contactId, status: "failed", reason: probe.message, detail: { source: "gravatar" } };
    }
    answered.add(gravatarProbeUrl(email));
    patchAvatarEnrichMetadata(contactId, { gravatarMissAt: nowUnix() });
  }

  // A request that came in during this search is still open.
  if (openRequest(contactId) === state.autoRequested) {
    patchAvatarEnrichMetadata(contactId, { ...REQUEST_ENDED, exhaustedAt: nowUnix(), xProfileDueAt });
  }
  return { contactId, status: "skipped", reason: isXPending ? "x_profile_pending" : "no_source" };
}

/** The services a lookup right after the answer may ask. All other pictures wait for the sweep. */
const AUTO_LOOKUP_HOSTS = ["www.gravatar.com", "unavatar.io", BLUESKY_IMAGE_HOST];
/** https, one of these hosts, and nothing but the host between the scheme and the path. */
export function isAutoLookupUrl(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const { href, hostname } = new URL(raw);
  return AUTO_LOOKUP_HOSTS.includes(hostname) && href.startsWith(`https://${hostname}/`);
}

function isAutoLookupSource(source: AvatarSource): boolean {
  return "blueskyActor" in source || isAutoLookupUrl(source.avatarUrl);
}

export type AvatarOutcome = "cached" | "queued" | "not_found";

/** What a request for this contact's picture comes to. Reads the database only. */
function planRequestedAvatar(contactId: string): "cached" | "not_found" | "lookup" | { sweepAt: number } {
  if (hasAvatarPresent(contactId)) return "cached";
  // Archived contacts, the user's own one and platform accounts are nobody to look up.
  if (!isProfilePipelineContact(contactId)) return "not_found";
  const sources = listSources(contactId, true);
  if (sources.length === 0) return "not_found";
  // The second from which the planner takes a contact that was refused.
  const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
  const { throttledAt = 0 } = readAvatarEnrich(contact?.metadata ?? null);
  const dueAt = throttledAt + AVATAR_THROTTLE_COOLDOWN_SECONDS + 1;
  // A stored address elsewhere is the better picture, and only the sweep or the pipeline loads it.
  if (!sources.every(isAutoLookupSource)) return { sweepAt: Math.max(nowUnix(), dueAt) };
  return dueAt > nowUnix() ? { sweepAt: dueAt } : "lookup";
}

/**
 * Takes an agent's request for a picture, after the contact is saved. Decides from the database, so
 * the tool answers before the first request leaves, and a failure here never fails the write. Once
 * the request is noted the answer is "queued": a sweep or a pipeline run finds the note.
 */
export function queueContactAvatar(
  contactId: string,
  afterResponse?: (work: () => Promise<void>) => void,
): AvatarOutcome {
  const request = nanoid();
  let plan: ReturnType<typeof planRequestedAvatar>;
  try {
    plan = planRequestedAvatar(contactId);
    if (plan === "cached" || plan === "not_found") return plan;
    patchAvatarEnrichMetadata(contactId, { ...REQUEST_ENDED, autoRequested: request, exhaustedAt: undefined });
  } catch {
    return "not_found";
  }
  try {
    if (plan !== "lookup") {
      requestAvatarCacheSweep(plan.sweepAt);
      return "queued";
    }
    const fetchImpl = fetch;
    // Those that run now can be over when the lookup starts, but their answers count for it.
    const before = [...(searching.get(contactId) ?? [])];
    const work = () => lookUpRequestedAvatar(contactId, request, fetchImpl, before).catch(() => undefined);
    if (afterResponse) afterResponse(work);
    else setImmediate(() => void work());
  } catch (error) {
    console.error("[avatar] The lookup didn't start; the request stays open:", error);
    try {
      requestAvatarCacheSweep(plan === "lookup" ? nowUnix() : plan.sweepAt);
    } catch {
      // The request is noted, so the next sweep or pipeline run finds it.
    }
  }
  return "queued";
}

type RunningSearch = { isLookup: boolean; answered: Set<string>; done: Promise<unknown> };

// By contact, and on the process: the scheduler and the tools each have a copy of this module.
const searching = ((globalThis as typeof globalThis & {
  __signalsAvatarSearches?: Map<string, Set<RunningSearch>>;
}).__signalsAvatarSearches ??= new Map());

function whileSearching<T>(
  contactId: string,
  isLookup: boolean,
  answered: Set<string>,
  search: () => Promise<T>,
): Promise<T> {
  const here = searching.get(contactId) ?? new Set();
  searching.set(contactId, here);
  const done = search().finally(() => {
    here.delete(running);
    if (here.size === 0 && searching.get(contactId) === here) searching.delete(contactId);
  });
  const running: RunningSearch = { isLookup, answered, done };
  here.add(running);
  return done;
}

/**
 * After the answer, once for each request. Stands back while another search is at this contact, and
 * doesn't repeat what that one asked. What is changed meanwhile, or merged into another contact,
 * stays requested for the sweep that is armed here. A newer request has a lookup of its own.
 */
async function lookUpRequestedAvatar(
  requestedFor: string,
  request: string,
  fetchImpl: typeof fetch,
  before: RunningSearch[],
): Promise<void> {
  const answered = new Set<string>();
  const waitFor = async (other: RunningSearch) => {
    await other.done.catch(() => undefined);
    for (const url of other.answered) answered.add(url);
  };
  await Promise.all(before.map(waitFor));
  let contactId = resolveSurvivingContactId(requestedFor);
  while (searching.has(contactId)) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- another search or a merge can come in during each wait
    await Promise.all([...(searching.get(contactId) ?? [])].map(waitFor));
    contactId = resolveSurvivingContactId(requestedFor);
  }
  // Decided again, because the contact can have changed since the answer.
  if (openRequest(contactId) !== request) return;
  if (planRequestedAvatar(contactId) === "lookup") {
    const target = contactId;
    const outcome = await whileSearching(
      target, true, answered, () => attemptRequestedAvatar(target, fetchImpl, answered),
    );
    contactId = resolveSurvivingContactId(requestedFor);
    // Refused while it was merged into another contact: that one waits now.
    if (outcome?.status === "failed" && contactId !== target) {
      patchAvatarEnrichMetadata(contactId, { throttledAt: nowUnix() });
    }
    if (openRequest(contactId) !== request) return;
  }
  const rest = planRequestedAvatar(contactId);
  if (rest === "lookup") requestAvatarCacheSweep(nowUnix());
  else if (typeof rest === "object") requestAvatarCacheSweep(rest.sweepAt);
}

/** One attempt within one deadline. */
async function attemptRequestedAvatar(
  contactId: string,
  fetchImpl: typeof fetch,
  answered: Set<string>,
): Promise<PipelineContactOutcome | void> {
  const deadline = AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS);
  return enrichOneContact(contactId, {
    workflowRunId: `avatar-auto-${contactId}`,
    stepId: "avatar",
    trigger: "scheduled",
    forcePersona: false,
    personaStale: false,
    isExplicitSelection: true,
    fetchImpl: withUnavatarCooldown((url, init) =>
      fetchImpl(url, { ...init, signal: deadline, redirect: "error", credentials: "omit" })),
    env: {},
    appendThreadMessage: async () => undefined,
  }, answered, { deadline }).catch(() => patchAvatarEnrichMetadata(contactId, { throttledAt: nowUnix() }));
}

/** For the sweep and the pipeline: a lookup that runs right now for this contact isn't repeated. */
async function enrichUnlessLookedUp(
  contactId: string,
  ctx: PipelineStepContext,
): Promise<PipelineContactOutcome> {
  const lookup = [...(searching.get(contactId) ?? [])].find(({ isLookup }) => isLookup);
  if (lookup) {
    await lookup.done.catch(() => undefined);
    if (!hasAvatarPresent(contactId)) return { contactId, status: "skipped", reason: "avatar_just_looked_up" };
  }
  const answered = new Set<string>();
  return whileSearching(contactId, false, answered, () => enrichOneContact(contactId, ctx, answered));
}

/** Deterministic avatar enrichment for pipeline code steps (§6). */
export async function enrichContactAvatars(
  contactIds: string[],
  ctx: PipelineStepContext,
): Promise<PipelineStepReport> {
  const outcomes: PipelineContactOutcome[] = [];
  for (const contactId of contactIds) {
    const startedAtMs = Date.now();
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- one contact at a time, so that a refusal stops the rest
    const outcome = await enrichUnlessLookedUp(contactId, ctx);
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
