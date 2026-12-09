import { createHash } from "node:crypto";
import { and, desc, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { snowballCalendarSubmissions, snowballCalendarDeployments, snowballCalendarDeploymentTemplates, snowballSeedLedger } from "@/lib/db/schema";
import { SNOWBALL_SEED_CLAIM_TTL_MS, SNOWBALL_SEED_DEDUPE_WINDOW_MS } from "./snowball-seed-ledger";

function configurationDigestFromIntent(intentJson: string) {
  try {
    const definition: unknown = JSON.parse(intentJson)?.template?.definition;
    return definition && typeof definition === "object" && !Array.isArray(definition)
      ? createHash("sha256").update(JSON.stringify(definition)).digest("hex") : null;
  } catch { return null; }
}
function rememberTemplate(deploymentKey: string, configurationDigest: string, templateDigest: string) {
  db.insert(snowballCalendarDeploymentTemplates).values({ deploymentKey, configurationDigest, templateDigest })
    .onConflictDoNothing().run();
}

/** Expiring worker locks never own the identity of a business occurrence. */
export function retainedCalendarIntent(urlHash: string) {
  const previous = db.select().from(snowballCalendarSubmissions)
    .where(and(eq(snowballCalendarSubmissions.urlHash, urlHash), isNull(snowballCalendarSubmissions.rejectedAt)))
    .orderBy(desc(snowballCalendarSubmissions.createdAt), desc(snowballCalendarSubmissions.requestKey)).get();
  return previous && (previous.acceptedAt === null || Math.floor(Date.now() / 1000) - previous.acceptedAt < SNOWBALL_SEED_DEDUPE_WINDOW_MS / 1000) ? previous : null;
}
export function reserveCalendarIntent(urlHash: string, intent: Record<string, unknown>, deployment: { deploymentKey: string; revision: string; configurationDigest?: string } | null = null, producerBinding: string | null = null) {
  return db.transaction(() => {
    const previous = retainedCalendarIntent(urlHash);
    const now = Math.floor(Date.now() / 1000);
    // Unresolved submissions survive TTL, ledger pruning and config changes.
    if (previous) return previous;
    const requestKey = `signals-scout-${nanoid()}`;
    return db.insert(snowballCalendarSubmissions).values({ requestKey, urlHash,
      intentJson: JSON.stringify({ ...intent, requestKey }), deploymentKey: deployment?.deploymentKey, deploymentRevision: deployment?.revision,
      deploymentConfigurationDigest: deployment?.configurationDigest ?? configurationDigestFromIntent(JSON.stringify(intent)),
      producerBinding, createdAt: now, updatedAt: now }).returning().get();
  });
}
export function acceptCalendarIntent(requestKey: string, calendarEventUuid: string, admissionState: string, templateDigest?: string) {
  const now = Math.floor(Date.now() / 1000);
  return db.transaction(() => {
    const intent = db.select().from(snowballCalendarSubmissions).where(eq(snowballCalendarSubmissions.requestKey, requestKey)).get();
    const digest = typeof templateDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(templateDigest) ? templateDigest : null;
    if (digest && intent?.deploymentKey && intent.deploymentRevision) {
      const configurationDigest = intent.deploymentConfigurationDigest ?? configurationDigestFromIntent(intent.intentJson);
      if (configurationDigest) rememberTemplate(intent.deploymentKey, configurationDigest, digest);
      db.update(snowballCalendarDeployments).set({ lastConfirmedTemplateDigest: digest, updatedAt: now })
        .where(and(eq(snowballCalendarDeployments.deploymentKey, intent.deploymentKey), eq(snowballCalendarDeployments.revision, intent.deploymentRevision))).run();
    }
    return db.update(snowballCalendarSubmissions).set({ calendarEventUuid, admissionState, templateDigest: digest, acceptedAt: now, updatedAt: now })
      .where(eq(snowballCalendarSubmissions.requestKey, requestKey)).run();
  });
}

/** A proven self-reference can never have passed the host's immutable check. */
export function rejectCalendarIntent(requestKey: string, deploymentKey: string, claimToken: string) {
  return db.transaction(() => {
    const intent = db.select().from(snowballCalendarSubmissions).where(and(
      eq(snowballCalendarSubmissions.requestKey, requestKey), eq(snowballCalendarSubmissions.deploymentKey, deploymentKey),
      isNull(snowballCalendarSubmissions.acceptedAt), isNull(snowballCalendarSubmissions.calendarEventUuid),
      isNull(snowballCalendarSubmissions.rejectedAt),
    )).get();
    if (!intent) return false;
    const configurationDigest = intent.deploymentConfigurationDigest ?? configurationDigestFromIntent(intent.intentJson);
    if (!configurationDigest) return false;
    const known = db.select().from(snowballCalendarDeploymentTemplates).where(and(
      eq(snowballCalendarDeploymentTemplates.deploymentKey, deploymentKey), eq(snowballCalendarDeploymentTemplates.configurationDigest, configurationDigest),
    )).get();
    if (!known) return false;
    try {
      if (JSON.parse(intent.intentJson)?.predecessorTemplateDigest !== known.templateDigest) return false;
    } catch { return false; }
    const now = Math.floor(Date.now() / 1000);
    const claim = db.select().from(snowballSeedLedger).where(and(eq(snowballSeedLedger.urlHash, intent.urlHash),
      eq(snowballSeedLedger.id, claimToken), eq(snowballSeedLedger.status, "pending"),
      gte(snowballSeedLedger.enqueuedAt, now - Math.floor(SNOWBALL_SEED_CLAIM_TTL_MS / 1000)),
    )).get();
    if (!claim) return false;
    db.update(snowballCalendarSubmissions).set({ rejectedAt: now, rejectionCode: "CALENDAR_PREDECESSOR_INVALID", updatedAt: now })
      .where(eq(snowballCalendarSubmissions.requestKey, requestKey)).run();
    return true;
  });
}

/**
 * Host refusals decided by the proposal body against RealTimeX's template
 * contract (producerTemplate.js `invalid()`): the same body is refused by this
 * RealTimeX's contract, so a proven rejection retires it, and only a changed
 * proposal is sent again. Every other refusal stays unresolved.
 */
export const FINAL_CALENDAR_REJECTION_CODES: readonly string[] = ["CALENDAR_SUBMISSION_INVALID"];

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * What a proposal asks RealTimeX for, without its per-offer request key and
 * salted due time. Two bodies with the same digest get the same template verdict.
 */
export function calendarProposalDigest(intent: unknown): string | null {
  try {
    const parsed: unknown = typeof intent === "string" ? JSON.parse(intent) : intent;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const { requestKey: _requestKey, dueAt: _dueAt, ...proposal } = parsed as Record<string, unknown>;
    return createHash("sha256").update(canonicalJson(proposal)).digest("hex");
  } catch { return null; }
}

/**
 * The latest finally rejected proposal for this post, when it asks for the same
 * thing again. Times have one-second resolution, so rowid (insertion order) breaks
 * ties: a post holds at most one unresolved intent, so rows are rejected in the
 * order they were inserted.
 */
export function rejectedCalendarProposal(urlHash: string, proposalDigest: string) {
  const latest = db.select().from(snowballCalendarSubmissions)
    .where(and(eq(snowballCalendarSubmissions.urlHash, urlHash), isNotNull(snowballCalendarSubmissions.rejectedAt),
      inArray(snowballCalendarSubmissions.rejectionCode, [...FINAL_CALENDAR_REJECTION_CODES])))
    .orderBy(desc(snowballCalendarSubmissions.rejectedAt), desc(snowballCalendarSubmissions.createdAt), desc(sql`rowid`)).get();
  return latest && calendarProposalDigest(latest.intentJson) === proposalDigest ? latest : null;
}

/**
 * Records a final host refusal. The caller has proven with a status read that
 * the request key holds no submission, and must still hold the live claim.
 */
export function rejectFinalCalendarIntent(requestKey: string, rejectionCode: string, claimToken: string) {
  if (!FINAL_CALENDAR_REJECTION_CODES.includes(rejectionCode)) return false;
  return db.transaction(() => {
    const intent = db.select().from(snowballCalendarSubmissions).where(and(
      eq(snowballCalendarSubmissions.requestKey, requestKey),
      isNull(snowballCalendarSubmissions.acceptedAt), isNull(snowballCalendarSubmissions.calendarEventUuid),
      isNull(snowballCalendarSubmissions.rejectedAt),
    )).get();
    if (!intent) return false;
    const now = Math.floor(Date.now() / 1000);
    const claim = db.select().from(snowballSeedLedger).where(and(eq(snowballSeedLedger.urlHash, intent.urlHash),
      eq(snowballSeedLedger.id, claimToken), eq(snowballSeedLedger.status, "pending"),
      gte(snowballSeedLedger.enqueuedAt, now - Math.floor(SNOWBALL_SEED_CLAIM_TTL_MS / 1000)),
    )).get();
    if (!claim) return false;
    db.update(snowballCalendarSubmissions).set({ rejectedAt: now, rejectionCode, updatedAt: now })
      .where(eq(snowballCalendarSubmissions.requestKey, requestKey)).run();
    return true;
  });
}

export function reserveCalendarDeployment(deploymentKey: string, configurationDigest: string) {
  return db.transaction(() => {
    // Recover facts only from already accepted legacy receipts. Request bodies,
    // keys, due times and unresolved outcomes are never changed by this cache.
    const legacy = db.select().from(snowballCalendarSubmissions).where(and(
      eq(snowballCalendarSubmissions.deploymentKey, deploymentKey), isNull(snowballCalendarSubmissions.deploymentConfigurationDigest),
      isNotNull(snowballCalendarSubmissions.templateDigest), isNotNull(snowballCalendarSubmissions.acceptedAt),
    )).all();
    for (const receipt of legacy) {
      const digest = configurationDigestFromIntent(receipt.intentJson);
      if (!digest || !receipt.templateDigest || !/^sha256:[a-f0-9]{64}$/.test(receipt.templateDigest)) continue;
      rememberTemplate(deploymentKey, digest, receipt.templateDigest);
      db.update(snowballCalendarSubmissions).set({ deploymentConfigurationDigest: digest })
        .where(eq(snowballCalendarSubmissions.requestKey, receipt.requestKey)).run();
    }
    const previous = db.select().from(snowballCalendarDeployments).where(eq(snowballCalendarDeployments.deploymentKey, deploymentKey)).get();
    const known = db.select().from(snowballCalendarDeploymentTemplates).where(and(
      eq(snowballCalendarDeploymentTemplates.deploymentKey, deploymentKey), eq(snowballCalendarDeploymentTemplates.configurationDigest, configurationDigest),
    )).get();
    const selfPredecessor = !!known && previous?.predecessorTemplateDigest === known.templateDigest;
    if (previous?.configurationDigest === configurationDigest && !selfPredecessor) return previous;
    const now = Math.floor(Date.now() / 1000);
    const predecessor = previous?.lastConfirmedTemplateDigest ?? null;
    const next = { deploymentKey, revision: nanoid(), configurationDigest,
      predecessorTemplateDigest: known?.templateDigest === predecessor ? null : predecessor,
      lastConfirmedTemplateDigest: previous?.lastConfirmedTemplateDigest ?? null, updatedAt: now };
    return db.insert(snowballCalendarDeployments).values(next)
      .onConflictDoUpdate({ target: snowballCalendarDeployments.deploymentKey, set: next }).returning().get();
  });
}
