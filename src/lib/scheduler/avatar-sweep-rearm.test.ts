import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contacts, scheduledJobs } from "@/lib/db/schema";
import {
  AVATAR_CACHE_SWEEP_BATCH,
  AVATAR_CACHE_SWEEP_JOB_TYPE,
  ensureAvatarCacheSweepJob,
} from "@/lib/db/avatar-cache-sweep";
import { loadContactAvatarUploadAssetId } from "@/lib/db/queries/contact-dto";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { AVATAR_THROTTLE_COOLDOWN_SECONDS } from "@/lib/db/queries/profile-pipeline-backlog";
import { getDueJobs, getScheduledJob } from "@/lib/db/queries/scheduled-jobs";
import { executeScheduledJob, initScheduler, stopScheduler } from "@/lib/scheduler/runner";
import { resetCoreTables } from "@/test/db";

const START = 1_800_000_000;
const COOLDOWN_END = START + AVATAR_THROTTLE_COOLDOWN_SECONDS + 1;

let now = START;
const requests: string[] = [];
let respond: () => Response;

const refused = () => new Response(null, { status: 503 });
const missing = () => new Response(null, { status: 404 });
const image = () => new Response("image", { headers: { "content-type": "image/png" } });

/** A stored image address on a host without a request quota, so each contact costs one request. */
function contactWithPicture(name: string): string {
  const contact = createContact({ name });
  createIdentity({
    contactId: contact.id,
    platform: "x",
    platformUserId: `id-${name}`,
    avatarUrl: `https://pbs.twimg.com/${name}.png`,
    isActive: 1,
  });
  return contact.id;
}

const pendingSweeps = () =>
  db.select().from(scheduledJobs).all()
    .filter((job) => job.jobType === AVATAR_CACHE_SWEEP_JOB_TYPE && job.status === "pending");

/** What the minute tick does: run every due job, then wait for the sweeps to finish. */
async function tick(): Promise<void> {
  const due = getDueJobs();
  for (const job of due) executeScheduledJob(job.id);
  await vi.waitFor(() => {
    for (const job of due) expect(getScheduledJob(job.id)?.status).toBe("completed");
  });
}

describe("avatar sweep after a temporary refusal", () => {
  beforeEach(() => {
    resetCoreTables();
    now = START;
    requests.length = 0;
    respond = refused;
    vi.spyOn(Date, "now").mockImplementation(() => now * 1_000);
    vi.stubGlobal("fetch", async (url: string | URL) => {
      requests.push(String(url));
      return respond();
    });
  });

  afterEach(() => {
    stopScheduler();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("arms one sweep for the end of the cooldown when its last contact is refused", async () => {
    const contactId = contactWithPicture("ada");
    ensureAvatarCacheSweepJob();
    await tick();
    expect(requests).toHaveLength(1);
    expect(pendingSweeps()).toMatchObject([{ runAt: COOLDOWN_END }]);

    // Nothing is due, and nothing is asked for, until the cooldown is over.
    now = COOLDOWN_END - 1;
    await tick();
    expect(requests).toHaveLength(1);

    now = COOLDOWN_END;
    respond = image;
    await tick();
    expect(loadContactAvatarUploadAssetId(contactId)).toBeTruthy();
    expect(requests).toHaveLength(2);
    expect(pendingSweeps()).toHaveLength(0);
  });

  it("arms one sweep for the end of the cooldown when it gave up on several refusals", async () => {
    for (const name of ["ada", "bea", "cy"]) contactWithPicture(name);
    ensureAvatarCacheSweepJob();
    await tick();
    expect(requests).toHaveLength(3);
    expect(pendingSweeps()).toMatchObject([{ runAt: COOLDOWN_END }]);
  });

  it("keeps that one sweep when the app restarts during the cooldown", async () => {
    contactWithPicture("ada");
    ensureAvatarCacheSweepJob();
    await tick();

    for (const later of [60, 3_600]) {
      now = START + later;
      initScheduler();
      stopScheduler();
      expect(pendingSweeps()).toMatchObject([{ runAt: COOLDOWN_END }]);
    }
    expect(requests).toHaveLength(1);
  });

  it("arms the sweep at a restart on an install where it had already stopped", async () => {
    contactWithPicture("ada");
    ensureAvatarCacheSweepJob();
    await tick();
    db.delete(scheduledJobs).run();

    now = START + 3_600;
    initScheduler();
    expect(pendingSweeps()).toMatchObject([{ runAt: COOLDOWN_END }]);
    expect(requests).toHaveLength(1);
  });

  it("asks once per cooldown while the refusal lasts", async () => {
    contactWithPicture("ada");
    ensureAvatarCacheSweepJob();
    for (let round = 1; round <= 4; round++) {
      await tick();
      expect(requests).toHaveLength(round);
      expect(pendingSweeps()).toHaveLength(1);
      now += 60;
      await tick();
      expect(requests).toHaveLength(round);
      now = pendingSweeps()[0]!.runAt;
    }
  });

  it("waits for the first of several cooldowns", async () => {
    contactWithPicture("ada");
    ensureAvatarCacheSweepJob();
    await tick();
    db.delete(scheduledJobs).run();

    now = START + 3_600;
    contactWithPicture("bea");
    ensureAvatarCacheSweepJob();
    await tick();
    expect(requests).toHaveLength(2);
    expect(pendingSweeps()).toMatchObject([{ runAt: COOLDOWN_END }]);
  });

  it("arms nothing when no contact is left to retry", async () => {
    contactWithPicture("ada");
    respond = missing;
    ensureAvatarCacheSweepJob();
    await tick();
    expect(pendingSweeps()).toHaveLength(0);

    // Refused, then archived: the sweep would leave this contact out, so it must not wait for it.
    const archived = contactWithPicture("bea");
    db.update(contacts)
      .set({ metadata: JSON.stringify({ archived: 1, avatarEnrich: { throttledAt: START } }) })
      .where(eq(contacts.id, archived))
      .run();
    expect(ensureAvatarCacheSweepJob()).toBe(false);
  });

  it("still comes back after 15 minutes while contacts are waiting for their first try", async () => {
    for (let i = 0; i <= AVATAR_CACHE_SWEEP_BATCH; i++) contactWithPicture(`person${i}`);
    respond = image;
    ensureAvatarCacheSweepJob();
    await tick();
    expect(requests).toHaveLength(AVATAR_CACHE_SWEEP_BATCH);
    expect(pendingSweeps()).toMatchObject([{ runAt: START + 15 * 60 }]);
  });
});
