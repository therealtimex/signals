import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { createContentItem, getContentItem, updateContentItem } from "@/lib/db/queries/content";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import {
  createPublishJob,
  getPublishJobById,
  listPublishJobsForContentItem,
  markPublishJobLaunchFailed,
} from "@/lib/db/queries/publish-jobs";
import { platformTargets, publishJobs } from "@/lib/db/schema";
import { ExternalEffectDeniedError } from "@/lib/instance/guard";
import { retryErrorMessage } from "@/lib/publish/client-errors";
import { retryPublishJob } from "@/lib/publish/retry-publish-job";
import type { PublishJobPayload, PublishJobTarget } from "@/lib/publish/types";
import { buildWritingUnits, mergeContentWriting } from "@/lib/writing/content-writing";
import { resetCoreTables } from "@/test/db";

const env: NodeJS.ProcessEnv = {
  ...process.env,
  RTX_APP_ID: "app-test",
  RTX_API_BASE_URL: "http://127.0.0.1:3001",
  SIGNALS_RTX_WORKSPACE_SLUG: "signals",
};

const rtx = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.endsWith("/cli/get-workspace/signals")) return Response.json({ workspace: { slug: "signals", id: "ws" } });
  if (url.endsWith("/cli/create-thread/signals")) return Response.json({ thread: { slug: "publish-thread" } });
  return Response.json({
    success: true, terminalDispatchAccepted: true, descriptor: { id: "runtime-1" },
    workspaceSlug: "signals", threadSlug: "publish-thread",
  });
});

function profile(platform: "x" | "linkedin", handle: string) {
  const connection = ensureBrowserConnection({ sessionName: `retry-${platform}-${handle}` });
  return registerPlatformTarget({
    connectionId: connection.id, platform, kind: "account", name: handle, handle,
    capabilities: ["publish"], source: "test",
  });
}

function failedJob(input: { payload?: Partial<PublishJobPayload>; targets?: PublishJobTarget[]; platformData?: string } = {}) {
  const item = createContentItem({
    body: "Hello", contentType: "post", platformTarget: "x", origin: "authored",
    status: "failed", platformData: input.platformData,
  });
  const payload: PublishJobPayload = {
    kind: "original", text: "Hello", mediaAssetIds: [], platforms: ["x"], composedAt: 10, ...input.payload,
  };
  const job = createPublishJob({ contentItemId: item.id, payload, platforms: payload.platforms, targets: input.targets });
  markPublishJobLaunchFailed(job.id, "The page didn't load", "timeout");
  return { itemId: item.id, jobId: job.id };
}

const retry = (jobId: string) => retryPublishJob({ jobId }, env, rtx as unknown as typeof fetch);

describe("retryPublishJob (#823)", () => {
  beforeEach(() => {
    resetCoreTables();
    rtx.mockClear();
  });

  it("sends to the profiles of the failed job, and to no other", async () => {
    const [first, second, linkedin] = [profile("x", "@one"), profile("x", "@two"), profile("linkedin", "in/three")];
    const { itemId, jobId } = failedJob({
      payload: { platforms: ["x", "linkedin"] },
      targets: [
        { platform: "x", targetId: second.id, status: "failed" },
        { platform: "linkedin", targetId: linkedin.id, status: "failed" },
      ],
    });
    const result = await retry(jobId);
    expect(result).toMatchObject({ success: true });
    const job = listPublishJobsForContentItem(itemId).find(({ id }) => id !== jobId)!;
    expect(job.targetsParsed.map(({ targetId }) => targetId)).toEqual([second.id, linkedin.id]);
    expect(job.targetsParsed.map(({ targetId }) => targetId)).not.toContain(first.id);
  });

  it("refuses when the job's profile is gone, instead of taking another one", async () => {
    profile("x", "@one");
    const second = profile("x", "@two");
    const { itemId, jobId } = failedJob({ targets: [{ platform: "x", targetId: second.id, status: "failed" }] });
    db.update(platformTargets).set({ status: "forgotten" }).where(eq(platformTargets.id, second.id)).run();
    expect(await retry(jobId)).toMatchObject({ success: false, errorCode: "invalid_target" });
    expect(listPublishJobsForContentItem(itemId)).toHaveLength(1);
    expect(getContentItem(itemId)?.status).toBe("failed");
  });

  it("sends a job of an old version, which has no kind and no media", async () => {
    const { itemId, jobId } = failedJob();
    const old = JSON.stringify({ text: "Hello", platforms: ["x"], composedAt: 10 });
    db.update(publishJobs).set({ payload: old }).where(eq(publishJobs.id, jobId)).run();
    expect(await retry(jobId)).toMatchObject({ success: true });
    expect(listPublishJobsForContentItem(itemId).find(({ id }) => id !== jobId)?.payloadParsed)
      .toMatchObject({ kind: "original", text: "Hello", mediaAssetIds: [] });
  });

  it("sends one job for two clicks", async () => {
    const { itemId, jobId } = failedJob();
    const answers = await Promise.all([retry(jobId), retry(jobId)]);
    expect(answers.filter(({ success }) => success)).toHaveLength(1);
    expect(answers).toContainEqual(expect.objectContaining({ success: false, errorCode: "retry_in_progress", httpStatus: 409 }));
    expect(listPublishJobsForContentItem(itemId)).toHaveLength(2);
  });

  it("refuses a job that is not there, didn't fail, or isn't the last one", async () => {
    expect(await retry("pj_missing")).toMatchObject({ errorCode: "not_found", httpStatus: 404 });

    const done = failedJob();
    db.update(publishJobs).set({ status: "partial" }).where(eq(publishJobs.id, done.jobId)).run();
    expect(await retry(done.jobId)).toMatchObject({ errorCode: "retry_not_failed" });

    const { itemId, jobId } = failedJob();
    db.update(publishJobs).set({ createdAt: 100 }).where(eq(publishJobs.id, jobId)).run();
    const later = createPublishJob({
      contentItemId: itemId,
      payload: { kind: "original", text: "Newer", mediaAssetIds: [], platforms: ["x"], composedAt: 20 },
      platforms: ["x"],
    });
    markPublishJobLaunchFailed(later.id, "No", "launch_failed");
    expect(await retry(jobId)).toMatchObject({ errorCode: "retry_outdated" });
    expect(listPublishJobsForContentItem(itemId)).toHaveLength(2);
    expect(rtx).not.toHaveBeenCalled();
  });

  it("doesn't get around the approval of a writing draft", async () => {
    const target = profile("x", "@one");
    const writing = (text: string, assetIds: string[] = []) => mergeContentWriting({}, {
      schemaVersion: 1, surface: "x/post", capability: { publish: "direct" },
      units: buildWritingUnits([text]), targetId: target.id, variantId: "variant-1", media: { assetIds },
    });
    const { itemId, jobId } = failedJob({
      platformData: writing("Hello"), targets: [{ platform: "x", targetId: target.id, status: "failed" }],
    });
    expect(await retry(jobId)).toMatchObject({ success: false, errorCode: "writing_approval_required" });

    updateContentItem(itemId, { status: "approved", body: "Rewritten", platformData: writing("Rewritten") });
    expect(await retry(jobId)).toMatchObject({ success: false, errorCode: "retry_text_changed" });
    updateContentItem(itemId, { body: "Hello", platformData: writing("Hello", ["asset-2"]) });
    expect(await retry(jobId)).toMatchObject({ success: false, errorCode: "retry_text_changed" });
    // The same text and media get as far as the approval, which this draft doesn't have.
    updateContentItem(itemId, { platformData: writing("Hello") });
    expect(await retry(jobId)).toMatchObject({ success: false, errorCode: "writing_approval_required" });
    expect(listPublishJobsForContentItem(itemId)).toHaveLength(1);
  });

  describe("on a draft that no agent took", () => {
    const quote = { kind: "quote", sourcePostUrl: "https://x.com/example/status/1" } as const;

    function draft(payload: Partial<PublishJobPayload>, item: { body?: string; contentType?: "post" | "thread"; platformData?: string } = {}) {
      const { itemId, jobId } = failedJob({ payload });
      updateContentItem(itemId, { status: "draft", ...item });
      return { itemId, jobId };
    }

    it("sends the whole job while the draft says the same", async () => {
      const { itemId, jobId } = draft(quote, { body: " Hello\n" });
      expect(await retry(jobId)).toMatchObject({ success: true, payload: { ...quote, text: "Hello" } });
      expect(getContentItem(itemId)?.status).toBe("queued");
    });

    it.each([
      ["its text was changed", quote, { body: "Changed" }],
      ["its further posts were changed", { threadTexts: ["Two"] }, { contentType: "thread" as const, platformData: JSON.stringify({ threadTexts: ["Other"] }) }],
      ["a further post was taken off", { threadTexts: ["Two", "Three"] }, { contentType: "thread" as const, platformData: JSON.stringify({ threadTexts: ["Two"] }) }],
    ])("sends nothing when %s", async (_name, payload, item) => {
      const { itemId, jobId } = draft(payload, item);
      expect(await retry(jobId)).toMatchObject({ success: false, errorCode: "retry_text_changed", httpStatus: 409 });
      expect(listPublishJobsForContentItem(itemId)).toHaveLength(1);
      expect(getContentItem(itemId)?.status).toBe("draft");
      expect(rtx).not.toHaveBeenCalled();
    });

    it.each([
      ["with the same further posts", JSON.stringify({ threadTexts: ["Two"] })],
      ["that never stored them", null],
    ])("sends a thread %s", async (_name, platformData) => {
      const { jobId } = draft({ threadTexts: ["Two"] }, { contentType: "thread", ...(platformData ? { platformData } : {}) });
      expect(await retry(jobId)).toMatchObject({ success: true, payload: { text: "Hello", threadTexts: ["Two"] } });
    });
  });

  it("is refused on a Dev instance before anything else", async () => {
    const { jobId } = failedJob();
    await expect(retryPublishJob({ jobId }, { ...env, SIGNALS_INSTANCE: "dev" }, rtx as unknown as typeof fetch))
      .rejects.toBeInstanceOf(ExternalEffectDeniedError);
    await expect(retryPublishJob({ jobId: "pj_missing" }, { ...env, SIGNALS_INSTANCE: "dev" }))
      .rejects.toBeInstanceOf(ExternalEffectDeniedError);
    expect(getPublishJobById(jobId)?.status).toBe("failed");
    expect(rtx).not.toHaveBeenCalled();
  });
});

describe("retryErrorMessage", () => {
  it.each([
    "standalone", "permission_required", "rtx_unavailable", "launch_failed", "invalid_target", "connection_unavailable",
    "writing_approval_required", "writing_artifact_stale", "retry_text_changed", "retry_in_progress", "retry_not_failed",
    "retry_outdated", "invalid_status", "not_found", "capability_unsupported", "invalid_request", undefined,
  ])("tells the person what to do for %s", (errorCode) => {
    const message = retryErrorMessage({ errorCode, error: "The reason." });
    expect(message).toMatch(/press Retry again|Reload the page|Ask your agent/);
    expect(message).not.toMatch(/\.\.|undefined/);
  });

  it("names the step before the next try", () => {
    expect(retryErrorMessage({ errorCode: "standalone", error: "Publishing requires the RealTimeX Local App" }))
      .toBe("Publishing works only when Signals runs inside RealTimeX. Open Signals there, then press Retry again.");
    expect(retryErrorMessage({ errorCode: "permission_required" }))
      .toBe("Grant 'Desktop Runtime Sessions' to Signals in RealTimeX → Local Apps. Then press Retry again.");
  });

  it("keeps a text that already says what to do", () => {
    const error = "Look at the profile first.";
    expect(retryErrorMessage({ errorCode: "another_code", error })).toBe(error);
    expect(retryErrorMessage({ code: "DEV_INSTANCE_GUARD", error })).toBe(error);
  });
});
