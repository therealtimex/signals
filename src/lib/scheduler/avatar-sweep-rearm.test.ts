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
import {
  AVATAR_ENRICH_RETRY_SECONDS,
  AVATAR_THROTTLE_COOLDOWN_SECONDS,
} from "@/lib/db/queries/profile-pipeline-backlog";
import { getDueJobs, getScheduledJob } from "@/lib/db/queries/scheduled-jobs";
import { executeScheduledJob, initScheduler, stopScheduler } from "@/lib/scheduler/runner";
import { resetCoreTables } from "@/test/db";

const START = 1_800_000_000;
const COOLDOWN_END = START + AVATAR_THROTTLE_COOLDOWN_SECONDS + 1;

let now = START;
let secondsPerRequest = 0;
const askedAt: number[] = [];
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

/** A contact whose picture source refused at `throttledAt`, as an earlier sweep records it. */
function refusedContact(name: string, throttledAt: number): void {
  db.update(contacts)
    .set({ metadata: JSON.stringify({ avatarEnrich: { throttledAt } }) })
    .where(eq(contacts.id, contactWithPicture(name)))
    .run();
}

/** No picture was found at `exhaustedAt`; a run for this contact by name was then refused at `throttledAt`. */
function refusedAfterNoPicture(name: string, throttledAt: number, exhaustedAt: number): void {
  db.update(contacts)
    .set({ metadata: JSON.stringify({ avatarEnrich: { throttledAt, exhaustedAt } }) })
    .where(eq(contacts.id, contactWithPicture(name)))
    .run();
}

/** Ada is refused at START. The others arrive and are refused `later` seconds after that. */
async function adaThenOthers(later: number, others: string[]): Promise<void> {
  contactWithPicture("ada");
  ensureAvatarCacheSweepJob();
  await tick();
  db.delete(scheduledJobs).run();

  now = START + later;
  for (const name of others) contactWithPicture(name);
  ensureAvatarCacheSweepJob();
  await tick();
  expect(requests).toHaveLength(1 + others.length);
}

/** Runs every sweep of 48 hours at its own second, and returns how many requests that took. */
async function requestsIn48Hours(): Promise<number> {
  for (let job = pendingSweeps()[0]; job && job.runAt <= START + 48 * 3_600; job = pendingSweeps()[0]) {
    now = Math.max(now, job.runAt);
    await tick();
  }
  return requests.length;
}

/** No contact is asked for again before its own cooldown has ended. */
function expectOwnCooldownsKept(): void {
  const last = new Map<string, number>();
  requests.forEach((url, i) => {
    const previous = last.get(url);
    if (previous !== undefined) {
      expect(askedAt[i]! - previous).toBeGreaterThan(AVATAR_THROTTLE_COOLDOWN_SECONDS);
    }
    last.set(url, askedAt[i]!);
  });
}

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
    secondsPerRequest = 0;
    requests.length = 0;
    askedAt.length = 0;
    respond = refused;
    vi.spyOn(Date, "now").mockImplementation(() => now * 1_000);
    vi.stubGlobal("fetch", async (url: string | URL) => {
      requests.push(String(url));
      askedAt.push(now);
      now += secondsPerRequest;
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

  it("waits for the first cooldown when a later sweep gave up on three others", async () => {
    await adaThenOthers(3_600, ["bea", "cy", "dee"]);
    expect(pendingSweeps()).toMatchObject([{ runAt: COOLDOWN_END }]);

    // Only Ada's cooldown has ended, so only her picture is asked for.
    now = COOLDOWN_END;
    await tick();
    expect(requests.slice(4)).toEqual(["https://pbs.twimg.com/ada.png"]);
  });

  it("waits for the first cooldown when it ends less than 15 minutes after a sweep", async () => {
    await adaThenOthers(21_300, ["bea"]);
    expect(pendingSweeps()).toMatchObject([{ runAt: COOLDOWN_END }]);
  });

  it("doesn't count the contacts it was just refused as coming due during the pause", async () => {
    // Refusals take time, so the first two of these three are due again just before the pause ends.
    secondsPerRequest = 10;
    await adaThenOthers(3_600, ["bea", "cy", "dee"]);
    expect(pendingSweeps()).toMatchObject([{ runAt: COOLDOWN_END + 10 }]);
  });

  it.each([
    { waiting: "six new contacts", refusedAt: [null, null], expected: 27 },
    { waiting: "two groups of three, refused an hour apart", refusedAt: [START, START - 3_600], expected: 24 },
  ])("keeps the pause while the source refuses everybody: $waiting", async ({ refusedAt, expected }) => {
    refusedAt.forEach((at, group) => {
      for (const name of ["a", "b", "c"]) {
        if (at === null) contactWithPicture(`${name}${group}`);
        else refusedContact(`${name}${group}`, at);
      }
    });
    ensureAvatarCacheSweepJob();
    expect(await requestsIn48Hours()).toBe(expected);
    expectOwnCooldownsKept();
  });

  it("leaves a sweep that waits out the pause where it is when the app restarts", async () => {
    for (const name of ["ada", "bea", "cy"]) refusedContact(name, START - 3_600);
    for (const name of ["dee", "eve", "fay"]) refusedContact(name, START);
    ensureAvatarCacheSweepJob();
    now = COOLDOWN_END - 3_600;
    await tick();
    expect(requests).toHaveLength(3);
    const pauseEnd = now + AVATAR_THROTTLE_COOLDOWN_SECONDS;
    expect(pendingSweeps()).toMatchObject([{ runAt: pauseEnd }]);

    now += 60;
    initScheduler();
    expect(pendingSweeps()).toMatchObject([{ runAt: pauseEnd }]);
  });

  it("waits for the later of a contact's two waits, also when another sweep runs in between", async () => {
    // Ada's 30 days without a picture end two hours after her refusal cooldown; Bea's cooldown
    // ends between the two.
    const adaDue = COOLDOWN_END + 7_200;
    refusedAfterNoPicture("ada", START, adaDue - 1 - AVATAR_ENRICH_RETRY_SECONDS);
    now = START + 7_200;
    ensureAvatarCacheSweepJob();
    expect(pendingSweeps()).toMatchObject([{ runAt: adaDue }]);

    db.delete(scheduledJobs).run();
    refusedContact("bea", START + 3_600);
    ensureAvatarCacheSweepJob();
    expect(pendingSweeps()).toMatchObject([{ runAt: COOLDOWN_END + 3_600 }]);

    now = COOLDOWN_END + 3_600;
    respond = image;
    await tick();
    expect(requests).toEqual(["https://pbs.twimg.com/bea.png"]);
    expect(pendingSweeps()).toMatchObject([{ runAt: adaDue }]);

    now = adaDue;
    await tick();
    expect(requests.slice(1)).toEqual(["https://pbs.twimg.com/ada.png"]);
    expect(pendingSweeps()).toHaveLength(0);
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
