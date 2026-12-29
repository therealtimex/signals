import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { POST as retryRoute } from "@/app/api/content/publish-jobs/[id]/retry/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContentItem, getContentItem, updateContentItem } from "@/lib/db/queries/content";
import { createMediaAsset, linkMediaToContent } from "@/lib/db/queries/media";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import {
  createPublishJob,
  getPublishJobById,
  listPublishJobsForContentItem,
  markPublishJobLaunchFailed,
  markStalePublishJobFailed,
} from "@/lib/db/queries/publish-jobs";
import { contentItems, platformTargets, publishJobs } from "@/lib/db/schema";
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

/** Stands for the folder where RealTimeX keeps its workspaces: the agent's brief is written there. */
let storageDir = "";
const briefOf = (jobId: string) =>
  readFileSync(join(storageDir, "working-data", "signals", "publish-jobs", jobId, "brief.md"), "utf8");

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

/** Asks the route, with the settings of the process. */
function pressRoute(jobId: string): Promise<Response> {
  for (const key of ["RTX_APP_ID", "RTX_API_BASE_URL", "SIGNALS_RTX_WORKSPACE_SLUG", "STORAGE_DIR"]) vi.stubEnv(key, env[key]);
  vi.stubGlobal("fetch", rtx);
  return retryRoute(
    new Request(`http://127.0.0.1:4555/api/content/publish-jobs/${jobId}/retry`, { method: "POST" }),
    { params: Promise.resolve({ id: jobId }) },
  );
}

describe("retryPublishJob (#823)", () => {
  beforeEach(() => {
    resetCoreTables();
    rtx.mockClear();
    storageDir = mkdtempSync(join(tmpdir(), "signals-retry-tests-"));
    env.STORAGE_DIR = storageDir;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("sends the images of the failed job, in their order", async () => {
    const { jobId } = failedJob({ payload: { mediaAssetIds: ["asset-2", "asset-1"] } });
    const result = await retry(jobId);
    expect(result.success && result.payload.mediaAssetIds).toEqual(["asset-2", "asset-1"]);
  });

  it("gives the agent the address of the Signals that was asked", async () => {
    const first = await retryPublishJob(
      { jobId: failedJob().jobId, signalsBaseUrl: "http://127.0.0.1:4321" }, env, rtx as unknown as typeof fetch,
    );
    expect(first.success && briefOf(first.jobId)).toContain("http://127.0.0.1:4321/api/agent-tools/invoke");

    const { jobId } = failedJob();
    const answer = await pressRoute(jobId);
    expect(answer.status).toBe(202);
    expect(briefOf((await answer.json()).jobId)).toContain("http://127.0.0.1:4555/api/agent-tools/invoke");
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

  it("refuses a job whose target an agent reported as published, and leaves the post alone", async () => {
    for (const status of ["failed", "draft"] as const) {
      const { itemId, jobId } = failedJob({
        payload: { platforms: ["linkedin", "x"] },
        targets: [{ platform: "linkedin", status: "published" }, { platform: "x", status: "published" }],
      });
      updateContentItem(itemId, { status });
      expect(await retry(jobId)).toMatchObject({ success: false, errorCode: "retry_published", httpStatus: 409 });
      expect(listPublishJobsForContentItem(itemId)).toHaveLength(1);
      expect(getContentItem(itemId)?.status).toBe(status);
    }
    expect(rtx).not.toHaveBeenCalled();
  });

  describe("when an agent has reported the post as published on an earlier attempt", () => {
    type Named = [platform: "x" | "linkedin", targetId?: string];
    const newest = (itemId: string) => listPublishJobsForContentItem(itemId)[0];

    /** An attempt with these published targets, and a later one that failed for the others. */
    function twoAttempts(published: Named[], failed: Named[], firstStatus: "completed" | "superseded" = "completed") {
      const targets = (named: Named[], status: PublishJobTarget["status"]) =>
        named.map(([platform, targetId]): PublishJobTarget => ({ platform, ...(targetId ? { targetId } : {}), status }));
      const first = failedJob({ targets: targets(published, "published") });
      db.update(publishJobs).set({ status: firstStatus }).where(eq(publishJobs.id, first.jobId)).run();
      const platforms = [...new Set(failed.map(([platform]) => platform))];
      const last = createPublishJob({
        contentItemId: first.itemId, platforms, targets: targets(failed, "failed"),
        payload: { kind: "original", text: "Hello", mediaAssetIds: [], platforms, composedAt: 20 },
      });
      markPublishJobLaunchFailed(last.id, "No", "launch_failed");
      return { itemId: first.itemId, jobId: last.id };
    }

    it("sends nothing after a report that came while the next attempt was running", async () => {
      const target = profile("x", "@one");
      const { itemId, jobId } = failedJob({ targets: [{ platform: "x", targetId: target.id, status: "pending" }] });
      const second = await retry(jobId);
      if (!second.success) throw new Error(second.error);
      await invokeAgentTool("complete_publish", {
        jobId, platform: "x", success: true, handle: "@one", platformPostId: "1234567890",
      });
      expect(getContentItem(itemId)?.status).toBe("published");
      await invokeAgentTool("complete_publish", {
        jobId: second.jobId, platform: "x", success: false, error: "The page didn't load", errorCode: "timeout",
      });
      expect(getContentItem(itemId)?.status).toBe("published");
      rtx.mockClear();
      expect(await retry(second.jobId)).toMatchObject({ success: false, errorCode: "retry_published", httpStatus: 409 });
      expect(listPublishJobsForContentItem(itemId)).toHaveLength(2);
      expect(getContentItem(itemId)?.status).toBe("published");
      expect(rtx).not.toHaveBeenCalled();
    });

    it("sends nothing when the failed profile was merged into the published one", async () => {
      const [one, two] = [profile("x", "@one"), profile("x", "@two")];
      const { jobId } = twoAttempts([["x", one.id]], [["x", two.id]]);
      db.update(platformTargets).set({ status: "merged", mergedIntoTargetId: one.id }).where(eq(platformTargets.id, two.id)).run();
      expect(await retry(jobId)).toMatchObject({ errorCode: "retry_published" });
      expect(rtx).not.toHaveBeenCalled();
    });

    it("knows the report of any attempt, not only of the one before", async () => {
      const [one, linkedin] = [profile("x", "@one"), profile("linkedin", "in/one")];
      const { itemId } = twoAttempts([["x", one.id]], [["x", one.id]]);
      const later = (targets: PublishJobTarget[]) => {
        const platforms = [...new Set(targets.map(({ platform }) => platform))];
        const { id } = createPublishJob({
          contentItemId: itemId, platforms, targets, payload: { kind: "original", text: "Hello", mediaAssetIds: [], platforms, composedAt: 30 },
        });
        markPublishJobLaunchFailed(id, "No", "launch_failed");
        return id;
      };
      const x: PublishJobTarget = { platform: "x", targetId: one.id, status: "failed" };
      expect(await retry(later([x]))).toMatchObject({ errorCode: "retry_published" });
      expect(rtx).not.toHaveBeenCalled();
      const both = later([x, { platform: "linkedin", targetId: linkedin.id, status: "failed" }]);
      expect(await retry(both)).toMatchObject({ success: true, payload: { platforms: ["linkedin"] } });
      expect(newest(itemId).targetsParsed.map(({ targetId }) => targetId)).toEqual([linkedin.id]);
    });

    it.each(["pending", "publishing"] as const)("sends to another profile that the failed job shows as %s", async (status) => {
      const [x, linkedin] = [profile("x", "@one"), profile("linkedin", "in/one")];
      const { itemId, jobId } = twoAttempts([["x", x.id]], [["x", x.id], ["linkedin", linkedin.id]]);
      const targets: PublishJobTarget[] = [{ platform: "x", targetId: x.id, status }, { platform: "linkedin", targetId: linkedin.id, status }];
      db.update(publishJobs).set({ targets: JSON.stringify(targets) }).where(eq(publishJobs.id, jobId)).run();
      expect(await retry(jobId)).toMatchObject({ success: true, payload: { platforms: ["linkedin"] } });
      expect(newest(itemId).targetsParsed.map(({ targetId }) => targetId)).toEqual([linkedin.id]);
    });

    it("sends nothing to the same profile, also when that attempt was replaced or the profile was merged since", async () => {
      const [one, two] = [profile("x", "@one"), profile("x", "@two")];
      for (const status of ["completed", "superseded"] as const) {
        expect(await retry(twoAttempts([["x", one.id]], [["x", one.id]], status).jobId)).toMatchObject({ errorCode: "retry_published" });
      }
      const { jobId } = twoAttempts([["x", one.id]], [["x", two.id]]);
      db.update(platformTargets).set({ status: "merged", mergedIntoTargetId: two.id }).where(eq(platformTargets.id, one.id)).run();
      expect(await retry(jobId)).toMatchObject({ errorCode: "retry_published" });
      expect(rtx).not.toHaveBeenCalled();
    });

    it.each([
      ["neither attempt names", false, false], ["only the failed one names", false, true], ["only the published one names", true, false],
    ])("goes by the platform when %s a profile", async (_name, publishedNames, failedNames) => {
      const x = profile("x", "@one").id;
      profile("linkedin", "in/one");
      const failed: Named = failedNames ? ["x", x] : ["x"];
      expect(await retry(twoAttempts([publishedNames ? ["x", x] : ["x"]], [failed]).jobId)).toMatchObject({ errorCode: "retry_published" });
      expect(await retry(twoAttempts([["linkedin"]], [failed]).jobId)).toMatchObject({ success: true, payload: { platforms: ["x"] } });
    });

    it("sends to another profile of the same platform, and to another platform", async () => {
      const [one, two, linkedin] = [profile("x", "@one"), profile("x", "@two"), profile("linkedin", "in/one")];
      for (const other of [["x", two.id], ["linkedin", linkedin.id]] satisfies Named[]) {
        const { itemId, jobId } = twoAttempts([["x", one.id]], [other]);
        expect(await retry(jobId)).toMatchObject({ success: true, payload: { platforms: [other[0]] } });
        expect(newest(itemId).targetsParsed.map(({ targetId }) => targetId)).toEqual([other[1]]);
      }
    });

    it("sends a job with several targets only to those that nobody reported as published", async () => {
      const [one, two, linkedin] = [profile("x", "@one"), profile("x", "@two"), profile("linkedin", "in/one")];
      const all: Named[] = [["x", one.id], ["x", two.id], ["linkedin", linkedin.id]];
      for (const [published, rest, platforms] of [
        [[all[0]], [two.id, linkedin.id], ["x", "linkedin"]],
        [[all[0], all[1]], [linkedin.id], ["linkedin"]],
        [[all[2]], [one.id, two.id], ["x"]],
      ] satisfies [Named[], string[], string[]][]) {
        const { itemId, jobId } = twoAttempts(published, all);
        expect(await retry(jobId)).toMatchObject({ success: true, payload: { platforms } });
        expect(newest(itemId).targetsParsed.map(({ targetId }) => targetId)).toEqual(rest);
        // The next one goes to the same profiles.
        markPublishJobLaunchFailed(newest(itemId).id, "No", "launch_failed");
        updateContentItem(itemId, { status: "failed" });
        expect(await retry(newest(itemId).id)).toMatchObject({ success: true, payload: { platforms } });
        expect(newest(itemId).targetsParsed.map(({ targetId }) => targetId)).toEqual(rest);
      }
      expect(await retry(twoAttempts(all, all).jobId)).toMatchObject({ errorCode: "retry_published" });
    });

    it("leaves out a published target of the failed attempt itself", async () => {
      const [x, linkedin] = [profile("x", "@one"), profile("linkedin", "in/one")];
      const { itemId, jobId } = failedJob({
        payload: { platforms: ["x", "linkedin"] },
        targets: [{ platform: "x", targetId: x.id, status: "published" }, { platform: "linkedin", targetId: linkedin.id, status: "failed" }],
      });
      expect(await retry(jobId)).toMatchObject({ success: true, payload: { platforms: ["linkedin"] } });
      expect(newest(itemId).targetsParsed.map(({ targetId }) => targetId)).toEqual([linkedin.id]);
    });
  });

  it("names a job that hangs, and sends it again once it is marked failed", async () => {
    const { jobId } = failedJob();
    db.update(publishJobs).set({ status: "publishing", updatedAt: 100 }).where(eq(publishJobs.id, jobId)).run();
    expect(await retry(jobId)).toMatchObject({ errorCode: "retry_stalled", httpStatus: 409 });
    markStalePublishJobFailed(jobId);
    expect(await retry(jobId)).toMatchObject({ success: true });
  });

  it.each(["failed", "superseded"] as const)("knows the last of two jobs of the same second when the first is %s", async (status) => {
    const { itemId, jobId } = failedJob();
    const later = createPublishJob({
      contentItemId: itemId,
      payload: { kind: "original", text: "Newer", mediaAssetIds: [], platforms: ["x"], composedAt: 20 },
      platforms: ["x"],
    });
    markPublishJobLaunchFailed(later.id, "No", "launch_failed");
    db.update(publishJobs).set({ status }).where(eq(publishJobs.id, jobId)).run();
    db.update(publishJobs).set({ createdAt: 100 }).where(eq(publishJobs.contentItemId, itemId)).run();
    expect(listPublishJobsForContentItem(itemId).map(({ id }) => id)).toEqual([later.id, jobId]);
    expect(await retry(jobId)).toMatchObject({ success: false });
    expect(await retry(later.id)).toMatchObject({ success: true, payload: { text: "Newer" } });
  });

  describe("sets a post back to failed only when", () => {
    const refuses = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/cli/send-message/")
        ? Response.json({ success: false, error: "No" }, { status: 503 })
        : rtx(input));
    const refusedRetry = (jobId: string) => retryPublishJob({ jobId }, env, refuses as unknown as typeof fetch);

    it("it was failed before", async () => {
      const failed = failedJob();
      const draft = failedJob();
      updateContentItem(draft.itemId, { status: "draft" });
      for (const { jobId } of [failed, draft]) expect(await refusedRetry(jobId)).toMatchObject({ errorCode: "rtx_unavailable" });
      expect(getContentItem(failed.itemId)?.status).toBe("failed");
      expect(getContentItem(draft.itemId)?.status).toBe("draft");
    });

    it("the attempt made it a draft", async () => {
      const { itemId, jobId } = failedJob({ targets: [{ platform: "x", targetId: "gone", status: "failed" }] });
      db.update(contentItems).set({ updatedAt: 100 }).where(eq(contentItems.id, itemId)).run();
      expect(await refusedRetry(jobId)).toMatchObject({ errorCode: "invalid_target" });
      expect(getContentItem(itemId)?.updatedAt).toBe(100);
    });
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
    // What was approved for another place isn't a fault of the profile, which the person could look for.
    updateContentItem(itemId, { contentType: "thread" });
    expect(await retry(jobId)).toMatchObject({ success: false, errorCode: "writing_artifact_stale" });
    expect(listPublishJobsForContentItem(itemId)).toHaveLength(1);
  });

  it("sends the person of a draft with broken writing data to the agent, whatever its text", async () => {
    const { itemId, jobId } = failedJob();
    updateContentItem(itemId, { status: "draft", body: "Changed", platformData: '{"writing":{}}' });
    expect(await retry(jobId)).toMatchObject({ success: false, errorCode: "writing_artifact_stale" });
  });

  it("compares the further posts of an approved writing draft", async () => {
    const platformData = (texts: string[]) => mergeContentWriting({}, {
      schemaVersion: 1, surface: "x/thread", capability: { publish: "direct" },
      units: buildWritingUnits(texts), targetId: "target-1", variantId: "variant-1",
    });
    const { itemId, jobId } = failedJob({ payload: { threadTexts: ["Two"] } });
    updateContentItem(itemId, { status: "approved", contentType: "thread", platformData: platformData(["Hello", "Other"]) });
    expect(await retry(jobId)).toMatchObject({ errorCode: "retry_text_changed" });
    updateContentItem(itemId, { platformData: platformData(["Hello", "Two"]) });
    expect(await retry(jobId)).toMatchObject({ errorCode: "writing_approval_required" });
  });

  it.each([
    ["draft", false], ["approved", false], ["failed", true],
  ] as const)("compares the text of a post that is %s with the job's: sent %s", async (status, success) => {
    const { itemId, jobId } = failedJob();
    updateContentItem(itemId, { status, body: "Changed" });
    expect(await retry(jobId)).toMatchObject(success ? { success, payload: { text: "Hello" } } : { success, errorCode: "retry_text_changed" });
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

    it("compares the images that the draft stores", async () => {
      const [one, two] = ["one.png", "two.png"].map((name) =>
        createMediaAsset({ filename: name, storagePath: name, mimeType: "image/png", fileSize: 10 }).id);
      const { itemId, jobId } = draft({ ...quote, mediaAssetIds: [one] });
      linkMediaToContent(two, itemId);
      expect(await retry(jobId)).toMatchObject({ success: false, errorCode: "retry_text_changed" });
      const same = draft({ ...quote, mediaAssetIds: [one, two] });
      for (const id of [one, two]) linkMediaToContent(id, same.itemId);
      expect(await retry(same.jobId)).toMatchObject({ success: true, payload: { mediaAssetIds: [one, two] } });
      const turned = draft({ ...quote, mediaAssetIds: [two, one] });
      for (const id of [one, two]) linkMediaToContent(id, turned.itemId);
      expect(await retry(turned.jobId)).toMatchObject({ success: false, errorCode: "retry_text_changed" });
      const unstored = draft({ ...quote, mediaAssetIds: [one] });
      expect(await retry(unstored.jobId)).toMatchObject({ success: true, payload: { mediaAssetIds: [one] } });
    });

    it.each([
      ["with the same further posts", JSON.stringify({ threadTexts: ["Two"] })],
      ["that never stored them", null],
    ])("sends a thread %s", async (_name, platformData) => {
      const { jobId } = draft({ threadTexts: ["Two"] }, { contentType: "thread", ...(platformData ? { platformData } : {}) });
      expect(await retry(jobId)).toMatchObject({ success: true, payload: { text: "Hello", threadTexts: ["Two"] } });
    });
  });

  it("answers a refusal with its status and code", async () => {
    const missing = await pressRoute("pj_missing");
    expect([missing.status, (await missing.json()).errorCode]).toEqual([404, "not_found"]);
    const { jobId } = failedJob();
    db.update(publishJobs).set({ status: "completed" }).where(eq(publishJobs.id, jobId)).run();
    const done = await pressRoute(jobId);
    expect([done.status, (await done.json()).errorCode]).toEqual([409, "retry_not_failed"]);

    vi.stubEnv("SIGNALS_INSTANCE", "dev");
    const guarded = await pressRoute(jobId);
    expect([guarded.status, (await guarded.json()).code]).toEqual([403, "DEV_INSTANCE_GUARD"]);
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
  const raw = "Publish target not found: tgt_12 <html>x</html> fetch failed";

  it.each([
    "standalone", "permission_required", "terminal_dispatch_required", "rtx_unavailable", "launch_failed", "invalid_target",
    "connection_unavailable", "writing_approval_required", "writing_artifact_stale", "retry_text_changed", "retry_published", "retry_partly_published",
    "retry_stalled", "retry_in_progress", "retry_not_failed", "retry_outdated", "repost_may_be_out", "invalid_status", "not_found",
    "capability_unsupported", "invalid_request", "another_code", undefined,
  ])("tells the person what to do for %s, and shows nothing of the raw reason", (errorCode) => {
    const message = retryErrorMessage({ errorCode, error: raw });
    expect(message).toMatch(/press Retry again|Reload the page|ask your agent|post it yourself|Look at the (profile|activity)/i);
    expect(message).not.toMatch(/undefined|\.\.|tgt_12|html|fetch failed/);
  });

  it("names the step before the next try", () => {
    expect(retryErrorMessage({ errorCode: "standalone" }))
      .toBe("Publishing works only when Signals runs inside RealTimeX. Open Signals there, then press Retry again.");
    expect(retryErrorMessage({ errorCode: "permission_required" }))
      .toBe("Grant 'Desktop Runtime Sessions' to Signals in RealTimeX → Local Apps. Then press Retry again.");
    for (const errorCode of ["retry_text_changed", "invalid_request"]) {
      expect(retryErrorMessage({ errorCode })).toContain("Ask your agent to write it as a new draft.");
    }
    expect(retryErrorMessage({ errorCode: "invalid_target" })).toContain("ask your agent to write a new draft for another one");
    expect(retryErrorMessage({ errorCode: "retry_stalled" })).toContain("choose Mark failed");
    expect(retryErrorMessage({ errorCode: "launch_failed" })).toContain("Make sure that RealTimeX is running");
  });

  it("keeps the text of a guard in front of the route", () => {
    const error = "Look at the profile first.";
    expect(retryErrorMessage({ code: "DEV_INSTANCE_GUARD", error })).toBe(error);
  });
});
