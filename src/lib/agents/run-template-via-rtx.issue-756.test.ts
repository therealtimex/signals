import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prepareTarget: vi.fn(),
  releaseTarget: vi.fn(),
  prepareSource: vi.fn(),
  defaultTransport: vi.fn(),
}));
vi.mock("@/lib/workflows/network-snowball-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workflows/network-snowball-target")>()),
  prepareNetworkSnowballTarget: mocks.prepareTarget,
  releaseNetworkSnowballTargetForRun: mocks.releaseTarget,
}));
vi.mock("@/lib/workflows/snowball-sources/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workflows/snowball-sources/service")>();
  mocks.prepareSource.mockImplementation(actual.prepareNetworkSnowballSource);
  return { ...actual, prepareNetworkSnowballSource: mocks.prepareSource };
});
// Only the Calendar dispatch uses the default reader; it must not reach X either.
vi.mock("@/lib/workflows/snowball-sources/public-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workflows/snowball-sources/public-fetch")>()),
  fetchPublicSnowballSource: mocks.defaultTransport,
  assertPublicSnowballSourceDestination: async () => undefined,
}));

import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { db } from "@/lib/db/client";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun, listWorkflowSteps } from "@/lib/db/queries/workflows";
import { contentItems } from "@/lib/db/schema";
import { dispatchSnowballCalendarTask } from "@/lib/rtx/snowball-calendar-dispatch";
import {
  buildNetworkSnowballTemplateConfig,
  NETWORK_SNOWBALL_TEMPLATE_NAME,
} from "@/lib/workflows/network-snowball";
import type { PublicSourceTransport } from "@/lib/workflows/snowball-sources/public-fetch";
import { resetCoreTables } from "@/test/db";
import { emptyXPostTransport, htmlResponse, readableXPostTransport } from "@/test/x-post-pages";
import { redirectTransport } from "@/test/x-post-redirect";

const X_POST = "https://x.com/acme/status/756";
const failingTransport: PublicSourceTransport = async () => { throw new Error("source_http_404"); };
const plainPageTransport: PublicSourceTransport = async (url) =>
  htmlResponse(url, "<html><head><title>Acme</title></head><body><p>We build rockets.</p></body></html>");

describe("#756 a Network Snowball run from an X post that can't be read", () => {
  let storageDir = "";
  let events: string[] = [];

  beforeEach(() => {
    resetCoreTables();
    storageDir = mkdtempSync(join(tmpdir(), "signals-issue-756-"));
    events = [];
    mocks.prepareTarget.mockReset().mockImplementation(async () => {
      events.push("lease");
      return {
        ok: true,
        target: {
          targetId: "target-756", platform: "linkedin", source: "session", sessionName: "signals-publish",
          startUrl: "https://www.linkedin.com/in/owner", expectedHandle: "/in/owner", verifiedHandle: "/in/owner",
          leaseId: "lease-756", leaseExpiresAt: 1_900_000_000, preparedAt: 1_800_000_000,
        },
      };
    });
    mocks.releaseTarget.mockReset().mockReturnValue({ leaseId: "lease-756", released: true, alreadyGone: false });
    mocks.defaultTransport.mockReset().mockImplementation(emptyXPostTransport);
  });
  afterEach(() => rmSync(storageDir, { recursive: true, force: true }));

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.endsWith("/api/health")) return json({ app: "signals", status: "ok" });
    if (url.includes("/cli/get-workspace/")) return json({ workspace: { slug: "signals" } });
    if (url.includes("/cli/create-thread/")) return json({ thread: { slug: "network-snowball" } });
    if (url.includes("/cli/send-message/")) {
      events.push("agent");
      return json({ success: true, terminalDispatchAccepted: true, descriptor: { id: "runtime-756" } });
    }
    if (url.endsWith("/open-launcher")) return json({ success: true });
    return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
  }) as typeof fetch;
  const env = () => ({
    ...process.env, RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: storageDir,
  });
  const snowballTemplate = (seedValue: string) => createTemplate({
    name: NETWORK_SNOWBALL_TEMPLATE_NAME, templateType: "prospecting", status: "active", isSystem: 1,
    config: JSON.stringify({ ...buildNetworkSnowballTemplateConfig(), seedType: "source_url", seedValue }),
  });
  const launch = (seedValue: string, transport: PublicSourceTransport) => runTemplateViaRtx(
    { templateId: snowballTemplate(seedValue).id, signalsBaseUrl: "http://127.0.0.1:3099" },
    env(), fetchImpl,
    async (url, limits) => { events.push("read"); return transport(url, limits); },
    async () => undefined,
  );

  function expectEndedWithoutAgent(
    result: Awaited<ReturnType<typeof launch>>, reason: string, sentence: string, sourceUrl = X_POST,
  ) {
    expect(events).not.toContain("agent");
    expect(result).toMatchObject({
      success: false, errorCode: "x_post_unreadable", httpStatus: 409,
      error: expect.stringContaining(sentence), details: { reason, sourceUrl },
    });
    const run = getWorkflowRun(result.workflowRunId!);
    expect(run).toMatchObject({ status: "failed", errorItems: 1, completedAt: expect.any(Number) });
    expect(JSON.parse(run!.errors!)).toEqual([expect.stringContaining("No agent was started.")]);
    expect(JSON.parse(run!.result!)).toMatchObject({ errorCode: "x_post_unreadable", blocked: reason });
    expect(listWorkflowSteps(run!.id)).toEqual([
      expect.objectContaining({ tool: "snowball_source_ingest", stepType: "error", status: "failed" }),
    ]);
    // The signed-in browser was never prepared, so there is no lease to give back.
    expect(mocks.prepareTarget).not.toHaveBeenCalled();
    expect(mocks.releaseTarget).not.toHaveBeenCalled();
    expect(run!.config).not.toContain("lease");
  }

  it("ends when X sends a page without the post", async () => {
    expectEndedWithoutAgent(await launch(X_POST, emptyXPostTransport), "no_text", "did not show the text");
  });

  it("ends when the read fails", async () => {
    expectEndedWithoutAgent(await launch(X_POST, failingTransport), "read_failed", "could not read this X post");
  });

  it("ends when a short link leads to an X post that can't be read", async () => {
    const shortUrl = "https://short.example/756";
    expectEndedWithoutAgent(
      await launch(shortUrl, redirectTransport(X_POST, 404)), "read_failed", "could not read this X post", shortUrl,
    );
  });

  it("starts the agent and names the reason in the step when the source is a sign-in page (#921)", async () => {
    const seedUrl = "https://www.linkedin.com/company/example";
    const result = await launch(seedUrl, redirectTransport("https://www.linkedin.com/login", 200, "<title>Sign in</title>"));

    expect(result).toMatchObject({ success: true });
    expect(events).toContain("agent");
    const run = getWorkflowRun(result.workflowRunId!)!;
    expect(JSON.parse(run.result!)).toMatchObject({ partial: true });
    expect(listWorkflowSteps(run.id).find(({ tool }) => tool === "snowball_source_ingest")).toMatchObject({
      status: "failed", url: "https://linkedin.com/company/example", error: expect.stringContaining("led to a sign-in page"),
    });
    expect(db.select().from(contentItems).all()).toEqual([]);
  });

  it("still starts the agent when a short link fails on another site", async () => {
    expect(await launch("https://short.example/756", redirectTransport("https://acme.example/news", 404)))
      .toMatchObject({ success: true });
    expect(events).toContain("agent");
  });

  it("ends when preparing the source throws", async () => {
    mocks.prepareSource.mockRejectedValueOnce(new Error("database is locked"));
    expectEndedWithoutAgent(await launch(X_POST, readableXPostTransport), "read_failed", "could not read this X post");
  });

  it("reads a readable post before it prepares the browser, then starts the agent", async () => {
    expect(await launch(X_POST, readableXPostTransport)).toMatchObject({ success: true });
    expect(events).toEqual(["read", "lease", "agent"]);
  });

  it.each([
    ["LinkedIn", "https://www.linkedin.com/posts/acme_launch-activity-756"],
    ["Facebook", "https://www.facebook.com/acme/posts/756"],
    ["an ordinary site", "https://acme.example/news"],
    ["an X profile", "https://x.com/acme"],
  ])("still starts the agent for %s when the page has no description or can't be read", async (_name, seed) => {
    expect(await launch(seed, plainPageTransport)).toMatchObject({ success: true });
    expect(await launch(seed, failingTransport)).toMatchObject({ success: true });
    mocks.prepareSource.mockRejectedValueOnce(new Error("database is locked"));
    expect(await launch(seed, plainPageTransport)).toMatchObject({ success: true });
    expect(events.filter((event) => event === "agent")).toHaveLength(3);
    expect(mocks.prepareTarget).toHaveBeenCalledTimes(3);
  });

  it("ends a queued X proposal at once and tells the dispatcher why", async () => {
    snowballTemplate("");
    const result = await dispatchSnowballCalendarTask({
      calendarEventUuid: "event-756", taskUuid: "70e9bcc5-348f-49ff-a12a-4d99d8bc7756", dispatchKind: "workflow.run",
      workflowTemplate: NETWORK_SNOWBALL_TEMPLATE_NAME, workflowRunConfig: { seedType: "source_url" },
      queueMeta: { seedValue: X_POST },
    }, "http://127.0.0.1:3099", env(), fetchImpl);
    expect(result).toMatchObject({
      success: false, dispatchState: "failed", workflowStatus: "failed",
      error: expect.stringContaining("did not show the text"),
    });
    expect(events).toEqual([]);
  });
});
