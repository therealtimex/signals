import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ defaultTransport: vi.fn(), deployment: vi.fn(), calendarFetch: vi.fn() }));
vi.mock("@/lib/rtx/cli-provisioning", () => ({
  NETWORK_SNOWBALL_DISPATCH_THREAD_SLUG: "network-snowball",
  resolveSignalsRtxWorkspaceSlug: vi.fn(async () => "signals"),
  resolveNetworkSnowballDispatchThread: vi.fn(async () => "network-snowball"),
}));
vi.mock("@/lib/workflows/snowball-sources/public-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workflows/snowball-sources/public-fetch")>()),
  fetchPublicSnowballSource: mocks.defaultTransport,
}));
vi.mock("@/lib/rtx/deploy-snowball-seed-scout", () => ({ readSnowballSeedScoutDeployment: mocks.deployment }));
vi.mock("@/lib/rtx/calendar-fetch", () => ({ calendarFetch: mocks.calendarFetch }));

import { POST } from "@/app/api/snowball-seed-scout/enqueue/route";
import { db } from "@/lib/db/client";
import { contentItems, snowballCalendarSubmissions, snowballSeedLedger } from "@/lib/db/schema";
import { claimSeed } from "@/lib/db/queries/snowball-seed-ledger";
import { connectCalendarTasks } from "@/lib/rtx/calendar-connection";
import { enqueueSnowballCalendarSeeds, X_POST_READ_BUDGET_MS } from "@/lib/rtx/enqueue-snowball-calendar-seeds";
import {
  createPublicSnowballSourceTransport,
  type PublicSourceTransport,
} from "@/lib/workflows/snowball-sources/public-fetch";
import { buildSnowballSeedScoutTemplateConfig, readSnowballSeedScoutConfig } from "@/lib/workflows/snowball-seed-scout";
import { resetCoreTables } from "@/test/db";
import { emptyXPostTransport, htmlResponse, EMPTY_X_PAGE, readableXPage, readableXPostTransport } from "@/test/x-post-pages";

const env = {
  REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "launch-token-756",
  REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
};
const config = {
  ...readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig()),
  platforms: ["x", "linkedin", "facebook"] as Array<"x" | "linkedin" | "facebook">,
};
const post = (id: number | string) => `https://x.com/acme/status/${id}`;
const LINKEDIN = "https://linkedin.com/posts/acme-756";
const FACEBOOK = "https://facebook.com/acme/posts/756";
const accepts = () => vi.fn(async () =>
  new Response(JSON.stringify({ eventUuid: "evt-756", admissionState: "pending_review" }), { status: 201 }));

async function offer(urls: string[], transport: PublicSourceTransport, fetchImpl = accepts()) {
  const result = await enqueueSnowballCalendarSeeds(urls.map((url) => ({ url })), config, env, fetchImpl as unknown as typeof fetch, transport);
  if (!result.success) throw new Error(result.error);
  return { result, fetchImpl };
}

describe("#756 the Scout offers an X link", () => {
  beforeEach(async () => {
    resetCoreTables();
    vi.stubEnv("REALTIMEX_CALENDAR_SUBMISSION_TOKEN", env.REALTIMEX_CALENDAR_SUBMISSION_TOKEN);
    vi.stubEnv("REALTIMEX_CALENDAR_SUBMISSION_BASE_URL", env.REALTIMEX_CALENDAR_SUBMISSION_BASE_URL);
    mocks.defaultTransport.mockReset().mockImplementation(emptyXPostTransport);
    mocks.calendarFetch.mockReset().mockImplementation(accepts());
    mocks.deployment.mockReset().mockResolvedValue({ success: true, deployment: { ...config, enabled: true } });
    await connectCalendarTasks(env, vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ producerId: "producer-756", installationRef: "installation-756" }))));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("proposes a readable post after one read, and saves nothing from that read", async () => {
    const transport = vi.fn(readableXPostTransport);
    const { result, fetchImpl } = await offer([post(1)], transport);
    expect(result).toMatchObject({ queued: [{ url: post(1) }], skipped: [], skippedReasons: [], failed: [] });
    expect(transport).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(db.select().from(contentItems).all()).toEqual([]);
  });

  it("skips an unreadable post with a reason, before it claims or sends anything", async () => {
    const { result, fetchImpl } = await offer([post(1)], emptyXPostTransport);
    expect(result).toMatchObject({
      queued: [], failed: [], deferred: [], skipped: [post(1)],
      skippedReasons: [{ url: post(1), code: "x_post_unreadable", reason: expect.stringContaining("did not show the text") }],
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(db.select().from(snowballSeedLedger).all()).toEqual([]);
    expect(db.select().from(snowballCalendarSubmissions).all()).toEqual([]);
    // Nothing blocks the link once X shows the post again.
    expect((await offer([post(1)], readableXPostTransport)).result.queued).toHaveLength(1);
  });

  it("names every link of a mixed offer and reads only the X posts, one after the other", async () => {
    const read: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const transport: PublicSourceTransport = async (url) => {
      read.push(url);
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      if (url === post(3)) throw new Error("source_http_404");
      return htmlResponse(url, url === post(2) ? EMPTY_X_PAGE : readableXPage());
    };
    const { result } = await offer([post(1), LINKEDIN, post(2), FACEBOOK, post(3), post(4)], transport);
    expect(result.queued.map(({ url }) => url).sort()).toEqual([post(1), post(4), LINKEDIN, FACEBOOK].sort());
    expect(result.skipped).toEqual([post(2), post(3)]);
    expect(result.skippedReasons.map(({ url }) => url)).toEqual([post(2), post(3)]);
    expect(result.failed).toEqual([]);
    expect(read).toEqual([post(1), post(2), post(3), post(4)]);
    expect(peak).toBe(1);
  });

  it("does not read a link that is already queued, and reads a repeated link once", async () => {
    await offer([post(1)], readableXPostTransport);
    const transport = vi.fn(emptyXPostTransport);
    const { result } = await offer([post(1)], transport);
    expect(result).toMatchObject({ deduped: [post(1)], skipped: [] });
    expect(transport).not.toHaveBeenCalled();

    await offer([post(2), post(2), post(2)], transport);
    expect(transport).toHaveBeenCalledOnce();
  });

  it("does not read a link that another call has claimed, before the offer or while it waits its turn", async () => {
    const claim = (url: string) => claimSeed({ urlHash: createHash("sha256").update(url).digest("hex"), url });
    claim(post(1));
    const read: string[] = [];
    const { result } = await offer([post(1), post(2), post(3)], async (url) => {
      read.push(url);
      claim(post(3));
      return htmlResponse(url, readableXPage());
    });
    expect(read).toEqual([post(2)]);
    expect(result).toMatchObject({ queued: [{ url: post(2) }], deduped: [post(1), post(3)], skipped: [] });
  });

  it("settles an unresolved earlier proposal without reading the post", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const lost = vi.fn(async () => { throw new Error("lost response"); });
    await offer([post(1)], readableXPostTransport, lost as unknown as ReturnType<typeof accepts>);
    const [original] = db.select().from(snowballCalendarSubmissions).all();
    vi.setSystemTime(Date.now() + 21 * 60_000); // past the claim's time limit
    const transport = vi.fn(emptyXPostTransport);
    const { result, fetchImpl } = await offer([post(1)], transport);
    expect(transport).not.toHaveBeenCalled();
    expect(result.queued).toMatchObject([{ submissionRequestKey: original.requestKey }]);
    expect(fetchImpl).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body: original.intentJson }));
  });

  it("does not read a link that would not be proposed anyway", async () => {
    const transport = vi.fn(emptyXPostTransport);
    const result = await enqueueSnowballCalendarSeeds(
      [{ url: post(1), platform: "x" }], { ...config, platforms: ["linkedin"] }, env, accepts() as unknown as typeof fetch, transport);
    expect(result).toMatchObject({ failed: [{ url: post(1) }], skipped: [] });
    expect(transport).not.toHaveBeenCalled();
  });

  it("stops at the read limit when X hangs, and leaves the unread links for the next run", async () => {
    vi.useFakeTimers();
    // The real reader with a connection that never answers.
    const requestPinned = vi.fn(() => new Promise<never>(() => undefined));
    const hanging = createPublicSnowballSourceTransport({ requestPinned });
    const started = Date.now();
    let finishedAt = 0;
    const pending = offer([post(1), post(2), post(3), post(4), post(5), LINKEDIN], hanging).then(({ result }) => {
      finishedAt = Date.now();
      return result;
    });
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await pending;
    expect(finishedAt - started).toBeLessThanOrEqual(X_POST_READ_BUDGET_MS);
    expect(requestPinned).toHaveBeenCalledTimes(2);
    expect(result.skipped).toEqual([post(1)]);
    expect(result.deferred.sort()).toEqual([post(2), post(3), post(4), post(5)]);
    expect(result.queued.map(({ url }) => url)).toEqual([LINKEDIN]);
  });

  const callRoute = (urls: string[]) => POST(new NextRequest("http://127.0.0.1:3010/api/snowball-seed-scout/enqueue", {
    method: "POST", body: JSON.stringify({ urls, platform: "x", producerRunId: "run-756" }),
  }));

  it("answers 200 when every link was skipped, and names each with its reason", async () => {
    const response = await callRoute([post(1), post(2)]);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ queued: 0, failed: 0, skipped: 2, skippedUrls: [post(1), post(2)] });
    expect(body.skippedReasons).toHaveLength(2);
    expect(body).not.toHaveProperty("error");
    expect(mocks.calendarFetch).not.toHaveBeenCalled();
  });

  it("still answers 502 when a readable link fails at the Calendar", async () => {
    mocks.defaultTransport.mockImplementation(readableXPostTransport);
    mocks.calendarFetch.mockImplementation(async () => new Response(JSON.stringify({ error: "calendar unavailable" }), { status: 500 }));
    expect((await callRoute([post(1)])).status).toBe(502);
  });
});
