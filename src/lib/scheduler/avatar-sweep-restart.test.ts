import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contacts, scheduledJobs } from "@/lib/db/schema";
import { AVATAR_CACHE_SWEEP_JOB_TYPE, ensureAvatarCacheSweepJob } from "@/lib/db/avatar-cache-sweep";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { AVATAR_THROTTLE_COOLDOWN_SECONDS } from "@/lib/db/queries/profile-pipeline-backlog";
import { executeScheduledJob, initScheduler, stopScheduler } from "@/lib/scheduler/runner";
import { resetCoreTables } from "@/test/db";

const START = 1_800_000_000;
const HOUR = 3_600;
const DAYS_2 = 48 * HOUR;

let now = START;
let seeded = 0;
const asked: { service: string; url: string; at: number }[] = [];

const SERVICES: Record<string, string> = {
  "pbs.twimg.com": "X pictures",
  "media.licdn.com": "LinkedIn pictures",
  "unavatar.io": "unavatar.io",
  "www.gravatar.com": "Gravatar",
};

/** A contact whose only source is `service`, refused at `throttledAt` when that is given. */
function contactFor(service: string, name: string, throttledAt?: number): void {
  const contact = createContact({ name });
  const identity = { contactId: contact.id, platformUserId: name, isActive: 1 };
  if (service === "X pictures") {
    createIdentity({ ...identity, platform: "x", avatarUrl: `https://pbs.twimg.com/${name}.png` });
  } else if (service === "LinkedIn pictures") {
    createIdentity({ ...identity, platform: "linkedin", avatarUrl: `https://media.licdn.com/${name}.png` });
  } else if (service === "unavatar.io") {
    createIdentity({ ...identity, platform: "x", platformHandle: name });
  } else {
    createIdentity({ ...identity, platform: "gmail" });
    createContactChannel({
      contactId: contact.id, channelType: "email", value: `${name}@example.test`, isPrimary: true, source: "test",
    });
  }
  db.update(contacts)
    .set({
      // The planner takes the lowest score first. Equal ones would go by their random ids.
      enrichmentScore: seeded++,
      metadata: JSON.stringify(throttledAt === undefined ? {} : { avatarEnrich: { throttledAt } }),
    })
    .where(eq(contacts.id, contact.id))
    .run();
}

const sweeps = (status: string) =>
  db.select().from(scheduledJobs).all()
    .filter((job) => job.jobType === AVATAR_CACHE_SWEEP_JOB_TYPE && job.status === status);
const waitingSweeps = () => sweeps("pending");

/** Runs the sweeps that are due, and waits for those that a start of Signals has begun. */
async function runDueSweeps(): Promise<void> {
  for (const job of waitingSweeps().filter(({ runAt }) => runAt <= now)) executeScheduledJob(job.id);
  await vi.waitFor(() => expect(sweeps("running")).toEqual([]));
}

/** Two days in which Signals starts again at each of `restarts`; every sweep runs at its own second. */
async function twoDays(restarts: number[]): Promise<void> {
  const end = START + DAYS_2;
  const starts = [...restarts];
  for (;;) {
    const next = Math.min(starts[0] ?? Infinity, ...waitingSweeps().map((job) => job.runAt));
    if (next > end) return;
    now = Math.max(now, next);
    if (starts[0] === now) {
      starts.shift();
      initScheduler();
      stopScheduler();
    }
    await runDueSweeps();
    expect(waitingSweeps().length).toBeLessThanOrEqual(1);
  }
}

function perService(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { service } of asked) counts[service] = (counts[service] ?? 0) + 1;
  return counts;
}

/** A restart every 50 minutes. None of them falls on the second of a sweep. */
const EVERY_50_MINUTES = Array.from({ length: 57 }, (_, i) => START + 600 + i * 50 * 60);

describe("picture requests in two days when Signals starts again and again", () => {
  beforeEach(() => {
    resetCoreTables();
    now = START;
    seeded = 0;
    asked.length = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now * 1_000);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const { hostname } = new URL(url);
      asked.push({ service: SERVICES[hostname] ?? hostname, url: String(url), at: now });
      return new Response(null, { status: 503 });
    });
  });

  afterEach(() => {
    stopScheduler();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe.each(["X pictures", "LinkedIn pictures", "unavatar.io"])("%s refuse everybody", (service) => {
    it.each([
      { waiting: "two groups of three, refused an hour apart", groups: 2, apart: HOUR },
      { waiting: "four groups of three, refused an hour apart", groups: 4, apart: HOUR },
      { waiting: "eight groups of three, refused 40 minutes apart", groups: 8, apart: 40 * 60 },
    ].flatMap((row) => [{ ...row, restarts: 0 }, { ...row, restarts: EVERY_50_MINUTES.length }]))(
      "asks 24 times for $waiting, with $restarts restarts", async ({ groups, apart, restarts }) => {
        for (let group = 0; group < groups; group++) {
          for (const person of ["a", "b", "c"]) contactFor(service, `${person}${group}`, START - group * apart);
        }
        ensureAvatarCacheSweepJob();
        await twoDays(EVERY_50_MINUTES.slice(0, restarts));
        expect(perService()).toEqual({ [service]: 24 });
      },
    );
  });

  it("asks each service as often with restarts as without, for new contacts of every kind", async () => {
    const counts: Record<string, number>[] = [];
    for (const restarts of [[], EVERY_50_MINUTES]) {
      resetCoreTables();
      now = START;
      seeded = 0;
      asked.length = 0;
      for (const service of ["X pictures", "LinkedIn pictures", "unavatar.io"]) {
        for (const person of ["a", "b", "c", "d"]) contactFor(service, `${person}${service.length}`);
      }
      ensureAvatarCacheSweepJob();
      await twoDays(restarts);
      counts.push(perService());
      const last = new Map<string, number>();
      for (const { url, at } of asked) {
        expect(at - (last.get(url) ?? -Infinity)).toBeGreaterThan(AVATAR_THROTTLE_COOLDOWN_SECONDS);
        last.set(url, at);
      }
    }
    expect(counts[1]).toEqual(counts[0]);
  });
});
