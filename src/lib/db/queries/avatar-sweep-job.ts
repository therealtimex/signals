import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { scheduledJobs } from "@/lib/db/schema";

export const AVATAR_CACHE_SWEEP_JOB_TYPE = "maintenance:avatar-cache-sweep";

/**
 * Store the next sweep, unless one is waiting already. A waiting sweep keeps its time, whoever asks
 * and for whatever time: it can be the pause after a source refused everybody, and a sweep that is
 * pulled forward asks that source again for contacts nobody asked about.
 */
export function armAvatarCacheSweep(runAt: number): boolean {
  const waiting = db
    .select({ id: scheduledJobs.id })
    .from(scheduledJobs)
    .where(
      and(
        eq(scheduledJobs.jobType, AVATAR_CACHE_SWEEP_JOB_TYPE),
        eq(scheduledJobs.status, "pending"),
        eq(scheduledJobs.enabled, 1),
      ),
    )
    .get();
  if (waiting) return false;

  db.insert(scheduledJobs)
    .values({
      id: nanoid(),
      jobType: AVATAR_CACHE_SWEEP_JOB_TYPE,
      status: "pending",
      runAt,
      enabled: 1,
      payload: JSON.stringify({}),
    })
    .run();
  return true;
}
