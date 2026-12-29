// An agent's report that a post is published, after its job had failed (#832). The routes, the tools and the
// database are real; RealTimeX is a stand-in.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST as failRoute } from "@/app/api/content/publish-jobs/[id]/fail/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContentItem, getContentItem } from "@/lib/db/queries/content";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { createPublishJob, getPublishJobById, listPublishJobsForContentItem } from "@/lib/db/queries/publish-jobs";
import { contentPosts, publishJobs } from "@/lib/db/schema";
import { isPublishedEverywhere } from "@/lib/publish/reported-targets";
import { retryPublishJob } from "@/lib/publish/retry-publish-job";
import type { PublishJobTarget, PublishPlatformTarget } from "@/lib/publish/types";
import * as completionThread from "@/lib/rtx/publish-completion-thread";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import { resetCoreTables } from "@/test/db";

type Entry = Record<string, unknown>;
const URL_OF_POST = "https://x.com/me/status/123";
const SUCCESS = { success: true, handle: "@me", platformPostId: "123", platformUrl: URL_OF_POST };
const FAILURE = { success: false, error: "No confirmation", errorCode: "timeout" };

function seed(targets: PublishJobTarget[] = [{ platform: "x", status: "pending" }]) {
  const platforms = [...new Set(targets.map(({ platform }) => platform))];
  const { id: itemId } = createContentItem({
    body: "Hello", contentType: "post", platformTarget: platforms.join(","), status: "queued", origin: "authored", direction: "outbound",
  });
  const { id: jobId } = createPublishJob({
    contentItemId: itemId, platforms, targets, payload: { text: "Hello", mediaAssetIds: [], platforms, composedAt: 10 },
  });
  return { itemId, jobId };
}
const report = (jobId: string, over: Entry, platform: PublishPlatformTarget = "x") =>
  invokeAgentTool("complete_publish", { jobId, platform, ...over }) as Promise<Entry>;
const start = (jobId: string) => invokeAgentTool("update_publish_job", { jobId, status: "publishing" });
async function markFailed(jobId: string) {
  db.update(publishJobs).set({ updatedAt: 100 }).where(eq(publishJobs.id, jobId)).run();
  const answer = await failRoute(new Request("http://127.0.0.1/fail", { method: "POST" }), { params: Promise.resolve({ id: jobId }) });
  expect(answer.status).toBe(200);
}
const targetsOf = (jobId: string) => getPublishJobById(jobId)!.targetsParsed;
const posts = () => db.select().from(contentPosts).all();
/** Everything that a report can change, but the times. */
const stored = (itemId: string, jobId: string) => {
  const { status, targetsParsed } = getPublishJobById(jobId)!;
  return { item: getContentItem(itemId)!.status, job: status, targets: targetsParsed, posts: posts() };
};

/** Each way in which a job ends as failed, and the reason that is stored then. */
const FAILED_BY = [
  ["the person chose Mark failed", markFailed, { error: "Publish job timed out", errorCode: "timeout" }],
  ["the agent reported a failure", (jobId: string) => report(jobId, FAILURE), { error: "No confirmation", errorCode: "timeout" }],
  ["the agent set the job to failed", (jobId: string) =>
    invokeAgentTool("update_publish_job", { jobId, status: "failed", error: "Stopped" }), { error: "Stopped", errorCode: "unknown" }],
] as const;

beforeEach(() => {
  resetCoreTables();
  vi.restoreAllMocks();
  vi.spyOn(resourceTeardown, "finalizeChatLinkedTerminalSession").mockResolvedValue({
    browserSessionTeardown: { stopped: [], failed: [] }, terminalSessionTeardown: { scheduled: true, sessionId: null },
  });
  vi.spyOn(completionThread, "postPublishCompletionThreadMessage").mockResolvedValue({ posted: true });
});

describe("a report that the post is published, after its job had failed (#832)", () => {
  it.each(FAILED_BY)("is stored when %s, and the first result stays readable", async (_name, fail, first) => {
    const { itemId, jobId } = seed();
    await start(jobId);
    await fail(jobId);
    expect(stored(itemId, jobId)).toMatchObject({ item: "failed", job: "failed", posts: [] });

    expect(await report(jobId, SUCCESS)).toMatchObject({ status: "completed" });
    expect(stored(itemId, jobId)).toMatchObject({
      item: "published", job: "completed",
      targets: [{ status: "published", handle: "@me", platformPostId: "123", platformUrl: URL_OF_POST, earlierResult: { status: "failed", ...first } }],
      posts: [{ contentItemId: itemId, platformPostId: "123", platformUrl: URL_OF_POST, status: "published" }],
    });
    expect(targetsOf(jobId)[0].error).toBeUndefined();
    expect(targetsOf(jobId)[0].errorCode).toBeUndefined();
    expect(getContentItem(itemId)?.post).toMatchObject({ platformUrl: URL_OF_POST });
  });

  it("is told in the thread like any other result", async () => {
    const { jobId } = seed();
    await report(jobId, FAILURE);
    const told = vi.spyOn(completionThread, "postPublishCompletionThreadMessage").mockResolvedValue({ posted: true });
    told.mockClear();
    await report(jobId, SUCCESS);
    expect(told).toHaveBeenCalledOnce();
    expect(told.mock.calls[0][0]).toMatchObject({ id: jobId, status: "completed" });
  });

  it("is kept: a failure, another post ID and a repeated report change nothing", async () => {
    const { itemId, jobId } = seed();
    await report(jobId, FAILURE);
    await report(jobId, SUCCESS);
    const before = stored(itemId, jobId);
    for (const over of [FAILURE, { ...FAILURE, error: "Another reason" }, { ...SUCCESS, platformPostId: "456", platformUrl: "https://x.com/me/status/456" }]) {
      expect(await report(jobId, over), JSON.stringify(over)).toMatchObject({ error: expect.stringContaining("already terminal") });
      expect(stored(itemId, jobId)).toEqual(before);
    }
    await invokeAgentTool("update_publish_job", { jobId, status: "failed", error: "Stopped" });
    await start(jobId);
    expect(stored(itemId, jobId)).toEqual(before);
    expect(await report(jobId, SUCCESS)).toMatchObject({ idempotent: true, status: "completed" });
    expect(stored(itemId, jobId)).toEqual(before);
  });

  it("needs the handle and the ID of the post", async () => {
    const { itemId, jobId } = seed();
    await report(jobId, FAILURE);
    const before = stored(itemId, jobId);
    for (const over of [{ ...SUCCESS, handle: undefined }, { ...SUCCESS, platformPostId: " " }]) {
      expect(await report(jobId, over)).toMatchObject({ error: "handle and platformPostId are required on success" });
      expect(stored(itemId, jobId)).toEqual(before);
    }
  });

  it("changes only its own target", async () => {
    const { itemId, jobId } = seed([{ platform: "x", status: "pending" }, { platform: "linkedin", status: "pending" }]);
    await report(jobId, FAILURE);
    await report(jobId, { ...FAILURE, error: "Signed out", errorCode: "session_expired" }, "linkedin");
    expect(await report(jobId, SUCCESS)).toMatchObject({ status: "partial" });
    expect(stored(itemId, jobId)).toMatchObject({
      item: "published", job: "partial", targets: [{ status: "published" }, { status: "failed", error: "Signed out", errorCode: "session_expired" }],
    });
    expect(targetsOf(jobId)[1]).not.toHaveProperty("earlierResult");
  });

  it("is refused when it doesn't say for which of two profiles of a platform it is", async () => {
    const connection = ensureBrowserConnection({ sessionName: "late-report" });
    const [one, two] = ["@me", "@other"].map((handle) => registerPlatformTarget({
      connectionId: connection.id, platform: "x", kind: "account", name: handle, handle, capabilities: ["publish"], source: "test",
    }).id);
    const { itemId, jobId } = seed([one, two].map((targetId) => ({ platform: "x", targetId, status: "pending" })));
    for (const targetId of [one, two]) await report(jobId, { ...FAILURE, targetId });
    const before = stored(itemId, jobId);
    expect(await report(jobId, SUCCESS)).toMatchObject({ error: expect.stringMatching(/already terminal.*send the targetId/) });
    expect(stored(itemId, jobId)).toEqual(before);
    expect(await report(jobId, { ...SUCCESS, targetId: two })).toMatchObject({ status: "partial" });
    expect(targetsOf(jobId).map(({ status }) => status)).toEqual(["failed", "published"]);
  });

  it("is recorded on an attempt that was replaced, which leaves the post's status alone", async () => {
    const { itemId, jobId } = seed();
    db.update(publishJobs).set({ status: "superseded" }).where(eq(publishJobs.id, jobId)).run();
    await report(jobId, FAILURE);
    expect(await report(jobId, SUCCESS)).toMatchObject({ superseded: true, recorded: true });
    expect(stored(itemId, jobId)).toMatchObject({
      item: "queued", job: "superseded", targets: [{ status: "published", earlierResult: { status: "failed", error: "No confirmation" } }], posts: [],
    });
    // Retry of a later attempt sees it there.
    const job = getPublishJobById(jobId)!;
    const later = createPublishJob({ contentItemId: itemId, platforms: ["x"], payload: job.payloadParsed });
    db.update(publishJobs).set({ status: "failed" }).where(eq(publishJobs.id, later.id)).run();
    expect(isPublishedEverywhere(getPublishJobById(later.id)!, listPublishJobsForContentItem(itemId))).toBe(true);
    expect(await retryPublishJob({ jobId: later.id })).toMatchObject({ success: false, errorCode: "retry_published" });
  });
});
