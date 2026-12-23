import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  enqueueSnowballCalendarSeeds,
  formatSnowballCalendarTitle,
  snowballDispatchPrompt,
} from "@/lib/rtx/enqueue-snowball-calendar-seeds";
import { resetCoreTables } from "@/test/db";
import { connectCalendarTasks } from "@/lib/rtx/calendar-connection";
import { db } from "@/lib/db/client";
import { snowballCalendarSubmissions } from "@/lib/db/schema";
import { readSnowballSeedScoutConfig } from "@/lib/workflows/snowball-seed-scout";
import { buildSnowballSeedScoutTemplateConfig } from "@/lib/workflows/snowball-seed-scout";

vi.mock("@/lib/rtx/cli-provisioning", () => ({
  NETWORK_SNOWBALL_DISPATCH_THREAD_SLUG: "network-snowball",
  resolveSignalsRtxWorkspaceSlug: vi.fn(async () => "f3a8c2e1-4d5b-4a7c-8e9f-0a1b2c3d4e5f"),
  resolveNetworkSnowballDispatchThread: vi.fn(
    async () => "f0238db7-6620-4452-9a91-bcdb9dd23fdd",
  ),
}));

// #756: the Scout reads an X post before it proposes it. In these tests every X post is readable.
vi.mock("@/lib/workflows/snowball-sources/public-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workflows/snowball-sources/public-fetch")>()),
  fetchPublicSnowballSource: (await import("@/test/x-post-pages")).readableXPostTransport,
}));

describe("enqueueSnowballCalendarSeeds", () => {
  beforeEach(async () => {
    resetCoreTables();
    // Every send needs a host-confirmed producer; confirm the test credential's
    // up front so each test's fetch mock sees only the submission requests.
    await connectCalendarTasks(
      { REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token", REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101" },
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ producerId: "producer-test", installationRef: "installation-test" }))),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("claims nothing when the deployed Scout identity is not confirmed", async () => {
    const config = { ...readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig()), templateId: "deployment-unconfirmed" };
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "unavailable" }), { status: 401 }));
    const result = await enqueueSnowballCalendarSeeds([{ url: "https://x.com/acme/status/1", platform: "x" }], config,
      { REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "unconfirmed-token", REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101" }, fetchImpl);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("not confirmed") });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(String(fetchImpl.mock.calls[0][0])).toContain("/connect");
    expect(db.select().from(snowballCalendarSubmissions).all()).toHaveLength(0);
  });

  it("keeps an unreadable original intent unresolved without another POST or occurrence", async () => {
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const fetchImpl = vi.fn().mockRejectedValue(new Error("lost response"));
    const config = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const env = { REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token", REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101", SIGNALS_RTX_WORKSPACE_SLUG: "signals" };
    const seeds = [{ url: "https://x.com/acme/status/123", platform: "x" }];
    await enqueueSnowballCalendarSeeds(seeds, config, env, fetchImpl as unknown as typeof fetch);
    const original = db.select().from(snowballCalendarSubmissions).get();
    db.update(snowballCalendarSubmissions).set({ intentJson: '{"dueAt":null}' }).run();
    clock.mockReturnValue(now + 21 * 60_000);
    const result = await enqueueSnowballCalendarSeeds(seeds, config, env, fetchImpl as unknown as typeof fetch);
    expect(result.success && result.failed[0].reason).toContain("outcome unknown");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(db.select().from(snowballCalendarSubmissions).all()).toHaveLength(1);
    expect(db.select().from(snowballCalendarSubmissions).get()?.requestKey).toBe(original?.requestKey);
  });

  it("resends the exact stored body and key after its due time", async () => {
    const now = 1_700_000_000_400;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const fetchImpl = vi.fn().mockRejectedValueOnce(new Error("lost response"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ eventUuid: "evt-retry", admissionState: "pending_review" })));
    const config = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const env = { REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token", REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101" };
    const seeds = [{ url: "https://x.com/acme/status/123", platform: "x" }];
    await enqueueSnowballCalendarSeeds(seeds, config, env, fetchImpl);
    const original = db.select().from(snowballCalendarSubmissions).get()!;
    const body = JSON.parse(original.intentJson);
    clock.mockReturnValue(Math.max(now + 21 * 60_000, Date.parse(body.dueAt) + 60_000));
    const result = await enqueueSnowballCalendarSeeds(seeds, config, env, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][1].body).toBe(original.intentJson);
    expect(fetchImpl.mock.calls[1][1].body).toBe(original.intentJson);
    expect(result.success && result.queued[0]).toMatchObject({ submissionRequestKey: original.requestKey, scheduledAt: body.dueAt });
    expect(db.select().from(snowballCalendarSubmissions).all()).toHaveLength(1);
  });

  it("posts calendar events with snowball metadata", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ eventUuid: "evt-1", admissionState: "pending_review", taskUuid: "task-1" }),
    });

    const scoutConfig = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const result = await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/1", platform: "x" }],
      scoutConfig,
      {
        REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
        RTX_APP_ID: "signals-app",
        RTX_PORT: "3010",
        SIGNALS_RTX_WORKSPACE_SLUG: "signals",
      },
      fetchImpl as unknown as typeof fetch,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.queued).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:3101/api/calendar-agent-submissions");
    expect(String(init?.method)).toBe("POST");
    expect(init?.headers).toMatchObject({ authorization: "RealtimeX-Local-App test-private-launch-token" });
    const body = JSON.parse(String(init?.body));
    expect(body.data.seedValue).toBe("https://x.com/acme/status/1");
    expect(body.template.definition.dispatchKind).toBe("workflow.run");
    expect(body.template.definition.titleFormat).toBe("[Signals] Snowball");
    expect(body.target).toEqual({ workspaceSlug: "f3a8c2e1-4d5b-4a7c-8e9f-0a1b2c3d4e5f", threadSlug: "f0238db7-6620-4452-9a91-bcdb9dd23fdd" });
    expect(body.template.definition.instructions).toContain("http://127.0.0.1:3010/api/snowball-seed-scout/calendar-dispatch");
    expect(body.template.definition.instructions).toContain("realtimex-task");
    expect(body.requestKey).toMatch(/^signals-scout-/);
    expect(result.queued[0]).toMatchObject({
      calendarEventUuid: "evt-1",
      externalTaskUuid: "task-1",
      admissionState: "pending_review",
      submissionRequestKey: body.requestKey,
    });
  });

  // #679: the prompt is the dispatcher's whole contract. `--run` with Signals' own run id is refused
  // by realtimex-task before it sends anything, and "keep the task unresolved" left tasks pending.
  it("tells the dispatcher what to report, how long to ask, and what to do when a report is refused", () => {
    const prompt = snowballDispatchPrompt("http://127.0.0.1:3010");
    const lines = prompt.split("\n");
    expect(lines).toContain("Then do what calendarTaskAction in the answer says, whatever the HTTP status is:");
    expect(lines).toContain("- complete: run the complete command exactly as webhook_auth gives it.");
    expect(lines).toContain("- fail: run the fail command exactly as webhook_auth gives it, with calendarTaskError as its message.");
    expect(lines).toContain("- wait: the run has no result yet. Wait 60 seconds, then send the same request again.");
    expect(lines).toContain(
      "Also wait 60 seconds and send the same request again when there is no answer or the answer has no calendarTaskAction. " +
      "Stop after 15 requests or 15 minutes, whichever comes first. " +
      "If there is still no complete or fail by then, run the complete command if the last answer has dispatchState=accepted, " +
      "otherwise the fail command with the message 'Signals gave no result for the run in time. The run may still have started.'",
    );
    expect(prompt).toContain("Do not add --run");
    expect(prompt).toContain("If the reporter answers with outcome not_sent, run the same command once more.");
    expect(prompt).toContain("If it refuses the report or the outcome is unknown, do not try another way");
    expect(prompt).toContain("Do not inspect files, source code");
    expect(prompt).not.toContain("with the workflowRunId");
    expect(prompt).not.toContain("keep the task unresolved");
  });

  it("canonicalizes source URLs before they enter queue metadata or descriptions", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ eventUuid: "evt-query", admissionState: "pending_review", taskUuid: "task-query" }),
    });
    const scoutConfig = readSnowballSeedScoutConfig({ ...buildSnowballSeedScoutTemplateConfig(), platforms: ["facebook"] });
    const result = await enqueueSnowballCalendarSeeds(
      [{
        url: "https://facebook.com/story.php?story_fbid=456&id=123&tk=must-not-queue&utm_source=feed",
        platform: "facebook",
      }],
      scoutConfig,
      {
        REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
        RTX_APP_ID: "signals-app",
        SIGNALS_RTX_WORKSPACE_SLUG: "signals",
      },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result.success).toBe(true);
    const body = JSON.parse(String((fetchImpl.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.data).toMatchObject({
      seedValue: "https://facebook.com/story.php?id=123&story_fbid=456",
    });
    expect(JSON.stringify(body)).not.toContain("must-not-queue");
    expect(JSON.stringify(body)).not.toContain("utm_source");
  });

  it("reports rejected seeds as failures rather than silent skips", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ eventUuid: "evt-1", admissionState: "pending_review" }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: "calendar unavailable" }),
      });

    const scoutConfig = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const result = await enqueueSnowballCalendarSeeds(
      [
        { url: "https://x.com/acme/status/1", platform: "x" },
        { url: "https://x.com/acme/status/2", platform: "x" },
      ],
      scoutConfig,
      {
        REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
        SIGNALS_RTX_WORKSPACE_SLUG: "signals",
      },
      fetchImpl as unknown as typeof fetch,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.queued).toHaveLength(1);
    // A dropped seed is never retried, so it must not be reported as a clean skip.
    expect(result.skipped).toHaveLength(0);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.url).toBe("https://x.com/acme/status/2");
    expect(result.failed[0]?.reason).toContain("calendar unavailable");
  });

  it("records a network error against the seed that triggered it", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));

    const scoutConfig = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const result = await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/1", platform: "x" }],
      scoutConfig,
      {
        REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
        SIGNALS_RTX_WORKSPACE_SLUG: "signals",
      },
      fetchImpl as unknown as typeof fetch,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.queued).toHaveLength(0);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.url).toBe("https://x.com/acme/status/1");
    expect(result.failed[0]?.reason).toContain("ECONNREFUSED");
    expect(result.failed[0]?.reason).toContain("outcome unknown");
  });

  it("keeps the claim for a generic fetch rejection, not just timeouts", async () => {
    const scoutConfig = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const env = {
      REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
      SIGNALS_RTX_WORKSPACE_SLUG: "signals",
    };

    // A connection reset can land after the server committed, so this is just as
    // ambiguous as a timeout even though it is a plain TypeError.
    const reset = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/reset", platform: "x" }],
      scoutConfig,
      env,
      reset as unknown as typeof fetch,
    );

    const retry = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ eventUuid: "evt-dup", admissionState: "pending_review" }),
    });
    const second = await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/reset", platform: "x" }],
      scoutConfig,
      env,
      retry as unknown as typeof fetch,
    );

    expect(retry).not.toHaveBeenCalled();
    expect(second.success).toBe(true);
    if (!second.success) return;
    expect(second.deduped).toEqual(["https://x.com/acme/status/reset"]);
  });

  it("does not re-queue a seed already queued in a previous run", async () => {
    const scoutConfig = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const env = {
      REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
      SIGNALS_RTX_WORKSPACE_SLUG: "signals",
    };
    const okFetch = () =>
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ eventUuid: "evt-1", admissionState: "pending_review" }),
      });

    const first = okFetch();
    await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/99", platform: "x" }],
      scoutConfig,
      env,
      first as unknown as typeof fetch,
    );
    expect(first).toHaveBeenCalledTimes(1);

    // A popular post stays in the feed, so the next heartbeat tick harvests it
    // again. It must not reach the calendar a second time.
    const second = okFetch();
    const result = await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/99", platform: "x" }],
      scoutConfig,
      env,
      second as unknown as typeof fetch,
    );

    expect(second).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.queued).toHaveLength(0);
    expect(result.deduped).toEqual(["https://x.com/acme/status/99"]);
    expect(result.failed).toHaveLength(0);
  });

  it("collapses a url harvested twice within one batch", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ eventUuid: "evt-1", admissionState: "pending_review" }),
    });

    const scoutConfig = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const result = await enqueueSnowballCalendarSeeds(
      [
        { url: "https://x.com/acme/status/7", platform: "x" },
        { url: "https://x.com/acme/status/7", platform: "x" },
      ],
      scoutConfig,
      {
        REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
        SIGNALS_RTX_WORKSPACE_SLUG: "signals",
      },
      fetchImpl as unknown as typeof fetch,
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.queued).toHaveLength(1);
    expect(result.deduped).toHaveLength(1);
  });

  it("does not record a seed the calendar rejected", async () => {
    const scoutConfig = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const env = {
      REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
      SIGNALS_RTX_WORKSPACE_SLUG: "signals",
    };

    const failing = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: "calendar unavailable" }),
    });
    await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/500", platform: "x" }],
      scoutConfig,
      env,
      failing as unknown as typeof fetch,
    );

    // A failed enqueue must stay retryable on the next tick.
    const retry = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ eventUuid: "evt-2", admissionState: "pending_review" }),
    });
    const result = await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/500", platform: "x" }],
      scoutConfig,
      env,
      retry as unknown as typeof fetch,
    );

    expect(retry).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.queued).toHaveLength(1);
  });

  it("keeps the claim when a calendar timeout leaves the outcome unknown", async () => {
    const scoutConfig = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const env = {
      REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
      SIGNALS_RTX_WORKSPACE_SLUG: "signals",
    };

    const timeoutError = Object.assign(new Error("The operation was aborted"), {
      name: "TimeoutError",
    });
    const timingOut = vi.fn().mockRejectedValue(timeoutError);
    const first = await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/timeout", platform: "x" }],
      scoutConfig,
      env,
      timingOut as unknown as typeof fetch,
    );

    expect(first.success).toBe(true);
    if (!first.success) return;
    expect(first.failed).toHaveLength(1);
    expect(first.failed[0]?.reason).toContain("outcome unknown");

    // The calendar may have committed the event, so an immediate retry would
    // risk a duplicate. The claim stays until it expires.
    const retry = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ eventUuid: "evt-dup", admissionState: "pending_review" }),
    });
    const second = await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/timeout", platform: "x" }],
      scoutConfig,
      env,
      retry as unknown as typeof fetch,
    );

    expect(retry).not.toHaveBeenCalled();
    expect(second.success).toBe(true);
    if (!second.success) return;
    expect(second.deduped).toEqual(["https://x.com/acme/status/timeout"]);
  });

  it("releases the claim when the calendar definitively rejects", async () => {
    const scoutConfig = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const env = {
      REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
      SIGNALS_RTX_WORKSPACE_SLUG: "signals",
    };

    // A response means the server decided; nothing was committed, so retry now.
    const rejecting = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: "bad request" }),
    });
    await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/reject", platform: "x" }],
      scoutConfig,
      env,
      rejecting as unknown as typeof fetch,
    );

    const retry = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ eventUuid: "evt-ok", admissionState: "pending_review" }),
    });
    const second = await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/reject", platform: "x" }],
      scoutConfig,
      env,
      retry as unknown as typeof fetch,
    );

    expect(retry).toHaveBeenCalledTimes(1);
    expect(second.success).toBe(true);
    if (!second.success) return;
    expect(second.queued).toHaveLength(1);
  });

  it("posts concurrently but never exceeds the concurrency bound", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const fetchImpl = vi.fn(async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return {
        ok: true,
        json: async () => ({ eventUuid: "evt", admissionState: "pending_review" }),
      };
    });

    const scoutConfig = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const seeds = Array.from({ length: 12 }, (_, index) => ({
      url: `https://x.com/acme/status/${index}`,
      platform: "x",
    }));

    const result = await enqueueSnowballCalendarSeeds(
      seeds,
      scoutConfig,
      {
        REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
        SIGNALS_RTX_WORKSPACE_SLUG: "signals",
      },
      fetchImpl as unknown as typeof fetch,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.queued).toHaveLength(12);
    // More than one at a time, so a slow calendar cannot serialize the batch past
    // the caller's deadline...
    expect(peakInFlight).toBeGreaterThan(1);
    // ...but the burst stays bounded regardless of how many seeds arrive.
    expect(peakInFlight).toBeLessThanOrEqual(4);
  });

  it("still collapses duplicates when they run concurrently", async () => {
    const fetchImpl = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { ok: true, json: async () => ({ eventUuid: "evt", admissionState: "pending_review" }) };
    });

    const scoutConfig = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const seeds = Array.from({ length: 4 }, () => ({
      url: "https://x.com/acme/status/same",
      platform: "x",
    }));

    const result = await enqueueSnowballCalendarSeeds(
      seeds,
      scoutConfig,
      {
        REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
        SIGNALS_RTX_WORKSPACE_SLUG: "signals",
      },
      fetchImpl as unknown as typeof fetch,
    );

    // The claim is synchronous, so overlapping workers cannot both win it.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.queued).toHaveLength(1);
    expect(result.deduped).toHaveLength(3);
  });

  it("does not truncate long facebook pfbid urls in the calendar title", () => {
    const longUrl =
      "https://www.facebook.com/saritasym/posts/pfbid0AVUoH55Pnb4cxmX8Gt5yjEYJmuy8cS3cvm8iWRUyLyyuxg5MzDSt5NwNpLY6xpvrl";
    expect(formatSnowballCalendarTitle(longUrl)).toBe(
      "[Signals] Snowball: facebook.com/saritasym/posts",
    );
  });

  it("spaces queued seeds by salt delay from the previous calendar task", async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0);

    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ eventUuid: "evt", admissionState: "pending_review" }),
    });

    const scoutConfig = readSnowballSeedScoutConfig({
      ...buildSnowballSeedScoutTemplateConfig(),
      saltMinMinutes: 10,
      saltMaxMinutes: 15,
    });

    await enqueueSnowballCalendarSeeds(
      [
        { url: "https://x.com/acme/status/1", platform: "x" },
        { url: "https://x.com/acme/status/2", platform: "x" },
        { url: "https://x.com/acme/status/3", platform: "x" },
      ],
      scoutConfig,
      {
        REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
        SIGNALS_RTX_WORKSPACE_SLUG: "signals",
      },
      fetchImpl as unknown as typeof fetch,
    );

    const starts = fetchImpl.mock.calls
      .map(([, init]) => {
        const body = JSON.parse(String(init?.body));
        return new Date(body.dueAt).getTime();
      })
      .sort((a, b) => a - b);

    const minGapMs = 10 * 60_000;
    expect(starts).toHaveLength(3);
    expect(starts[0]).toBe(now + minGapMs);
    expect(starts[1]).toBe(starts[0] + minGapMs);
    expect(starts[2]).toBe(starts[1] + minGapMs);
  });

  it("keeps the minimum future margin when the previous run's last seed is stale", async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0);

    const scoutConfig = readSnowballSeedScoutConfig({
      ...buildSnowballSeedScoutTemplateConfig(),
      saltMinMinutes: 10,
      saltMaxMinutes: 15,
    });
    const env = {
      REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
      SIGNALS_RTX_WORKSPACE_SLUG: "signals",
    };

    const firstRunFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ eventUuid: "evt-prev", admissionState: "pending_review" }),
    });
    await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/prev", platform: "x" }],
      scoutConfig,
      env,
      firstRunFetch as unknown as typeof fetch,
    );

    const twentyMinutesLater = now + 20 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(twentyMinutesLater);

    const secondRunFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ eventUuid: "evt-next", admissionState: "pending_review" }),
    });
    await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/next", platform: "x" }],
      scoutConfig,
      env,
      secondRunFetch as unknown as typeof fetch,
    );

    const [, init] = secondRunFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init?.body));
    expect(new Date(body.dueAt).getTime()).toBe(twentyMinutesLater + 10 * 60_000);
  });

  it("does not let deduped seeds consume queue delay slots", async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0);

    const scoutConfig = readSnowballSeedScoutConfig({
      ...buildSnowballSeedScoutTemplateConfig(),
      saltMinMinutes: 10,
      saltMaxMinutes: 15,
    });
    const env = {
      REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
      SIGNALS_RTX_WORKSPACE_SLUG: "signals",
    };
    const okFetch = () =>
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ eventUuid: "evt", admissionState: "pending_review" }),
      });

    const existingUrls = Array.from({ length: 7 }, (_, index) => ({
      url: `https://x.com/acme/status/existing-${index}`,
      platform: "x",
    }));

    const firstRun = okFetch();
    await enqueueSnowballCalendarSeeds(existingUrls, scoutConfig, env, firstRun as unknown as typeof fetch);
    expect(firstRun).toHaveBeenCalledTimes(7);

    const eightyMinutesLater = now + 80 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(eightyMinutesLater);

    const secondRun = okFetch();
    await enqueueSnowballCalendarSeeds(
      [...existingUrls, { url: "https://x.com/acme/status/new", platform: "x" }],
      scoutConfig,
      env,
      secondRun as unknown as typeof fetch,
    );

    expect(secondRun).toHaveBeenCalledTimes(1);
    const [, init] = secondRun.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init?.body));
    expect(new Date(body.dueAt).getTime()).toBe(eightyMinutesLater + 10 * 60_000);
  });

  it("reserves distinct schedule slots for overlapping enqueue batches", async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0);

    const scoutConfig = readSnowballSeedScoutConfig({
      ...buildSnowballSeedScoutTemplateConfig(),
      saltMinMinutes: 10,
      saltMaxMinutes: 15,
    });
    const env = {
      REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "test-private-launch-token",
        REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
      SIGNALS_RTX_WORKSPACE_SLUG: "signals",
    };

    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const seedValue = body.data?.seedValue as string;
      if (seedValue === "https://x.com/acme/status/overlap-a") {
        return firstBlocked.then(() => ({
          ok: true,
          json: async () => ({ eventUuid: "evt-a", admissionState: "pending_review" }),
        }));
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ eventUuid: "evt-b", admissionState: "pending_review" }),
      });
    });

    const firstBatch = enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/overlap-a", platform: "x" }],
      scoutConfig,
      env,
      fetchImpl as unknown as typeof fetch,
    );
    const secondBatch = enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/acme/status/overlap-b", platform: "x" }],
      scoutConfig,
      env,
      fetchImpl as unknown as typeof fetch,
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseFirst();
    await Promise.all([firstBatch, secondBatch]);

    const starts = fetchImpl.mock.calls
      .map(([, init]) => {
        const body = JSON.parse(String(init?.body));
        return new Date(body.dueAt).getTime();
      })
      .sort((a, b) => a - b);

    expect(starts).toHaveLength(2);
    expect(starts[0]).toBe(now + 10 * 60_000);
    expect(starts[1]).toBe(starts[0] + 10 * 60_000);
  });
});
