import { and, desc, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { snowballCalendarSubmissions } from "@/lib/db/schema";
import { SNOWBALL_SEED_DEDUPE_WINDOW_MS } from "./snowball-seed-ledger";

/** Expiring worker locks never own the identity of a business occurrence. */
export function reserveCalendarIntent(urlHash: string, intent: Record<string, unknown>) {
  return db.transaction(() => {
    const previous = db.select().from(snowballCalendarSubmissions)
      .where(eq(snowballCalendarSubmissions.urlHash, urlHash))
      .orderBy(desc(snowballCalendarSubmissions.createdAt), desc(snowballCalendarSubmissions.requestKey)).get();
    const now = Math.floor(Date.now() / 1000);
    // Unresolved submissions survive TTL, ledger pruning and config changes.
    if (previous && (previous.acceptedAt === null || now - previous.acceptedAt < SNOWBALL_SEED_DEDUPE_WINDOW_MS / 1000)) return previous;
    const requestKey = `signals-scout-${nanoid()}`;
    return db.insert(snowballCalendarSubmissions).values({ requestKey, urlHash,
      intentJson: JSON.stringify({ ...intent, requestKey }), createdAt: now, updatedAt: now }).returning().get();
  });
}
export function acceptCalendarIntent(requestKey: string, calendarEventUuid: string, admissionState: string) {
  const now = Math.floor(Date.now() / 1000);
  return db.update(snowballCalendarSubmissions).set({ calendarEventUuid, admissionState, acceptedAt: now, updatedAt: now })
    .where(and(eq(snowballCalendarSubmissions.requestKey, requestKey))).run();
}
