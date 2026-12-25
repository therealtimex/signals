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

// On the process, because Next.js can load this module once for the scheduler and once for the
// tools. A sweep that ends with the process leaves nothing behind here, unlike its database row.
const running = ((globalThis as typeof globalThis & {
  __signalsAvatarSweeps?: { count: number; wantedAt?: number };
}).__signalsAvatarSweeps ??= { count: 0 });

/** The scheduled sweep runs in here, together with its own planning of the next one. */
export async function whileAvatarSweepRuns<T>(sweep: () => Promise<T>): Promise<T> {
  running.count += 1;
  try {
    return await sweep();
  } finally {
    running.count -= 1;
    const { wantedAt } = running;
    if (running.count === 0 && wantedAt !== undefined) {
      running.wantedAt = undefined;
      // Stores nothing after a sweep that planned the next one. One that failed did not.
      armAvatarCacheSweep(wantedAt);
    }
  }
}

/**
 * A sweep for a contact an agent asked about. While a sweep runs, that one plans the next, and it
 * takes this contact along: a sweep stored now would run beside it, or cut its pause short.
 */
export function requestAvatarCacheSweep(runAt: number): void {
  if (running.count === 0) armAvatarCacheSweep(runAt);
  else running.wantedAt = Math.min(running.wantedAt ?? runAt, runAt);
}
