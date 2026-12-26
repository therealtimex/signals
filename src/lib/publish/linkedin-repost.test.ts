// #563: the publish job of a LinkedIn repost with own words, from the approved item to the reported result.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { getContentItem, updateContentItem } from "@/lib/db/queries/content";
import { getLaunchById } from "@/lib/db/queries/launches";
import { applyPublishJobTargets, getPublishJobById, listPublishJobsForContentItem, markStalePublishJobFailed } from "@/lib/db/queries/publish-jobs";
import { browserConnections, browserSessionLeases, contentPosts, platformTargets, publishJobs } from "@/lib/db/schema";
import { acquireSessionLease, releaseSessionLease } from "@/lib/leases/session-lease";
import { validatePublishJobPayload } from "@/lib/publish/payload";
import { sendContentToAgent, type SendToAgentInput } from "@/lib/publish/send-to-agent";
import { formatPublishCompletionThreadMessage } from "@/lib/rtx/publish-completion-thread";
import * as completionThread from "@/lib/rtx/publish-completion-thread";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import { buildPublishAgentInitialMessage } from "@/lib/rtx/runtime-sessions";
import { buildWritingUnits } from "@/lib/writing/content-writing";
import { resetCoreTables } from "@/test/db";

type Entry = Record<string, unknown>;
const POST_ID = "7300000000000000001";
const NEW_ID = "7400000000000000001";
const ADDRESS = `https://www.linkedin.com/feed/update/urn:li:activity:${POST_ID}/`;
const NEW_ADDRESS = `https://www.linkedin.com/feed/update/urn:li:share:${NEW_ID}/`;
const OWN_WORDS = "This is what we saw last week, too.";
const SOURCE_POST = { author: "Alex Example", opening: "Most teams measure the wrong thing" };
const YES = { by: "user", at: 100, evidence: { kind: "thread_message", workspaceSlug: "w", threadSlug: "t", note: "approve" } };
const ADAPTER = { adapter: "linkedin-quote" };

let storageDir = "";
let env: NodeJS.ProcessEnv;

/** An approved repost, and the item it became. */
async function approvedItem(isPrivate = false): Promise<string> {
  const sources = [{
    id: "src_repost1", kind: "url", url: ADDRESS, title: "A post", retrievedAt: 5, excerpt: `${SOURCE_POST.opening}, says the post.`,
    sensitivity: isPrivate ? { level: "private", reason: "user_marked" } : { level: "public", reason: "public_default" },
  }];
  const { id: launchId } = await invokeAgentTool("upsert_launch", {
    name: "Reposts",
    metadata: { writing: {
      schemaVersion: 1, goal: "replies", surfaces: [{ platform: "linkedin", surface: "linkedin/quote", targetId: "target-1" }], sources,
      spine: {
        schemaVersion: 1, id: "spn_repost1", launchId: "placeholder", goal: "replies", audience: { nicheIds: [] }, sources, claims: [],
        message: { core: "We saw the same.", supporting: [], proofClaimIds: [] }, extractedBy: { at: 10 }, hash: "replaced",
      },
      voiceProfile: null, voicePrecedence: "voice_first", approvalPolicy: "explicit", runs: [{ workflowRunId: "run-1", mode: "draft", startedAt: 10 }],
    } },
  }) as { id: string };
  const { spine } = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing;
  const { id: variantId } = await invokeAgentTool("upsert_variant", {
    launchId, body: OWN_WORDS,
    generationMetadata: {
      schemaVersion: 1, kind: "signals-writing", mode: "draft", model: "m", skill: { name: "signals-writing", version: "1.0.0" },
      agent: { workflowRunId: "run-1" }, requestHash: "request-1", generatedAt: 20,
    },
    metadata: { writing: {
      schemaVersion: 1, platform: "linkedin", surface: "linkedin/quote", targetId: "target-1", goal: "replies",
      formulaId: "linkedin/quote/own-view@1", overlay: { id: "overlay:linkedin", version: 1 }, core: { version: 1 },
      voiceProfile: null, voicePrecedence: "voice_first", spine: { id: spine.id, hash: spine.hash }, units: buildWritingUnits([OWN_WORDS]), claimMap: [],
      audit: {
        schemaVersion: 1, auditedAt: 20, auditor: { kind: "agent", skillVersion: "1.0.0" }, overlay: { id: "overlay:linkedin", version: 1 },
        core: { version: 1 }, verdict: "pass", findings: [],
        claims: { total: 0, preserved: 0, altered: [], missing: [], invented: [], privateIncluded: [] },
        hard: { units: 1, chars: [OWN_WORDS.length], limit: 3000, hashtags: 0, links: 0, mediaCount: 0 },
        voice: { status: "none", skipped: [] }, heuristics: { applied: [], conflicts: [], skippedForVoice: [] },
      },
      lineage: { sourceIds: ["src_repost1"] }, repostOf: { sourceId: "src_repost1", ...SOURCE_POST },
    } },
  }) as { id: string };
  return approve(variantId);
}
const approve = async (variantId: string) => {
  const { contentItemId, nextAction } = await invokeAgentTool("materialize_variant", { variantId, approval: YES }) as { contentItemId: string; nextAction: string };
  expect(nextAction).toBe("publish");
  return contentItemId;
};
/** Approves the same draft again, as somebody who wants another try would. */
const approveAgain = (contentItemId: string) =>
  approve(JSON.parse(getContentItem(contentItemId)!.platformData!).writing.variantId);

const rtxFetch = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("/get-workspace/")) return Response.json({ workspace: { slug: "signals", id: "workspace-1" } });
  if (url.includes("/create-thread/")) return Response.json({ thread: { slug: "publish-thread" } });
  return Response.json({ success: true, terminalDispatchAccepted: true, descriptor: { id: "runtime-1" }, workspaceSlug: "signals", threadSlug: "publish-thread" });
}) as unknown as typeof fetch;

const send = (contentItemId: string, over: Partial<SendToAgentInput> = {}) =>
  sendContentToAgent({ contentItemId, platforms: [], targets: [{ targetId: "target-1" }], text: "", ...over }, env, rtxFetch);
async function queued(): Promise<{ contentItemId: string; jobId: string }> {
  const contentItemId = await approvedItem();
  const result = await send(contentItemId);
  if (!result.success) throw new Error(result.error);
  return { contentItemId, jobId: result.jobId };
}
const lease = (over: Entry = {}) => acquireSessionLease("connection-1", { holder: "agent", targetId: "target-1", intent: "publish", ...over }).leaseId;
const start = (jobId: string, over: Entry = {}) =>
  invokeAgentTool("update_publish_job", { jobId, status: "publishing", targetId: "target-1", ...over }) as Promise<Entry>;
const complete = (jobId: string, over: Entry) =>
  invokeAgentTool("complete_publish", { jobId, platform: "linkedin", targetId: "target-1", ...over }) as Promise<Entry>;
const SUCCESS = { success: true, handle: "/in/sam-sample", platformPostId: NEW_ID, platformUrl: NEW_ADDRESS };
const UNCERTAIN = { success: false, error: "LinkedIn showed no link to it", errorCode: "verify_uncertain" };
const statusOf = (contentItemId: string) => getContentItem(contentItemId)!.status;

beforeEach(() => {
  resetCoreTables();
  storageDir = mkdtempSync(join(tmpdir(), "repost-job-"));
  env = { ...process.env, RTX_APP_ID: "app-test", RTX_API_BASE_URL: "http://127.0.0.1:3001", SIGNALS_RTX_WORKSPACE_SLUG: "signals", STORAGE_DIR: storageDir };
  vi.spyOn(resourceTeardown, "finalizeChatLinkedTerminalSession").mockResolvedValue({
    browserSessionTeardown: { stopped: [], failed: [] }, terminalSessionTeardown: { scheduled: true, sessionId: null },
  });
  vi.spyOn(completionThread, "postPublishCompletionThreadMessage").mockResolvedValue({ posted: true });
  db.insert(browserConnections).values([
    { id: "connection-1", sessionName: "repost-test", kind: "dedicated", status: "active" },
    { id: "connection-2", sessionName: "other-test", kind: "dedicated", status: "active" },
  ]).run();
  db.insert(platformTargets).values([
    { id: "target-1", connectionId: "connection-1", platform: "linkedin", kind: "profile", name: "Sam Sample", handle: "/in/sam-sample", capabilities: '["publish"]', status: "active" },
    { id: "target-2", connectionId: "connection-2", platform: "linkedin", kind: "profile", name: "Kim Other", handle: "/in/kim-other", capabilities: '["publish"]', status: "active" },
  ]).run();
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(storageDir, { recursive: true, force: true });
});

describe("sending an approved LinkedIn repost (#563)", () => {
  it("takes the kind and the post from the approved item", async () => {
    const { contentItemId, jobId } = await queued();
    const job = getPublishJobById(jobId)!;
    expect(job.payloadParsed).toMatchObject({ kind: "quote", text: OWN_WORDS, platforms: ["linkedin"], mediaAssetIds: [], sourcePostUrl: ADDRESS, sourcePost: SOURCE_POST });
    expect(job.targetsParsed).toMatchObject([{ targetId: "target-1", sessionName: "repost-test", status: "pending" }]);
    expect(statusOf(contentItemId)).toBe("queued");
    const brief = readdirSync(storageDir, { recursive: true, encoding: "utf8" }).find((file) => file.endsWith("brief.md"))!;
    for (const part of [SOURCE_POST.author, SOURCE_POST.opening, ADDRESS]) expect(readFileSync(join(storageDir, brief), "utf8")).toContain(part);
    expect(await invokeAgentTool("get_publish_job", { jobId })).toMatchObject({ payload: { kind: "quote", sourcePostUrl: ADDRESS, sourcePost: SOURCE_POST } });
  });

  it("takes what fits the approval and refuses everything else", async () => {
    const contentItemId = await approvedItem();
    for (const over of [
      { kind: "original" as const }, { kind: "repost" as const }, { mediaAssetIds: ["asset-1"] },
      { sourcePostUrl: ADDRESS.replace(POST_ID, NEW_ID) }, { sourcePostUrl: "https://lnkd.in/x" }, { sourcePostId: NEW_ID },
    ]) expect(await send(contentItemId, over), JSON.stringify(over)).toMatchObject({ success: false, errorCode: "invalid_request" });
    expect(await send(contentItemId, { targets: [{ targetId: "target-2" }] })).toMatchObject({ success: false, errorCode: "invalid_target" });
    expect(listPublishJobsForContentItem(contentItemId)).toEqual([]);
    expect(await send(contentItemId, { kind: "quote", sourcePostUrl: `${ADDRESS}?utm=1`, sourcePostId: POST_ID, text: "Other words" }))
      .toMatchObject({ success: true, payload: { text: OWN_WORDS, sourcePostUrl: ADDRESS } });
  });

  it("gives no other way to a LinkedIn repost", () => {
    const input = { text: "Words", platforms: ["linkedin" as const], sourcePostUrl: ADDRESS };
    expect(validatePublishJobPayload({ ...input, kind: "quote" })).toMatchObject({ ok: false, errorCode: "invalid_request", error: expect.stringContaining("signals-writing") });
    expect(validatePublishJobPayload({ ...input, kind: "repost" })).toMatchObject({ ok: false, errorCode: "invalid_request" });
  });

  it("tells the publishing agent whose post it is, and the sender only what they may read", async () => {
    const seen = async (isPrivate: boolean) => {
      resetCoreTables();
      db.insert(browserConnections).values({ id: "connection-1", sessionName: "repost-test", kind: "dedicated", status: "active" }).run();
      db.insert(platformTargets).values({ id: "target-1", connectionId: "connection-1", platform: "linkedin", kind: "profile", name: "Sam Sample", handle: "/in/sam-sample", capabilities: '["publish"]', status: "active" }).run();
      const contentItemId = await approvedItem(isPrivate);
      vi.stubGlobal("fetch", rtxFetch);
      for (const key of ["RTX_APP_ID", "RTX_API_BASE_URL", "SIGNALS_RTX_WORKSPACE_SLUG", "STORAGE_DIR"]) vi.stubEnv(key, env[key]!);
      try {
        return await invokeAgentTool("send_content_to_agent", { contentItemId, targetId: "target-1" }) as { jobId: string; payload: Entry };
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }
    };
    expect((await seen(false)).payload).toMatchObject({ sourcePostUrl: ADDRESS, sourcePost: SOURCE_POST });
    const { jobId, payload } = await seen(true);
    expect(payload).toMatchObject({ kind: "quote", sourcePostRedacted: true });
    for (const word of [SOURCE_POST.author, SOURCE_POST.opening, POST_ID]) expect(JSON.stringify(payload)).not.toContain(word);
    expect(await invokeAgentTool("get_publish_job", { jobId })).toMatchObject({ payload: { sourcePost: SOURCE_POST } });
  });

  it("writes the post into the brief of a repost and nothing into any other", () => {
    const job = { jobId: "pj_1", contentItemId: "item-1", title: "T", platforms: ["linkedin"], signalsBaseUrl: "http://127.0.0.1:3010" };
    const brief = buildPublishAgentInitialMessage({ ...job, repostOf: { ...SOURCE_POST, url: ADDRESS } });
    for (const part of [SOURCE_POST.author, SOURCE_POST.opening, ADDRESS, "source_unavailable", "Never post the text without it", "Never run the script again"]) expect(brief).toContain(part);
    expect(buildPublishAgentInitialMessage({ ...job, repostOf: { author: "A", opening: "", url: ADDRESS } })).toContain("the post has no text");
    expect(buildPublishAgentInitialMessage(job)).not.toMatch(/repost with own words|source_unavailable|verify_uncertain/);
  });
});

describe("starting the job of a LinkedIn repost (#563)", () => {
  it("needs a skill that can do it, and says what to do", async () => {
    const { contentItemId, jobId } = await queued();
    expect(await start(jobId, { leaseId: lease() })).toMatchObject({ code: "PUBLISH_SKILL_OUTDATED", error: expect.stringContaining("Update the signals-publish skill of this workspace") });
    expect(getPublishJobById(jobId)!.status).toBe("queued");
    expect(statusOf(contentItemId)).toBe("queued");
  });

  it("needs the current lease of its own profile, to publish", async () => {
    const { jobId } = await queued();
    const released = lease();
    releaseSessionLease(released);
    const others = acquireSessionLease("connection-2", { holder: "agent", targetId: "target-2", intent: "publish" }).leaseId;
    for (const leaseId of [undefined, "lease_unknown", released, others]) {
      expect(await start(jobId, { ...ADAPTER, leaseId }), String(leaseId)).toMatchObject({ code: "LEASE_REQUIRED" });
    }
    const browsing = lease({ intent: "browse" });
    expect(await start(jobId, { ...ADAPTER, leaseId: browsing })).toMatchObject({ code: "LEASE_REQUIRED" });
    expect(getPublishJobById(jobId)!.status).toBe("queued");
    releaseSessionLease(browsing);
    const expired = lease();
    db.update(browserSessionLeases).set({ expiresAt: 1 }).where(eq(browserSessionLeases.leaseId, expired)).run();
    expect(await start(jobId, { ...ADAPTER, leaseId: expired })).toMatchObject({ code: "LEASE_REQUIRED" });
    expect(await start(jobId, { ...ADAPTER, leaseId: lease() })).toMatchObject({ status: "publishing" });
  });

  it("doesn't start a job that has ended", async () => {
    const { jobId } = await queued();
    db.update(publishJobs).set({ status: "failed" }).where(eq(publishJobs.id, jobId)).run();
    expect(await start(jobId, { ...ADAPTER, leaseId: lease() })).toMatchObject({ code: "PUBLISH_JOB_ENDED" });
    expect(getPublishJobById(jobId)!.targetsParsed[0].status).toBe("pending");
  });
});

describe("the result of a LinkedIn repost (#563)", () => {
  const started = async () => {
    const job = await queued();
    await start(job.jobId, { ...ADAPTER, leaseId: lease() });
    return job;
  };

  it("records the new post, never the reposted one or another site", async () => {
    const { contentItemId, jobId } = await started();
    for (const over of [
      { platformPostId: POST_ID, platformUrl: ADDRESS }, { platformUrl: undefined }, { platformPostId: "7400000000000000002" },
      { platformUrl: `https://example.com/feed/update/urn:li:share:${NEW_ID}/` }, { platformUrl: "https://www.linkedin.com/in/sam-sample/" },
    ]) expect(await complete(jobId, { ...SUCCESS, ...over }), JSON.stringify(over)).toMatchObject({ error: expect.stringContaining("Nothing was changed") });
    expect(db.select().from(contentPosts).all()).toEqual([]);
    expect(await complete(jobId, SUCCESS)).toMatchObject({ status: "completed" });
    expect(statusOf(contentItemId)).toBe("published");
    expect(db.select().from(contentPosts).all()).toMatchObject([{ contentItemId, platformPostId: NEW_ID, platformUrl: NEW_ADDRESS }]);
  });

  it("can be put right once when an uncertain repost is found", async () => {
    const { contentItemId, jobId } = await started();
    await complete(jobId, UNCERTAIN);
    expect(statusOf(contentItemId)).toBe("failed");
    expect(await complete(jobId, { ...SUCCESS, platformPostId: POST_ID, platformUrl: ADDRESS })).toMatchObject({ error: expect.stringContaining("reposted post") });
    expect(await complete(jobId, SUCCESS)).toMatchObject({ status: "completed" });
    expect(statusOf(contentItemId)).toBe("published");
    const [target] = getPublishJobById(jobId)!.targetsParsed;
    expect(target).toMatchObject({ status: "published", platformPostId: NEW_ID, earlierResult: { status: "failed", errorCode: "verify_uncertain", error: UNCERTAIN.error } });
    expect(target).not.toHaveProperty("errorCode");
    const other = { ...SUCCESS, platformPostId: "7400000000000000002", platformUrl: NEW_ADDRESS.replace(NEW_ID, "7400000000000000002") };
    expect(await complete(jobId, other)).toMatchObject({ error: expect.stringContaining("already terminal") });
    expect(db.select().from(contentPosts).all()).toHaveLength(1);
  });

  it("stays as it is for every other result and every other kind of job", async () => {
    const { jobId } = await started();
    await complete(jobId, { success: false, error: "gone", errorCode: "source_unavailable" });
    expect(await complete(jobId, SUCCESS)).toMatchObject({ error: expect.stringContaining("already terminal") });

    const { jobId: ordinary } = await (async () => { resetCoreTablesAndTargets(); return started(); })();
    await complete(ordinary, UNCERTAIN);
    const { payloadParsed } = getPublishJobById(ordinary)!;
    db.update(publishJobs).set({ payload: JSON.stringify({ ...payloadParsed, kind: "original" }) }).where(eq(publishJobs.id, ordinary)).run();
    expect(await complete(ordinary, SUCCESS)).toMatchObject({ error: expect.stringContaining("already terminal") });
  });

  it("says in the thread whose post it was, and calls an uncertain repost uncertain", async () => {
    const { jobId } = await started();
    await complete(jobId, UNCERTAIN);
    const message = formatPublishCompletionThreadMessage(getPublishJobById(jobId)!, "T");
    expect(message).toContain(`Repost of: ${SOURCE_POST.author} · ${ADDRESS}`);
    expect(message).toContain("not confirmed, it may be out");
  });

  function resetCoreTablesAndTargets() {
    resetCoreTables();
    db.insert(browserConnections).values({ id: "connection-1", sessionName: "repost-test", kind: "dedicated", status: "active" }).run();
    db.insert(platformTargets).values({ id: "target-1", connectionId: "connection-1", platform: "linkedin", kind: "profile", name: "Sam Sample", handle: "/in/sam-sample", capabilities: '["publish"]', status: "active" }).run();
  }
});

describe("no second LinkedIn repost of one item (#563)", () => {
  it.each([
    ["was uncertain", async (jobId: string) => { await complete(jobId, UNCERTAIN); }, "If the repost is there, report its link for that job"],
    ["ended with a code that says nothing", async (jobId: string) => { await complete(jobId, { success: false, errorCode: "unknown" }); }, "on LinkedIn first. If the repost isn't there, make a new draft"],
    ["ran out of time", async (jobId: string) => {
      db.update(publishJobs).set({ updatedAt: 1 }).where(eq(publishJobs.id, jobId)).run();
      markStalePublishJobFailed(jobId);
    }, "make a new draft"],
  ] as const)("refuses another try after a job that %s, also with a new approval", async (_name, end, advice) => {
    const { contentItemId, jobId } = await queued();
    await start(jobId, { ...ADAPTER, leaseId: lease() });
    await end(jobId);
    expect(statusOf(contentItemId)).toBe("failed");
    expect(await approveAgain(contentItemId)).toBe(contentItemId);
    expect(await send(contentItemId)).toMatchObject({ success: false, errorCode: "repost_may_be_out", httpStatus: 409, error: expect.stringContaining(advice) });
    expect(listPublishJobsForContentItem(contentItemId)).toHaveLength(1);
    expect(statusOf(contentItemId)).toBe("approved");
  });

  it("refuses it after a repost that is out, whatever the item says", async () => {
    const { contentItemId, jobId } = await queued();
    await start(jobId, { ...ADAPTER, leaseId: lease() });
    await complete(jobId, SUCCESS);
    updateContentItem(contentItemId, { status: "approved" });
    expect(await send(contentItemId)).toMatchObject({ success: false, errorCode: "repost_may_be_out" });
  });

  it.each(["session_expired", "captcha", "wrong_account", "source_unavailable"])("allows it after %s, when nothing was clicked", async (errorCode) => {
    const { contentItemId, jobId } = await queued();
    await start(jobId, { ...ADAPTER, leaseId: lease() });
    await complete(jobId, { success: false, errorCode });
    await approveAgain(contentItemId);
    expect(await send(contentItemId)).toMatchObject({ success: true });
  });

  it("allows it after a job that never started, and looks at every earlier job", async () => {
    const { contentItemId, jobId } = await queued();
    await complete(jobId, { success: false, errorCode: "unknown" });
    await approveAgain(contentItemId);
    const second = await send(contentItemId);
    if (!second.success) throw new Error(second.error);
    applyPublishJobTargets(jobId, getPublishJobById(jobId)!.targetsParsed.map((target) => ({ ...target, startedAt: 5 })), { driveItemStatus: false });
    await complete(second.jobId, { success: false, errorCode: "captcha" });
    await approveAgain(contentItemId);
    expect(await send(contentItemId)).toMatchObject({ success: false, errorCode: "repost_may_be_out" });
  });
});

describe("the publish skill (#563)", () => {
  it("names the ability that Signals asks for, and every result of a repost", () => {
    const skill = readFileSync(join(process.cwd(), ".claude/skills/signals-publish/SKILL.md"), "utf8");
    for (const part of ['adapter: "linkedin-quote"', "source_unavailable", "verify_uncertain", "PUBLISH_SKILL_OUTDATED"]) expect(skill).toContain(part);
  });
});
