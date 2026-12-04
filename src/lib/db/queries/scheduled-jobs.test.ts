import { beforeEach, describe, expect, it } from "vitest";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { scheduledJobs, workflowTemplates } from "@/lib/db/schema";
import {
  getScheduledJob,
  nextRunFromCron,
  reactivateScheduledJob,
} from "@/lib/db/queries/scheduled-jobs";
import { resetCoreTables } from "@/test/db";

describe("scheduled jobs reactivation", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("re-enabling a failed maintenance schedule resets pending status and next run", () => {
    const jobId = nanoid();
    const pastRunAt = Math.floor(Date.now() / 1000) - 3600;

    db.insert(scheduledJobs)
      .values({
        id: jobId,
        jobType: "maintenance:simulation-transcript-retention",
        status: "failed",
        enabled: 0,
        runAt: pastRunAt,
        cronExpression: "0 0 * * *",
        error: "maintenance sweep failed",
        payload: "{}",
      })
      .run();

    const job = reactivateScheduledJob(jobId)!;

    expect(job.enabled).toBe(1);
    expect(job.status).toBe("pending");
    expect(job.error).toBeNull();
    expect(job.runAt).toBeGreaterThan(pastRunAt);
    expect(getScheduledJob(jobId)?.status).toBe("pending");
  });

  it("does not reactivate agent template schedules locally", () => {
    const templateId = nanoid();
    db.insert(workflowTemplates)
      .values({
        id: templateId,
        name: "Test Template",
        templateType: "prospecting",
        status: "active",
        config: "{}",
      })
      .run();

    const jobId = nanoid();

    db.insert(scheduledJobs)
      .values({
        id: jobId,
        jobType: "workflow",
        templateId,
        status: "failed",
        enabled: 0,
        runAt: Math.floor(Date.now() / 1000) - 3600,
        cronExpression: "0 0 * * *",
        error: "AGENT_ORCHESTRATION_UNAVAILABLE",
        payload: "{}",
      })
      .run();

    expect(reactivateScheduledJob(jobId)).toBeUndefined();
    expect(getScheduledJob(jobId)?.enabled).toBe(0);
    expect(getScheduledJob(jobId)?.status).toBe("failed");
  });
});

describe("nextRunFromCron in a named zone", () => {
  const iso = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString().replace(".000Z", "Z");
  const next = (cron: string, tz: string, from: string) =>
    iso(nextRunFromCron(cron, { tz, from: new Date(from) }));

  // Each row: schedule, zone, from (UTC), expected next run (UTC).
  const cases: Array<[string, string, string, string, string]> = [
    ["Los Angeles, 9:00 the day before spring forward (PST, UTC-8)", "0 9 * * *", "America/Los_Angeles", "2026-03-07T00:00:00Z", "2026-03-07T17:00:00Z"],
    ["Los Angeles, 9:00 on spring-forward day (PDT, UTC-7), from the day before", "0 9 * * *", "America/Los_Angeles", "2026-03-07T18:00:00Z", "2026-03-08T16:00:00Z"],
    ["Los Angeles, 9:00 on spring-forward day (PDT, UTC-7), from after the change", "0 9 * * *", "America/Los_Angeles", "2026-03-08T11:00:00Z", "2026-03-08T16:00:00Z"],
    ["Los Angeles, 2:30 does not exist on spring-forward day and runs at 3:30 PDT", "30 2 * * *", "America/Los_Angeles", "2026-03-07T18:00:00Z", "2026-03-08T10:30:00Z"],
    ["Los Angeles, 2:30 the day after spring forward", "30 2 * * *", "America/Los_Angeles", "2026-03-08T11:00:00Z", "2026-03-09T09:30:00Z"],
    ["Los Angeles, 9:00 the day before fall back (PDT)", "0 9 * * *", "America/Los_Angeles", "2026-10-31T00:00:00Z", "2026-10-31T16:00:00Z"],
    ["Los Angeles, 9:00 on fall-back day (PST)", "0 9 * * *", "America/Los_Angeles", "2026-10-31T17:00:00Z", "2026-11-01T17:00:00Z"],
    ["Los Angeles, 1:30 happens twice on fall-back day and runs at the first (PDT)", "30 1 * * *", "America/Los_Angeles", "2026-11-01T07:00:00Z", "2026-11-01T08:30:00Z"],
    ["Los Angeles, after the first 1:30 the next run is the following day, not the repeated hour", "30 1 * * *", "America/Los_Angeles", "2026-11-01T08:31:00Z", "2026-11-02T09:30:00Z"],
    ["Los Angeles, hourly on fall-back day runs the first 1:00 hour (PDT)", "0 * * * *", "America/Los_Angeles", "2026-11-01T07:00:00Z", "2026-11-01T08:00:00Z"],
    ["Los Angeles, hourly on fall-back day runs the repeated 1:00 hour too (PST)", "0 * * * *", "America/Los_Angeles", "2026-11-01T08:00:00Z", "2026-11-01T09:00:00Z"],
    ["Los Angeles, Sunday 9:00 on spring-forward Sunday", "0 9 * * 0", "America/Los_Angeles", "2026-03-01T20:00:00Z", "2026-03-08T16:00:00Z"],
    ["Los Angeles, every 6 hours keeps 6:00 PDT on spring-forward day", "0 */6 * * *", "America/Los_Angeles", "2026-03-08T08:00:00Z", "2026-03-08T13:00:00Z"],
    ["Ho Chi Minh City, 9:00 (UTC+7, no DST) in March", "0 9 * * *", "Asia/Ho_Chi_Minh", "2026-03-07T18:00:00Z", "2026-03-08T02:00:00Z"],
    ["Ho Chi Minh City, 9:00 in November", "0 9 * * *", "Asia/Ho_Chi_Minh", "2026-10-31T17:00:00Z", "2026-11-01T02:00:00Z"],
    ["Ho Chi Minh City, Monday 8:00 across the UTC date line", "0 8 * * 1", "Asia/Ho_Chi_Minh", "2026-03-08T12:00:00Z", "2026-03-09T01:00:00Z"],
  ];

  it.each(cases)("%s", (_label, cron, tz, from, expected) => {
    expect(next(cron, tz, from)).toBe(expected);
  });

  it("without a zone, reads the schedule in the server process's zone, as every schedule does today", () => {
    const saved = process.env.TZ;
    try {
      const from = new Date("2026-03-01T00:00:00Z");
      process.env.TZ = "America/Los_Angeles";
      expect(iso(nextRunFromCron("0 9 * * *", { from }))).toBe("2026-03-01T17:00:00Z");
      process.env.TZ = "Asia/Ho_Chi_Minh";
      expect(iso(nextRunFromCron("0 9 * * *", { from }))).toBe("2026-03-01T02:00:00Z");
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });

  it("gives the same next runs whatever the process time zone is", () => {
    const processZones = ["UTC", "Asia/Ho_Chi_Minh", "America/Los_Angeles", "Pacific/Chatham"];
    const saved = process.env.TZ;
    try {
      const results = processZones.map((zone) => {
        process.env.TZ = zone;
        return cases.map(([, cron, tz, from]) => next(cron, tz, from));
      });
      for (const result of results) {
        expect(result).toEqual(cases.map(([, , , , expected]) => expected));
      }
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});
