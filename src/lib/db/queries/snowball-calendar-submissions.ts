import { and, desc, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { snowballCalendarSubmissions, snowballCalendarDeployments } from "@/lib/db/schema";
import { SNOWBALL_SEED_DEDUPE_WINDOW_MS } from "./snowball-seed-ledger";

/** Expiring worker locks never own the identity of a business occurrence. */
export function retainedCalendarIntent(urlHash: string) {
  const previous = db.select().from(snowballCalendarSubmissions)
    .where(eq(snowballCalendarSubmissions.urlHash, urlHash))
    .orderBy(desc(snowballCalendarSubmissions.createdAt), desc(snowballCalendarSubmissions.requestKey)).get();
  return previous && (previous.acceptedAt === null || Math.floor(Date.now() / 1000) - previous.acceptedAt < SNOWBALL_SEED_DEDUPE_WINDOW_MS / 1000) ? previous : null;
}
export function reserveCalendarIntent(urlHash: string, intent: Record<string, unknown>, deployment: { deploymentKey: string; revision: string } | null = null) {
  return db.transaction(() => {
    const previous = retainedCalendarIntent(urlHash);
    const now = Math.floor(Date.now() / 1000);
    // Unresolved submissions survive TTL, ledger pruning and config changes.
    if (previous) return previous;
    const requestKey = `signals-scout-${nanoid()}`;
    return db.insert(snowballCalendarSubmissions).values({ requestKey, urlHash,
      intentJson: JSON.stringify({ ...intent, requestKey }), deploymentKey: deployment?.deploymentKey, deploymentRevision: deployment?.revision,
      createdAt: now, updatedAt: now }).returning().get();
  });
}
export function acceptCalendarIntent(requestKey: string, calendarEventUuid: string, admissionState: string, templateDigest?: string) {
  const now = Math.floor(Date.now() / 1000);
  return db.transaction(() => {
    const intent = db.select().from(snowballCalendarSubmissions).where(eq(snowballCalendarSubmissions.requestKey, requestKey)).get();
    const digest = typeof templateDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(templateDigest) ? templateDigest : null;
    if (digest && intent?.deploymentKey && intent.deploymentRevision) {
      db.update(snowballCalendarDeployments).set({ lastConfirmedTemplateDigest: digest, updatedAt: now })
        .where(and(eq(snowballCalendarDeployments.deploymentKey, intent.deploymentKey), eq(snowballCalendarDeployments.revision, intent.deploymentRevision))).run();
    }
    return db.update(snowballCalendarSubmissions).set({ calendarEventUuid, admissionState, templateDigest: digest, acceptedAt: now, updatedAt: now })
      .where(eq(snowballCalendarSubmissions.requestKey, requestKey)).run();
  });
}

export function reserveCalendarDeployment(deploymentKey: string, configurationDigest: string) {
  return db.transaction(() => {
    const previous = db.select().from(snowballCalendarDeployments).where(eq(snowballCalendarDeployments.deploymentKey, deploymentKey)).get();
    if (previous?.configurationDigest === configurationDigest) return previous;
    const now = Math.floor(Date.now() / 1000);
    const next = { deploymentKey, revision: nanoid(), configurationDigest,
      predecessorTemplateDigest: previous?.lastConfirmedTemplateDigest ?? null,
      lastConfirmedTemplateDigest: previous?.lastConfirmedTemplateDigest ?? null, updatedAt: now };
    return db.insert(snowballCalendarDeployments).values(next)
      .onConflictDoUpdate({ target: snowballCalendarDeployments.deploymentKey, set: next }).returning().get();
  });
}
