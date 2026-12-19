import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { scheduledJobs } from "@/lib/db/schema";

export const AVATAR_CACHE_SWEEP_JOB_TYPE = "maintenance:avatar-cache-sweep";

/** Keep one pending sweep at the earliest requested time, including while another sweep runs. */
export function scheduleAvatarCacheSweep(runAt: number): boolean {
  return db.transaction(tx => {
    const pending = tx.select({ id: scheduledJobs.id, runAt: scheduledJobs.runAt })
      .from(scheduledJobs)
      .where(and(
        eq(scheduledJobs.jobType, AVATAR_CACHE_SWEEP_JOB_TYPE),
        eq(scheduledJobs.status, "pending"),
        eq(scheduledJobs.enabled, 1),
      )).get();
    if (pending) {
      if (pending.runAt <= runAt) return false;
      tx.update(scheduledJobs).set({ runAt }).where(eq(scheduledJobs.id, pending.id)).run();
    } else {
      tx.insert(scheduledJobs).values({
        id: nanoid(), jobType: AVATAR_CACHE_SWEEP_JOB_TYPE, status: "pending",
        runAt, enabled: 1, payload: JSON.stringify({}),
      }).run();
    }
    return true;
  }, { behavior: "immediate" });
}
