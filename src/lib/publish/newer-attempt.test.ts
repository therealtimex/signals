// @vitest-environment node
// A report that a post is published, while another attempt waits or runs (#832). The routes, the tools, the database
// and the check of the publish scripts are real; RealTimeX is a stand-in and nothing leaves the process.
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as readItem, PUT as putItem } from "@/app/api/content/[id]/route";
import { GET as readJob } from "@/app/api/content/publish-jobs/[id]/route";
import { POST as failRoute } from "@/app/api/content/publish-jobs/[id]/fail/route";
import { POST as sendRoute } from "@/app/api/content/send-to-agent/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContentItem, getContentItem, updateContentItem } from "@/lib/db/queries/content";
import { upsertLaunch } from "@/lib/db/queries/launches";
import { createMediaAsset, deleteMediaAsset } from "@/lib/db/queries/media";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { getPublishJobById, listPublishJobsForContentItem } from "@/lib/db/queries/publish-jobs";
import { getVariantById, upsertVariant } from "@/lib/db/queries/variants";
import { contentPosts, platformTargets, publishJobs, variants } from "@/lib/db/schema";
import { retryPublishJob } from "@/lib/publish/retry-publish-job";
import { saveComposeDraft } from "@/lib/publish/save-compose-draft";
import { sendContentToAgent } from "@/lib/publish/send-to-agent";
import * as completionThread from "@/lib/rtx/publish-completion-thread";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import * as briefFiles from "@/lib/rtx/workspace-brief-files";
import { buildWritingUnits, mergeContentWriting } from "@/lib/writing/content-writing";
import { resetCoreTables } from "@/test/db";

/** Runs once, while the Personality of a writing item is read. */
let duringPersonality: (() => Promise<unknown>) | null = null;
vi.mock("@/lib/writing/personality-guard", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  personalityGateFailure: () => null,
  withPersonalityWritingGuard: async (operation: (guard: unknown, tx: unknown) => unknown) => {
    const run = duringPersonality;
    duringPersonality = null;
    await run?.();
    return db.transaction((tx) => operation({}, tx));
  },
}));
vi.mock("@/lib/writing/contracts", async (importOriginal) => {
  const original = await importOriginal<{ variantWritingSchema: { safeParse: (value: unknown) => { success: boolean } } }>();
  const lenient = Object.create(original.variantWritingSchema);
  lenient.safeParse = (value: { personality?: unknown }) => {
    const parsed = original.variantWritingSchema.safeParse(value);
    return parsed.success || !value?.personality ? parsed : { success: true, data: value };
  };
  return { ...original, variantWritingSchema: lenient };
});

const { verifyPublishJob } = createRequire(import.meta.url)(
  join(process.cwd(), ".claude/skills/signals-publish/scripts/publish-job-guard.cjs"),
);
type Entry = Record<string, unknown>;
const APP = "http://127.0.0.1:4555";
const urlOf = (postId: string) => `https://x.com/i/status/${postId}`;
let storageDir = "";
let x = "";
let linkedin = "";
/** Runs once, while RealTimeX makes the thread of the next attempt, or while it takes the message. */
let duringThread: (() => Promise<unknown>) | null = null;
let duringMessage: (() => Promise<unknown>) | null = null;
let agentTakesJob = true;
let messages = 0;

async function world(input: RequestInfo | URL): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  const job = /\/api\/content\/publish-jobs\/([^/?]+)$/.exec(url);
  if (job) return readJob(new Request(url), { params: Promise.resolve({ id: job[1] }) });
  const item = /\/api\/content\/([^/?]+)$/.exec(url);
  if (item) return readItem(new NextRequest(url), { params: Promise.resolve({ id: item[1] }) });
  if (url.includes("/get-workspace/")) return Response.json({ workspace: { slug: "signals", id: "ws" } });
  if (url.includes("/create-thread/")) {
    await duringThread?.();
    duringThread = null;
    return Response.json({ thread: { slug: "t" } });
  }
  if (url.includes("/send-message/")) {
    messages += 1;
    await duringMessage?.();
    duringMessage = null;
    return agentTakesJob
      ? Response.json({ success: true, terminalDispatchAccepted: true, descriptor: { id: `run-${messages}` }, workspaceSlug: "signals", threadSlug: "t" })
      : Response.json({ success: false, error: "No" }, { status: 503 });
  }
  return Response.json({ error: `Unexpected request: ${url}` }, { status: 500 });
}

const release = () => vi.spyOn(resourceTeardown, "finalizeChatLinkedTerminalSession");

beforeEach(() => {
  resetCoreTables();
  vi.restoreAllMocks();
  [duringThread, duringMessage, duringPersonality, agentTakesJob, messages] = [null, null, null, true, 0];
  storageDir = mkdtempSync(join(tmpdir(), "signals-newer-attempt-"));
  const env = { STORAGE_DIR: storageDir, RTX_APP_ID: "app-test", RTX_API_BASE_URL: "http://127.0.0.1:3001", SIGNALS_RTX_WORKSPACE_SLUG: "signals" };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.stubGlobal("fetch", vi.fn(world));
  release().mockResolvedValue({
    browserSessionTeardown: { stopped: [], failed: [] }, terminalSessionTeardown: { scheduled: true, sessionId: null },
  });
  vi.spyOn(completionThread, "postPublishCompletionThreadMessage").mockResolvedValue({ posted: true });
  const connection = ensureBrowserConnection({ sessionName: "newer-attempt" });
  const profile = (platform: "x" | "linkedin", handle: string) => registerPlatformTarget({
    connectionId: connection.id, platform, kind: "account", name: handle, handle, capabilities: ["publish"], source: "test",
  }).id;
  [x, linkedin] = [profile("x", "@me"), profile("linkedin", "in/me")];
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(storageDir, { recursive: true, force: true });
});

const tool = (name: string, input: object) => invokeAgentTool(name, input) as Promise<Entry>;
const publishes = (jobId: string, postId = "123", platform = "x") => tool("complete_publish", {
  jobId, platform, success: true, handle: platform === "x" ? "@me" : "in/me", platformPostId: postId, platformUrl: urlOf(postId),
});
const fails = (jobId: string, platform = "x") =>
  tool("complete_publish", { jobId, platform, success: false, error: "The page didn't load", errorCode: "timeout" });
const begins = (jobId: string) => tool("update_publish_job", { jobId, status: "publishing" });
const statusOf = (itemId: string) => getContentItem(itemId)?.status;
const targetOf = (jobId: string, index = 0) => getPublishJobById(jobId)!.targetsParsed[index];
const jobsOf = (itemId: string) => listPublishJobsForContentItem(itemId);

/** What the check in the publish scripts says about a click for this job. */
const click = (itemId: string, jobId: string, text = "Hello", platform = "x") => verifyPublishJob({
  payload: { jobId, contentItemId: itemId, text, platform, targetId: platform === "x" ? x : linkedin, expectedHandle: platform === "x" ? "@me" : "in/me", mediaPaths: [] },
  platform, baseUrl: APP, fetchImpl: world,
}).then(() => "goes on", ({ message }: { message: string }) => message);

async function send(contentItemId: string, over: Entry = {}): Promise<Entry> {
  const answer = await sendRoute(new Request(`${APP}/api/content/send-to-agent`, {
    method: "POST", body: JSON.stringify({ contentItemId, platforms: ["x"], text: "Hello", ...over }),
  }));
  return answer.json();
}

/** An attempt that its agent reported as failed. */
async function failedAttempt(platforms = ["x"]) {
  const { id: itemId } = createContentItem({
    body: "Hello", contentType: "post", platformTarget: platforms.join(","), status: "approved", origin: "authored", direction: "outbound",
  });
  const { jobId } = await send(itemId, { platforms });
  for (const platform of platforms) await fails(String(jobId), platform);
  expect(statusOf(itemId)).toBe("failed");
  return { itemId, first: String(jobId) };
}

async function retried(first: string): Promise<string> {
  const result = await retryPublishJob({ jobId: first });
  if (!result.success) throw new Error(result.error);
  return result.jobId;
}

/** A first attempt that RealTimeX didn't take: the job has failed, and its targets are open. */
async function notTaken(platforms: string[]) {
  const { id: itemId } = createContentItem({
    body: "Hello", contentType: "post", platformTarget: platforms.join(","), status: "approved", origin: "authored", direction: "outbound",
  });
  agentTakesJob = false;
  await send(itemId, { platforms });
  agentTakesJob = true;
  expect(statusOf(itemId)).toBe("draft");
  return { itemId, first: jobsOf(itemId)[0].id };
}

async function editAndSend(itemId: string): Promise<string> {
  expect(saveComposeDraft({ draftId: itemId, body: "Edited", platforms: ["x"] })).toMatchObject({ success: true });
  return String((await send(itemId, { text: "Edited" })).jobId);
}

describe("a newer attempt for the same profile, when the earlier one is reported as published (#832)", () => {
  it.each([["hasn't begun", false], ["is publishing", true]])("ends when its agent %s, and the publish script stops", async (_name, hasBegun) => {
    const { itemId, first } = await failedAttempt();
    const second = await retried(first);
    if (hasBegun) {
      await begins(second);
      expect(await click(itemId, second)).toBe("goes on");
    }
    await publishes(first);
    const ended = {
      status: "failed", errorCode: "already_published", error: `An agent reported this post as published: ${urlOf("123")}.`,
      alreadyPublished: { jobId: first, platformUrl: urlOf("123") },
    };
    expect(getPublishJobById(second)).toMatchObject({ status: "failed", targetsParsed: [ended] });
    expect(statusOf(itemId)).toBe("published");

    expect(await begins(second)).toMatchObject({ status: "failed", targets: [ended] });
    expect(await tool("get_publish_job", { jobId: second })).toMatchObject({ targets: [ended] });
    expect(await click(itemId, second)).toContain("job is not actively publishing");
    expect(statusOf(itemId)).toBe("published");
  });

  it("can be finished by its agent, once, which releases its session", async () => {
    const { itemId, first } = await failedAttempt();
    const second = await retried(first);
    await publishes(first);
    const session = release();
    session.mockClear();
    expect(await fails(second)).toMatchObject({ status: "failed" });
    expect(session).toHaveBeenCalledExactlyOnceWith({ terminalSessionId: getPublishJobById(second)!.rtxRuntimeSessionId });
    expect(targetOf(second)).toMatchObject({ status: "failed", error: "The page didn't load", alreadyPublished: { jobId: first } });
    expect(statusOf(itemId)).toBe("published");

    expect(await fails(second)).toMatchObject({ idempotent: true });
    expect(await tool("complete_publish", { jobId: second, platform: "x", success: false, error: "Other" }))
      .toMatchObject({ error: expect.stringContaining("already terminal") });
    expect(session).toHaveBeenCalledOnce();
    expect(await retryPublishJob({ jobId: second })).toMatchObject({ success: false, errorCode: "retry_published" });
  });

  it.each([["the earlier", true], ["the newer", false]])("has one post row with it when both name one post, %s first", async (_name, earlierFirst) => {
    const { itemId, first } = await failedAttempt();
    const second = await retried(first);
    const [one, other] = earlierFirst ? [first, second] : [second, first];
    expect(await publishes(one)).toMatchObject({ status: "completed" });
    expect(await publishes(other)).toMatchObject({ status: "completed" });
    for (const jobId of [first, second]) expect(targetOf(jobId)).toMatchObject({ status: "published", platformPostId: "123" });
    expect(db.select().from(contentPosts).all()).toMatchObject([{ contentItemId: itemId, platformPostId: "123" }]);
    expect(statusOf(itemId)).toBe("published");
  });

  it("can't name that post when it had another text", async () => {
    const { itemId, first } = await failedAttempt();
    const second = await editAndSend(itemId);
    await publishes(first);
    expect(await publishes(second)).toMatchObject({ error: expect.stringContaining("already reported it") });
    expect(targetOf(second)).toMatchObject({ status: "failed", errorCode: "already_published" });
  });

  it("goes on with its other profile", async () => {
    const { itemId, first } = await failedAttempt(["x", "linkedin"]);
    const second = await retried(first);
    await begins(second);
    await publishes(first);
    expect(getPublishJobById(second)).toMatchObject({ status: "publishing", targetsParsed: [{ status: "failed", errorCode: "already_published" }, { status: "publishing" }] });
    expect(statusOf(itemId)).toBe("publishing");
    expect(await click(itemId, second)).toContain("the requested platform target is not actively publishing");
    expect(await click(itemId, second, "Hello", "linkedin")).toBe("goes on");
    await publishes(second, "456", "linkedin");
    expect(statusOf(itemId)).toBe("published");
  });

  it("stays queued with its other profile while no agent has begun, and its last news stays its own", async () => {
    const { itemId, first } = await failedAttempt(["x", "linkedin"]);
    const second = await retried(first);
    db.update(publishJobs).set({ updatedAt: 100 }).where(eq(publishJobs.id, second)).run();
    await publishes(first);
    expect(getPublishJobById(second)).toMatchObject({ status: "queued", updatedAt: 100, stale: true, completedAt: null, targetsParsed: [{ errorCode: "already_published" }, { status: "pending" }] });
    expect(statusOf(itemId)).toBe("queued");
  });

  it("ends together with every other attempt for the profile", async () => {
    const { itemId, first } = await failedAttempt();
    agentTakesJob = false;
    await retryPublishJob({ jobId: first });
    agentTakesJob = true;
    const [{ id: second }] = jobsOf(itemId);
    const third = await retried(second);
    await begins(second);
    await publishes(first);
    for (const jobId of [second, third]) {
      expect(getPublishJobById(jobId)).toMatchObject({ status: "failed", targetsParsed: [{ errorCode: "already_published", alreadyPublished: { jobId: first } }] });
    }
    expect(statusOf(itemId)).toBe("published");
  });

  it("ends, too, when its profile was merged into the reported one", async () => {
    const { itemId, first } = await failedAttempt();
    const { id: other } = registerPlatformTarget({
      connectionId: ensureBrowserConnection({ sessionName: "newer-attempt" }).id, platform: "x", kind: "account", name: "@other", handle: "@other", capabilities: ["publish"], source: "test",
    });
    const second = String((await send(itemId, { platforms: [], targets: [{ targetId: other }] })).jobId);
    db.update(platformTargets).set({ status: "merged", mergedIntoTargetId: x }).where(eq(platformTargets.id, other)).run();
    await publishes(first);
    expect(targetOf(second)).toMatchObject({ targetId: other, errorCode: "already_published" });
  });

  it("is ended in one step with the report: an error leaves neither", async () => {
    const { itemId, first } = await failedAttempt();
    const second = await retried(first);
    db.run(sql.raw(`CREATE TRIGGER refuse_change BEFORE UPDATE ON publish_jobs WHEN NEW.id = '${second}' BEGIN SELECT RAISE(ABORT, 'refused'); END`));
    try {
      await expect(publishes(first)).rejects.toThrow();
    } finally {
      db.run(sql.raw("DROP TRIGGER refuse_change"));
    }
    expect(getPublishJobById(first)).toMatchObject({ status: "failed", targetsParsed: [{ status: "failed", errorCode: "timeout" }] });
    expect(getPublishJobById(second)).toMatchObject({ status: "queued", targetsParsed: [{ status: "pending" }] });
    expect(db.select().from(contentPosts).all()).toEqual([]);
    expect(statusOf(itemId)).toBe("queued");
    expect(await publishes(first)).toMatchObject({ status: "completed" });
  });

  it("doesn't count as ended by Signals when an agent stores that code itself", async () => {
    const { first } = await failedAttempt();
    const second = await retried(first);
    await tool("update_publish_job", { jobId: second, status: "failed", errorCode: "already_published", error: "Mine" });
    expect(await fails(second)).toMatchObject({ error: expect.stringContaining("already terminal") });
    expect(targetOf(second)).toMatchObject({ error: "Mine" });
  });

  it("leaves an attempt for another profile alone", async () => {
    const { itemId, first } = await failedAttempt();
    const second = String((await send(itemId, { platforms: ["linkedin"] })).jobId);
    await publishes(first);
    expect(getPublishJobById(second)).toMatchObject({ status: "queued", targetsParsed: [{ status: "pending" }] });
    expect(statusOf(itemId)).toBe("queued");
  });

  it("ends with the post, the link and the way through the editor when its text was edited", async () => {
    const { itemId, first } = await failedAttempt();
    const second = await editAndSend(itemId);
    await publishes(first);
    expect(targetOf(second).error).toBe(
      `An agent reported this post as published: ${urlOf("123")}. This attempt has another text or other media. ` +
      "To send that, open the post in the editor and send it from there.");
    expect(getContentItem(itemId)).toMatchObject({ status: "failed", body: "Edited" });
    await fails(second);
    expect(statusOf(itemId)).toBe("failed");
    const third = await editAndSend(itemId);
    expect(getPublishJobById(third)).toMatchObject({ status: "queued", targetsParsed: [{ status: "pending" }] });
  });

  it("is ended the other way round, too: an earlier one that RealTimeX didn't confirm", async () => {
    agentTakesJob = false;
    const { id: itemId } = createContentItem({ body: "Hello", contentType: "post", platformTarget: "x", status: "approved", origin: "authored" });
    await send(itemId);
    agentTakesJob = true;
    const [{ id: first }] = jobsOf(itemId);
    const second = await retried(first);
    db.update(publishJobs).set({ completedAt: 100 }).where(eq(publishJobs.id, first)).run();
    await publishes(second);
    expect(targetOf(first)).toMatchObject({ status: "failed", errorCode: "already_published", alreadyPublished: { jobId: second } });
    expect(getPublishJobById(first)).toMatchObject({ status: "failed", completedAt: 100 });
    await begins(first);
    expect(statusOf(itemId)).toBe("published");
    expect(await click(itemId, first)).toContain("job is not actively publishing");
  });
});

describe("an attempt that no agent took (#832)", () => {
  it("stays failed when the post is published to one of its profiles", async () => {
    const { itemId, first } = await notTaken(["x", "linkedin"]);
    const second = String((await send(itemId, { platforms: ["x"] })).jobId);
    await begins(second);
    await publishes(second);
    expect(getPublishJobById(first)).toMatchObject({ status: "failed", targetsParsed: [{ errorCode: "already_published" }, { status: "pending" }] });
    expect(statusOf(itemId)).toBe("published");
  });

  it("stays failed when the next attempt is published to one profile and fails for the other", async () => {
    const { itemId, first } = await notTaken(["x", "linkedin"]);
    const second = String((await send(itemId, { platforms: ["x", "linkedin"] })).jobId);
    await begins(second);
    await publishes(second);
    await fails(second, "linkedin");
    expect(getPublishJobById(first)?.status).toBe("failed");
    expect(getPublishJobById(second)?.status).toBe("partial");
    expect(statusOf(itemId)).toBe("published");
  });

  it("stays failed after a late report, and Retry sends what is open", async () => {
    const { itemId, first } = await failedAttempt(["x", "linkedin"]);
    agentTakesJob = false;
    await retryPublishJob({ jobId: first });
    agentTakesJob = true;
    const [{ id: second }] = jobsOf(itemId);
    await publishes(first);
    expect(getPublishJobById(second)?.status).toBe("failed");
    expect(statusOf(itemId)).toBe("failed");
    expect(await retryPublishJob({ jobId: second })).toMatchObject({ success: true, payload: { platforms: ["linkedin"] } });
  });

  it("stays failed after a late report, and the edited draft stays a draft", async () => {
    const { itemId, first } = await failedAttempt(["x", "linkedin"]);
    agentTakesJob = false;
    await send(itemId, { platforms: ["x", "linkedin"] });
    agentTakesJob = true;
    saveComposeDraft({ draftId: itemId, body: "Edited", platforms: ["x"] });
    await publishes(first);
    expect(jobsOf(itemId)[0].status).toBe("failed");
    expect(getContentItem(itemId)).toMatchObject({ status: "draft", body: "Edited" });
  });
});

describe("a draft that was edited after RealTimeX hadn't confirmed its attempt (#832)", () => {
  const edited = (itemId: string) => saveComposeDraft({ draftId: itemId, body: "Edited", platforms: ["x"] });

  it("stays a draft when the agent has the job after all and reports success", async () => {
    const { itemId, first } = await notTaken(["x"]);
    edited(itemId);
    expect(await publishes(first)).toMatchObject({ status: "completed" });
    expect(getContentItem(itemId)).toMatchObject({ status: "draft", body: "Edited", post: { platformPostId: "123" } });
  });

  it("stays a draft when the report is for another profile than the last attempt's, whatever comes later", async () => {
    const { itemId, first } = await notTaken(["x", "linkedin"]);
    const second = String((await send(itemId, { platforms: ["x"] })).jobId);
    await fails(second);
    edited(itemId);
    await publishes(first, "9", "linkedin");
    expect(getPublishJobById(first)).toMatchObject({ status: "publishing", targetsParsed: [{ status: "pending" }, { status: "published" }] });
    expect(statusOf(itemId)).toBe("draft");
    await begins(second);
    expect(getContentItem(itemId)).toMatchObject({ status: "draft", body: "Edited" });
  });

  it("shows that its agent works when it wasn't edited", async () => {
    const { itemId, first } = await notTaken(["x", "linkedin"]);
    await publishes(first, "9", "linkedin");
    expect(statusOf(itemId)).toBe("publishing");
    await publishes(first);
    expect(statusOf(itemId)).toBe("published");
  });
});

describe("a post that was sent with another text than its own (#832)", () => {
  it("is published when its agent says so in time", async () => {
    const { id: itemId } = createContentItem({ body: "Hello", contentType: "post", platformTarget: "x", status: "approved", origin: "authored" });
    const jobId = String((await send(itemId, { text: "Another text" })).jobId);
    await begins(jobId);
    expect(statusOf(itemId)).toBe("publishing");
    await publishes(jobId);
    expect(statusOf(itemId)).toBe("published");
  });
});

describe("a late report for a post with images (#832)", () => {
  const image = (name: string) => createMediaAsset({ filename: name, storagePath: name, mimeType: "image/png", fileSize: 10 }).id;
  function save(mediaAssetIds: string[], draftId?: string): string {
    const saved = saveComposeDraft({ draftId, body: "Hello", platforms: ["x"], mediaAssetIds });
    if (!saved.success) throw new Error(saved.error);
    return saved.contentItemId;
  }
  async function failedWith(itemId: string, mediaAssetIds: string[]) {
    const jobId = String((await send(itemId, { mediaAssetIds })).jobId);
    await fails(jobId);
    return jobId;
  }

  it("publishes it when they are the same", async () => {
    const images = [image("a"), image("b")];
    const itemId = save(images);
    await publishes(await failedWith(itemId, images));
    expect(statusOf(itemId)).toBe("published");
  });

  it("publishes it, too, when the editor stored them in another order", async () => {
    const [a, b, c] = [image("a"), image("b"), image("c")];
    const itemId = save([a, b, c]);
    for (const id of [a, b]) deleteMediaAsset(id);
    const d = image("d");
    save([c, d], itemId);
    await publishes(await failedWith(itemId, [c, d]));
    expect(statusOf(itemId)).toBe("published");
  });

  it("leaves it failed when one was changed since", async () => {
    const [a, b] = [image("a"), image("b")];
    const itemId = save([a]);
    const jobId = await failedWith(itemId, [a]);
    save([b], itemId);
    updateContentItem(itemId, { status: "failed" });
    await publishes(jobId);
    expect(statusOf(itemId)).toBe("failed");
  });
});

describe("a late report for one profile, when the last attempt was for another one (#832)", () => {
  it.each([["no agent took it", false, "draft"], ["it failed", true, "failed"]])("leaves the status, and the post can be sent to the other one: %s", async (_name, isTaken, expected) => {
    const { itemId, first } = await failedAttempt();
    agentTakesJob = isTaken;
    const { jobId } = await send(itemId, { platforms: ["linkedin"] });
    if (isTaken) await fails(String(jobId), "linkedin");
    agentTakesJob = true;
    await publishes(first);
    expect(targetOf(first)).toMatchObject({ status: "published" });
    expect(statusOf(itemId)).toBe(expected);
    expect(await send(itemId, { platforms: ["linkedin"] })).toMatchObject({ success: true });
  });
});

describe("an attempt that replaced the one that is reported as published (#832)", () => {
  /** A second attempt replaces the first one while that is publishing. */
  async function replaced(platforms = ["x"]) {
    const { id: itemId } = createContentItem({
      body: "Hello", contentType: "post", platformTarget: platforms.join(","), status: "approved", origin: "authored", direction: "outbound",
    });
    await send(itemId);
    const first = jobsOf(itemId)[0].id;
    await begins(first);
    updateContentItem(itemId, { status: "failed" });
    await send(itemId, { platforms });
    const second = jobsOf(itemId)[0].id;
    expect(getPublishJobById(first)?.status).toBe("superseded");
    return { itemId, first, second };
  }

  it.each([["waits", false], ["is running", true]])("ends while it %s: the post has failed, with the reason and the link", async (_name, hasBegun) => {
    const { itemId, first, second } = await replaced();
    if (hasBegun) await begins(second);
    expect(await publishes(first)).toMatchObject({ superseded: true, recorded: true });
    expect(getPublishJobById(first)).toMatchObject({ status: "superseded", targetsParsed: [{ status: "published" }] });
    const ended = { errorCode: "already_published", alreadyPublished: { jobId: first, platformUrl: urlOf("123") } };
    expect(getPublishJobById(second)).toMatchObject({ status: "failed", targetsParsed: [ended] });
    expect(targetOf(second).alreadyPublished).not.toHaveProperty("otherContent");
    expect(db.select().from(contentPosts).all()).toEqual([]);
    expect(await click(itemId, second)).toContain("job is not actively publishing");
    expect(await retryPublishJob({ jobId: second })).toMatchObject({ success: false, errorCode: "retry_published" });
    for (const act of [async () => {}, () => begins(second), () => fails(second)]) {
      await act();
      expect(statusOf(itemId)).toBe("failed");
    }
  });

  it("goes on with its second profile", async () => {
    const { itemId, first, second } = await replaced(["x", "linkedin"]);
    await begins(second);
    await publishes(first);
    expect(getPublishJobById(second)).toMatchObject({ status: "publishing", targetsParsed: [{ errorCode: "already_published" }, { status: "publishing" }] });
    expect(statusOf(itemId)).toBe("publishing");
    expect(await click(itemId, second)).toContain("the requested platform target is not actively publishing");
    expect(await click(itemId, second, "Hello", "linkedin")).toBe("goes on");
  });

  it("isn't handed over when the report comes before that", async () => {
    const { itemId, first } = await replaced();
    updateContentItem(itemId, { status: "failed" });
    messages = 0;
    duringThread = () => publishes(first);
    expect(await send(itemId)).toMatchObject({ success: false, errorCode: "already_published" });
    expect(messages).toBe(0);
    expect(statusOf(itemId)).toBe("failed");
  });

  it("leaves a draft alone that is worked on", async () => {
    agentTakesJob = false;
    const { itemId, first, second } = await replaced();
    expect(statusOf(itemId)).toBe("draft");
    await publishes(first);
    expect(targetOf(second)).toMatchObject({ errorCode: "already_published" });
    expect(statusOf(itemId)).toBe("draft");
  });
});

describe("a report between a new attempt and its hand-over (#832)", () => {
  it("sends no message, and leaves the post published", async () => {
    const { itemId, first } = await failedAttempt();
    messages = 0;
    duringThread = () => publishes(first);
    expect(await retryPublishJob({ jobId: first })).toEqual({
      success: false, errorCode: "already_published", httpStatus: 409, error: `An agent reported this post as published: ${urlOf("123")}.`,
    });
    expect(messages).toBe(0);
    expect(jobsOf(itemId)[0]).toMatchObject({ status: "failed", targetsParsed: [{ errorCode: "already_published" }] });
    expect(statusOf(itemId)).toBe("published");
  });

  it.each([["before", true], ["after", false]])("sends no message when it comes %s the brief file is written", async (_name, isBefore) => {
    const { itemId, first } = await failedAttempt();
    messages = 0;
    const write = briefFiles.writeRtxWorkspaceBriefFile;
    vi.spyOn(briefFiles, "writeRtxWorkspaceBriefFile").mockImplementationOnce(async (...input) => {
      if (isBefore) await publishes(first);
      const answer = await write(...input);
      if (!isBefore) await publishes(first);
      return answer;
    });
    expect(await retryPublishJob({ jobId: first })).toMatchObject({ success: false, errorCode: "already_published" });
    expect(messages).toBe(0);
    expect(statusOf(itemId)).toBe("published");
  });

  it.each([[["x"], "retry_published"], [["x", "linkedin"], "retry_partly_published"]] as const)("makes no job for a retry to %s when it comes first", async (platforms, errorCode) => {
    const { itemId, first } = await failedAttempt(["x", "linkedin"]);
    await publishes(first);
    const before = [jobsOf(itemId).length, statusOf(itemId)];
    updateContentItem(itemId, { status: "failed" });
    expect(await sendContentToAgent({ contentItemId: itemId, platforms: [...platforms], text: "Hello", isRetry: true }))
      .toMatchObject({ success: false, errorCode, httpStatus: 409 });
    expect([jobsOf(itemId).length, statusOf(itemId)]).toEqual([before[0], "failed"]);
  });

  it("sends the message for what is left", async () => {
    const { itemId, first } = await failedAttempt(["x", "linkedin"]);
    messages = 0;
    duringThread = () => publishes(first);
    await retried(first);
    expect(messages).toBe(1);
    expect(jobsOf(itemId)[0].targetsParsed).toMatchObject([{ status: "failed", errorCode: "already_published" }, { status: "pending" }]);
  });

  it.each([[true, "published"], [false, "published"]])("keeps the post published when it comes during the hand-over, taken: %s", async (taken, expected) => {
    const { itemId, first } = await failedAttempt();
    agentTakesJob = taken;
    duringMessage = () => publishes(first);
    expect(await retryPublishJob({ jobId: first })).toMatchObject(taken ? { success: true } : { success: false, errorCode: "already_published" });
    expect(statusOf(itemId)).toBe(expected);
  });

  it("tells the editor why the edited text wasn't sent", async () => {
    const { itemId, first } = await failedAttempt();
    saveComposeDraft({ draftId: itemId, body: "Edited", platforms: ["x"] });
    messages = 0;
    duringThread = () => publishes(first);
    expect(await send(itemId, { text: "Edited" })).toMatchObject({
      success: false, errorCode: "already_published", error: expect.stringContaining("open the post in the editor"),
    });
    expect(messages).toBe(0);
    expect(getContentItem(itemId)).toMatchObject({ status: "failed", body: "Edited" });
  });
});

describe("the status of a post with several attempts (#832)", () => {
  async function markFailed(jobId: string) {
    db.update(publishJobs).set({ updatedAt: 100 }).where(eq(publishJobs.id, jobId)).run();
    return failRoute(new Request(APP, { method: "POST" }), { params: Promise.resolve({ id: jobId }) });
  }

  /** The first attempt was reported as started again after the second one had been sent. */
  async function hangingFirst() {
    agentTakesJob = false;
    const { id: itemId } = createContentItem({ body: "Hello", contentType: "post", platformTarget: "x", status: "approved", origin: "authored" });
    await send(itemId);
    agentTakesJob = true;
    const [{ id: first }] = jobsOf(itemId);
    const second = await retried(first);
    await begins(first);
    return { itemId, first, second };
  }

  it.each([
    ["waits", async () => {}, "queued"],
    ["is publishing", begins, "publishing"],
    ["has failed", fails, "failed"],
    ["has published to another profile only", (jobId: string) => {
      db.update(publishJobs).set({ status: "completed", targets: JSON.stringify([{ platform: "linkedin", status: "published" }]) }).where(eq(publishJobs.id, jobId)).run();
    }, "published"],
  ] as const)("follows the last attempt when an earlier one is marked as failed and the last one %s", async (_name, change, expected) => {
    const { itemId, first, second } = await hangingFirst();
    await change(second);
    expect((await markFailed(first)).status).toBe(200);
    expect(getPublishJobById(first)?.status).toBe("failed");
    expect(statusOf(itemId)).toBe(expected);
  });

  it("lets an earlier attempt go on that is publishing when the last one fails", async () => {
    const { itemId, first, second } = await hangingFirst();
    await fails(second);
    expect(statusOf(itemId)).toBe("publishing");
    expect(await click(itemId, first)).toBe("goes on");
  });

  it("doesn't wait for an earlier attempt that hangs", async () => {
    const { itemId, first, second } = await hangingFirst();
    db.update(publishJobs).set({ updatedAt: 100 }).where(eq(publishJobs.id, first)).run();
    await fails(second);
    expect(getPublishJobById(first)).toMatchObject({ status: "publishing", stale: true });
    expect(statusOf(itemId)).toBe("failed");
  });

  it("says why an attempt isn't marked as failed", async () => {
    const { itemId, first, second } = await hangingFirst();
    const ask = async (id: string) => {
      const answer = await failRoute(new Request(APP, { method: "POST" }), { params: Promise.resolve({ id }) });
      return [answer.status, (await answer.json()).errorCode];
    };
    expect(await ask(first)).toEqual([400, "job_not_stale"]);
    await publishes(second);
    expect(await ask(second)).toEqual([400, "job_ended"]);
    expect(await ask("pj_missing")).toEqual([404, "not_found"]);
    expect(statusOf(itemId)).toBe("published");
  });

  it("keeps an edited draft as it is, and stores the report", async () => {
    const { itemId, first } = await failedAttempt();
    saveComposeDraft({ draftId: itemId, body: "Edited", platforms: ["x"] });
    await publishes(first);
    await begins(first);
    expect(getContentItem(itemId)).toMatchObject({ status: "draft", body: "Edited", post: { platformPostId: "123" } });
    expect(getPublishJobById(first)?.status).toBe("completed");
  });

  it.each(["failed", "review", "scheduled"] as const)("stays %s when the text was changed since", async (status) => {
    const { itemId, first } = await failedAttempt();
    const answer = await putItem(new NextRequest(`${APP}/api/content/${itemId}`, { method: "PUT", body: JSON.stringify({ body: "Changed" }) }), { params: Promise.resolve({ id: itemId }) });
    expect(answer.status).toBe(200);
    updateContentItem(itemId, { status });
    await publishes(first);
    expect(getContentItem(itemId)).toMatchObject({ status, body: "Changed", post: { platformPostId: "123" } });
  });

  it("is published when the draft wasn't changed", async () => {
    const { itemId, first } = await failedAttempt();
    updateContentItem(itemId, { status: "draft" });
    await publishes(first);
    expect(statusOf(itemId)).toBe("published");
  });
});

describe("a writing item with a new approval (#832)", () => {
  const approvedWriting = (text: string, variantId: string) => mergeContentWriting({}, {
    schemaVersion: 1, surface: "x/post", capability: { publish: "direct" }, units: buildWritingUnits([text]), variantId, targetId: x,
    materialization: { auditId: "a1", inputHash: "h1", approvalAt: 10, approvalBy: "user" },
  });
  const metadata = (text: string) => ({
    writing: { audit: { id: "a1", inputHash: "h1", verdict: "pass" }, approval: { state: "approved", at: 10, by: "user", auditId: "a1" }, units: buildWritingUnits([text]), targetId: x },
  });
  const sendItem = (contentItemId: string) => tool("send_content_to_agent", { contentItemId, targetId: x });

  async function failedWriting() {
    const { id: variantId } = upsertVariant({ launchId: upsertLaunch({ name: "Launch" }).id, variantType: "post", body: "Hello", metadata: metadata("Hello") } as never);
    const { id: itemId } = createContentItem({
      body: "Hello", contentType: "post", platformTarget: "x", status: "approved", origin: "authored", direction: "outbound",
      platformData: approvedWriting("Hello", variantId),
    });
    db.update(variants).set({ contentItemId: itemId }).where(eq(variants.id, variantId)).run();
    const first = String((await sendItem(itemId)).jobId);
    await fails(first);
    const approve = (text: string) => {
      db.update(variants).set({ body: text, metadata: JSON.stringify(metadata(text)) }).where(eq(variants.id, variantId)).run();
      updateContentItem(itemId, { status: "approved", body: text, platformData: approvedWriting(text, variantId) });
    };
    return { itemId, variantId, first, approve };
  }
  const approvalOf = (variantId: string) => {
    const { status, metadata: stored } = getVariantById(variantId)!;
    return { status, approval: (JSON.parse(String(stored)) as ReturnType<typeof metadata>).writing.approval.state };
  };

  it("keeps its approval when it wasn't sent yet, and can be sent", async () => {
    const { itemId, variantId, first, approve } = await failedWriting();
    approve("Rewritten");
    const before = approvalOf(variantId);
    await publishes(first);
    expect(statusOf(itemId)).toBe("approved");
    expect(approvalOf(variantId)).toEqual(before);
    expect(await sendItem(itemId)).toMatchObject({ success: true, alreadyPublished: [{ jobId: first }] });
  });

  it.each([["waits", false], ["is publishing", true]])("keeps its approval when its attempt %s and is ended", async (_name, hasBegun) => {
    const { itemId, variantId, first, approve } = await failedWriting();
    approve("Rewritten");
    const second = String((await sendItem(itemId)).jobId);
    if (hasBegun) await begins(second);
    const before = approvalOf(variantId);
    await publishes(first);
    expect(targetOf(second)).toMatchObject({ errorCode: "already_published", error: expect.stringContaining("ask your agent") });
    expect(statusOf(itemId)).toBe("approved");
    await fails(second);
    expect(statusOf(itemId)).toBe("approved");
    expect(approvalOf(variantId)).toEqual(before);
    expect(await sendItem(itemId)).toMatchObject({ success: true });
  });

  it("has failed when a replaced attempt with the same text was reported", async () => {
    const { itemId, first, approve } = await failedWriting();
    approve("Hello");
    db.update(publishJobs).set({ status: "superseded" }).where(eq(publishJobs.id, first)).run();
    const second = String((await sendItem(itemId)).jobId);
    await publishes(first);
    expect(targetOf(second)).toMatchObject({ errorCode: "already_published" });
    expect(statusOf(itemId)).toBe("failed");
  });

  it("gets no approval from a report: the published text is published", async () => {
    const { itemId, variantId, first } = await failedWriting();
    await publishes(first);
    expect(statusOf(itemId)).toBe("published");
    expect(approvalOf(variantId).status).toBe("published");
    await expect(sendItem(itemId)).rejects.toThrow();
  });
});

describe("a writing item with a Personality (#832)", () => {
  const personality = () => ({
    schemaVersion: 1, bindingId: "pb_abcdef", personalityHash: "a".repeat(64), bindingSourceHash: "b".repeat(64), workspaceSlug: "signals", workspaceId: "ws", workspaceKey: "k",
    identity: { selfContactId: "c1", representedOrgId: null }, target: { targetId: x, represents: { kind: "self", contactId: "c1" } },
  });
  const content = (text: string, variantId: string) => mergeContentWriting({}, {
    schemaVersion: 1, surface: "x/post", capability: { publish: "direct" }, units: buildWritingUnits([text]), variantId, targetId: x,
    materialization: { auditId: "a1", inputHash: "h1", approvalAt: 10, approvalBy: "user" }, personality: personality(),
  } as never);
  const metadata = (text: string) => ({
    writing: {
      audit: { id: "a1", inputHash: "h1", verdict: "pass", personality: { ...personality(), currentSourceHash: "b".repeat(64), statusAtAudit: "bound" } },
      approval: { state: "approved", at: 10, by: "user", auditId: "a1" }, units: buildWritingUnits([text]), targetId: x, personality: personality(),
    },
  });
  const sendItem = (contentItemId: string) => tool("send_content_to_agent", { contentItemId, targetId: x });

  async function failedWriting() {
    const { id: variantId } = upsertVariant({ launchId: upsertLaunch({ name: "Launch" }).id, variantType: "post", body: "Hello", metadata: metadata("Hello") } as never);
    const { id: itemId } = createContentItem({
      body: "Hello", contentType: "post", platformTarget: "x", status: "approved", origin: "authored", direction: "outbound", platformData: content("Hello", variantId),
    });
    db.update(variants).set({ contentItemId: itemId }).where(eq(variants.id, variantId)).run();
    const first = String((await sendItem(itemId)).jobId);
    await fails(first);
    const approve = (text: string) => {
      db.update(variants).set({ body: text, metadata: JSON.stringify(metadata(text)) }).where(eq(variants.id, variantId)).run();
      updateContentItem(itemId, { status: "approved", body: text, platformData: content(text, variantId) });
    };
    return { itemId, first, approve };
  }

  it.each(["Rewritten", "Hello"])("isn't sent by Retry when the report comes while the Personality is read: %s", async (text) => {
    const { itemId, first, approve } = await failedWriting();
    approve(text);
    const second = String((await sendItem(itemId)).jobId);
    await fails(second);
    approve(text);
    messages = 0;
    duringPersonality = () => publishes(first);
    expect(await retryPublishJob({ jobId: second })).toMatchObject({ success: false, errorCode: "retry_published" });
    expect(messages).toBe(0);
    expect(jobsOf(itemId)).toHaveLength(2);
    expect(statusOf(itemId)).toBe(text === "Hello" ? "published" : "approved");
  });

  it("makes no job and gives the reason when its text is blank once the Personality is read", async () => {
    const { itemId, first, approve } = await failedWriting();
    approve("Hello");
    messages = 0;
    duringPersonality = async () => approve("  ");
    await expect(sendItem(itemId)).rejects.toThrow("text is required for original publish jobs");
    expect(jobsOf(itemId).map(({ id }) => id)).toEqual([first]);
    expect(messages).toBe(0);
  });

  /** No agent takes the next attempt, and this happens before the post has its approval back. */
  async function sendWhile(itemId: string, change: () => Promise<unknown>) {
    agentTakesJob = false;
    duringMessage = async () => { duringPersonality = change; };
    await sendItem(itemId).catch(() => null);
    agentTakesJob = true;
    expect(duringPersonality).toBeNull();
  }
  const noPersonality = async () => { throw new Error("No Personality"); };

  it("gets its approval back when no agent took it, and is a draft when the Personality can't be read", async () => {
    const { itemId, approve } = await failedWriting();
    approve("Hello");
    await sendWhile(itemId, async () => {});
    expect(statusOf(itemId)).toBe("approved");
    await sendWhile(itemId, noPersonality);
    expect(statusOf(itemId)).toBe("draft");
  });

  it.each([["is read", async () => {}], ["can't be read", noPersonality]])("stays published when the report comes before that and the Personality %s", async (_name, then) => {
    const { itemId, first, approve } = await failedWriting();
    approve("Hello");
    await sendWhile(itemId, async () => {
      await publishes(first);
      await then();
    });
    expect(statusOf(itemId)).toBe("published");
  });

  it("gets its approval back, too, when the report was for another profile", async () => {
    const { itemId, first, approve } = await failedWriting();
    db.update(publishJobs).set({ targets: JSON.stringify([{ platform: "linkedin", targetId: linkedin, status: "failed" }]) }).where(eq(publishJobs.id, first)).run();
    approve("Hello");
    await sendWhile(itemId, () => publishes(first, "123", "linkedin"));
    expect(targetOf(first).status).toBe("published");
    expect(statusOf(itemId)).toBe("approved");
  });
});

describe("the field alreadyPublished in the answer of a send (#832)", () => {
  it("names the recorded post", async () => {
    const { itemId, first } = await failedAttempt();
    await publishes(first);
    updateContentItem(itemId, { status: "draft" });
    messages = 0;
    expect(await send(itemId)).toMatchObject({
      success: true, status: "queued",
      alreadyPublished: [{ platform: "x", targetId: x, platformPostId: "123", platformUrl: urlOf("123"), jobId: first }],
    });
    expect(messages).toBe(1);
    expect(statusOf(itemId)).toBe("queued");
  });

  it("belongs to a job that doesn't take the post ID that another job has reported", async () => {
    const { itemId, first } = await failedAttempt();
    await publishes(first);
    updateContentItem(itemId, { status: "draft" });
    const { jobId, alreadyPublished } = await send(itemId);
    expect(alreadyPublished).toHaveLength(1);
    expect(await publishes(String(jobId))).toMatchObject({ error: expect.stringContaining("already reported it") });
    expect(targetOf(String(jobId)).status).toBe("pending");
  });

  it("is left out for another profile, and without a report", async () => {
    const { itemId, first } = await failedAttempt();
    updateContentItem(itemId, { status: "draft" });
    expect(await send(itemId)).not.toHaveProperty("alreadyPublished");
    await publishes(first);
    updateContentItem(itemId, { status: "draft" });
    expect(await send(itemId, { platforms: ["linkedin"] })).not.toHaveProperty("alreadyPublished");
  });
});
