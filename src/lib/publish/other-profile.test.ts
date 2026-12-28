// @vitest-environment node
// A report on an attempt, after the post was approved or edited for something else (#832). The routes, the tools and
// the database are real; RealTimeX is a stand-in and nothing leaves the process.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as sendRoute } from "@/app/api/content/send-to-agent/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContentItem, getContentItem, updateContentItem } from "@/lib/db/queries/content";
import { getLaunchById } from "@/lib/db/queries/launches";
import { getPublishJobById, listPublishJobsForContentItem } from "@/lib/db/queries/publish-jobs";
import { getVariantById } from "@/lib/db/queries/variants";
import { browserConnections, platformTargets } from "@/lib/db/schema";
import { saveComposeDraft } from "@/lib/publish/save-compose-draft";
import * as completionThread from "@/lib/rtx/publish-completion-thread";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import { buildWritingUnits } from "@/lib/writing/content-writing";
import { resetCoreTables } from "@/test/db";

type Entry = Record<string, unknown>;
const TEXT = "Signals keeps claims grounded.";
const NEW_TEXT = "Revised grounded copy.";
let storageDir = "";
let agentTakesJob = true;

async function world(input: RequestInfo | URL): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("/get-workspace/")) return Response.json({ workspace: { slug: "signals", id: "ws" } });
  if (url.includes("/create-thread/")) return Response.json({ thread: { slug: "t" } });
  if (url.includes("/send-message/")) {
    return agentTakesJob
      ? Response.json({ success: true, terminalDispatchAccepted: true, descriptor: { id: "run" }, workspaceSlug: "signals", threadSlug: "t" })
      : Response.json({ success: false, error: "No" }, { status: 503 });
  }
  return Response.json({ error: `Unexpected request: ${url}` }, { status: 500 });
}

beforeEach(() => {
  resetCoreTables();
  vi.restoreAllMocks();
  agentTakesJob = true;
  storageDir = mkdtempSync(join(tmpdir(), "signals-other-profile-"));
  const env = { STORAGE_DIR: storageDir, RTX_APP_ID: "app-test", RTX_API_BASE_URL: "http://127.0.0.1:3001", SIGNALS_RTX_WORKSPACE_SLUG: "signals" };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.stubGlobal("fetch", vi.fn(world));
  vi.spyOn(resourceTeardown, "finalizeChatLinkedTerminalSession").mockResolvedValue({
    browserSessionTeardown: { stopped: [], failed: [] }, terminalSessionTeardown: { scheduled: true, sessionId: null },
  });
  vi.spyOn(completionThread, "postPublishCompletionThreadMessage").mockResolvedValue({ posted: true });
  db.insert(browserConnections).values({ id: "c1", sessionName: "other-profile", kind: "dedicated", status: "active" }).run();
  for (const [id, platform] of [["x1", "x"], ["x2", "x"], ["li", "linkedin"]] as const) {
    db.insert(platformTargets).values({
      id, connectionId: "c1", platform, kind: "profile", name: id, handle: `@${id}`, capabilities: "[]", status: "active",
    }).run();
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(storageDir, { recursive: true, force: true });
});

const tool = (name: string, input: object) => invokeAgentTool(name, input) as Promise<Entry>;
const publishes = (jobId: string, { platform = "x", handle = "@x1", postId = "123" } = {}) => tool("complete_publish", {
  jobId, platform, success: true, handle, platformPostId: postId, platformUrl: `https://x.com/i/status/${postId}`,
});
const fails = (jobId: string) =>
  tool("complete_publish", { jobId, platform: "x", success: false, error: "The page didn't load", errorCode: "timeout" });
const statusOf = (itemId: string) => getContentItem(itemId)?.status;

describe("a writing item that was approved again after its attempt (#832)", () => {
  const approval = { by: "user", evidence: { kind: "api", caller: "test" } };
  const send = (contentItemId: string, targetId: string) => tool("send_content_to_agent", { contentItemId, targetId });

  async function launch(): Promise<string> {
    const source = { id: "src_source1", kind: "note", text: TEXT, enteredAt: 10, sensitivity: { level: "public", reason: "public_default" } };
    const { id } = await tool("upsert_launch", {
      name: "Launch",
      metadata: {
        writing: {
          schemaVersion: 1, goal: "likes", surfaces: [{ platform: "x", surface: "x/post", targetId: "x1" }], sources: [source],
          spine: {
            schemaVersion: 1, id: "spn_spine01", launchId: "p", goal: "likes", audience: { nicheIds: [] }, sources: [source],
            claims: [{ id: "clm_claim01", kind: "fact", text: TEXT, sourceId: "src_source1", verbatimRequired: false, sensitivity: "public", includeInOutput: true }],
            message: { core: TEXT, supporting: [], proofClaimIds: ["clm_claim01"] }, extractedBy: { at: 10 }, hash: "h",
          },
          voiceProfile: null, voicePrecedence: "voice_first", approvalPolicy: "explicit",
          runs: [{ workflowRunId: "run-1", mode: "draft", startedAt: 10 }],
        },
      },
    });
    return String(id);
  }

  function draft(launchId: string, body: string, targetId: string) {
    const { spine } = JSON.parse(getLaunchById(launchId)!.metadata ?? "{}").writing;
    const versions = { overlay: { id: "overlay:x", version: 1 }, core: { version: 1 } };
    return {
      launchId,
      generationMetadata: {
        schemaVersion: 1, kind: "signals-writing", mode: "draft", model: "m", skill: { name: "signals-writing", version: "1" },
        agent: { workflowRunId: "run-1" }, requestHash: `r-${body}`, generatedAt: 20,
      },
      metadata: {
        writing: {
          schemaVersion: 1, platform: "x", surface: "x/post", targetId, goal: "likes", formulaId: "x/post/test@1", ...versions,
          voiceProfile: null, voicePrecedence: "voice_first", spine: { id: spine.id, hash: spine.hash },
          units: buildWritingUnits([body]), claimMap: [{ claimId: "clm_claim01", present: true, unit: 0 }],
          audit: {
            schemaVersion: 1, auditedAt: 20, auditor: { kind: "agent", skillVersion: "1" }, ...versions, verdict: "pass", findings: [],
            claims: { total: 1, preserved: 1, altered: [], missing: [], invented: [], privateIncluded: [] },
            hard: { units: 1, chars: [body.length], limit: 280, hashtags: 0, links: 0, mediaCount: 0 },
            voice: { status: "none", skipped: [] }, heuristics: { applied: [], conflicts: [], skippedForVoice: [] },
          },
          lineage: { sourceIds: ["src_source1"] },
        },
      },
    };
  }

  /** An item that is approved and sent to x1. `approve` approves it again, through the same variant. */
  async function sent() {
    const launchId = await launch();
    const variantId = String((await tool("upsert_variant", draft(launchId, TEXT, "x1"))).id);
    const itemId = String((await tool("materialize_variant", { variantId, approval })).contentItemId);
    await send(itemId, "x1").catch((error: Error) => { if (agentTakesJob) throw error; });
    const first = listPublishJobsForContentItem(itemId)[0].id;
    const approve = async (body: string, targetId: string) => {
      await tool("upsert_variant", { id: variantId, ...draft(launchId, body, targetId) });
      expect(await tool("materialize_variant", { variantId, approval })).toMatchObject({ contentItemId: itemId });
      expect(statusOf(itemId)).toBe("approved");
    };
    return { itemId, variantId, first, approve };
  }

  it("keeps its approval for another profile, and is sent there", async () => {
    const { itemId, variantId, first, approve } = await sent();
    await fails(first);
    await approve(TEXT, "x2");
    expect(await publishes(first)).toMatchObject({ status: "completed" });
    expect(statusOf(itemId)).toBe("approved");
    expect(getVariantById(variantId)?.status).not.toBe("published");
    const { jobId } = await send(itemId, "x2");
    await publishes(String(jobId), { handle: "@x2", postId: "456" });
    expect(statusOf(itemId)).toBe("published");
    expect(getVariantById(variantId)?.status).toBe("published");
  });

  it("is published when the reported profile was merged into the approved one", async () => {
    const { itemId, variantId, first, approve } = await sent();
    await fails(first);
    await approve(TEXT, "x2");
    db.update(platformTargets).set({ status: "merged", mergedIntoTargetId: "x2" }).where(eq(platformTargets.id, "x1")).run();
    await publishes(first);
    expect(statusOf(itemId)).toBe("published");
    expect(getVariantById(variantId)?.status).toBe("published");
  });

  it("is published when it is meant for the same profile with the same text", async () => {
    const { itemId, first, approve } = await sent();
    await fails(first);
    await approve(TEXT, "x1");
    await publishes(first);
    expect(statusOf(itemId)).toBe("published");
  });

  it.each([["an older text", NEW_TEXT, "approved"], ["the same text", TEXT, "published"]])(
    "is approved for a profile whose recorded post has %s", async (_name, text, expected) => {
      const { itemId, variantId, first, approve } = await sent();
      await fails(first);
      await approve(text, "x2");
      const second = String((await send(itemId, "x2")).jobId);
      await fails(second);
      await approve(text, "x1");
      await publishes(first);
      expect(statusOf(itemId)).toBe("approved");
      await publishes(second, { handle: "@x2", postId: "456" });
      expect(statusOf(itemId)).toBe(expected);
      expect(getVariantById(variantId)?.status === "published").toBe(expected === "published");
      if (expected === "approved") expect(await send(itemId, "x1")).toMatchObject({ success: true });
    });

  it.each([["another text", NEW_TEXT, "x1"], ["another profile", TEXT, "x2"]])(
    "keeps its approval for %s when an attempt that RealTimeX hadn't confirmed reports a failure",
    async (_name, body, targetId) => {
      agentTakesJob = false;
      const { itemId, first, approve } = await sent();
      agentTakesJob = true;
      await approve(body, targetId);
      expect(await fails(first)).toMatchObject({ status: "failed" });
      expect(statusOf(itemId)).toBe("approved");
      expect(await send(itemId, targetId)).toMatchObject({ success: true });
    });
});

describe("a post that was changed in the editor after its attempt (#832)", () => {
  async function send(contentItemId: string, platforms: string[], text = "Hello"): Promise<Entry> {
    const answer = await sendRoute(new Request("http://127.0.0.1:4555/api/content/send-to-agent", {
      method: "POST", body: JSON.stringify({ contentItemId, platforms, text }),
    }));
    return answer.json();
  }
  const edit = (draftId: string, platforms: ("x" | "linkedin")[], body = "Hello") => saveComposeDraft({ draftId, body, platforms });

  async function sent(isTaken: boolean) {
    const { id: itemId } = createContentItem({
      body: "Hello", contentType: "post", platformTarget: "x", status: "draft", origin: "authored", direction: "outbound",
    });
    agentTakesJob = isTaken;
    await send(itemId, ["x"]);
    agentTakesJob = true;
    return { itemId, first: listPublishJobsForContentItem(itemId)[0].id };
  }

  it("stays a draft when it is for another platform now, and can be edited and sent", async () => {
    const { itemId, first } = await sent(true);
    await fails(first);
    edit(itemId, ["linkedin"]);
    expect(await publishes(first)).toMatchObject({ status: "completed" });
    expect(statusOf(itemId)).toBe("draft");
    expect(edit(itemId, ["linkedin"])).toMatchObject({ success: true });
    expect(await send(itemId, ["linkedin"])).toMatchObject({ success: true });
  });

  const LINKEDIN = { platform: "linkedin", handle: "@li", postId: "456" };
  /** X and then LinkedIn were tried, and both attempts failed. The second one had this text. */
  async function twoFailed(text = "Hello") {
    const { itemId, first } = await sent(true);
    await fails(first);
    edit(itemId, ["linkedin"], text);
    const second = String((await send(itemId, ["linkedin"], text)).jobId);
    await tool("complete_publish", { jobId: second, platform: "linkedin", success: false, error: "The page didn't load", errorCode: "timeout" });
    return { itemId, first, second };
  }

  it.each([["had failed", true], ["wasn't confirmed by RealTimeX", false]])(
    "is published when a platform was added, but the one of the attempt that %s is wanted, too", async (_name, isTaken) => {
      const { itemId, first } = await sent(isTaken);
      if (isTaken) await fails(first);
      edit(itemId, ["x", "linkedin"]);
      await publishes(first);
      expect(statusOf(itemId)).toBe("published");
      expect(await send(itemId, ["x", "linkedin"])).toMatchObject({ success: false });
      expect(listPublishJobsForContentItem(itemId)).toHaveLength(1);
    });

  it.each([["the last attempt first", true], ["the last attempt second", false]])(
    "is published when both platforms have their post, %s", async (_name, isLastFirst) => {
      const { itemId, first, second } = await twoFailed();
      edit(itemId, ["x", "linkedin"]);
      if (isLastFirst) await publishes(second, LINKEDIN);
      await publishes(first);
      if (!isLastFirst) await publishes(second, LINKEDIN);
      expect(statusOf(itemId)).toBe("published");
    });

  it.each([["the same text", "Hello", "published"], ["an older text", "New", "draft"]])(
    "is for X only, and the post on X has %s", async (_name, text, expected) => {
      const { itemId, first, second } = await twoFailed(text);
      edit(itemId, ["x"], text);
      await publishes(first);
      expect(statusOf(itemId)).toBe("draft");
      await publishes(second, LINKEDIN);
      expect(statusOf(itemId)).toBe(expected);
      if (expected === "published") return;
      expect(edit(itemId, ["x"], text)).toMatchObject({ success: true });
      expect(await send(itemId, ["x"], text)).toMatchObject({ success: true });
    });

  it("stays a draft for X when only the attempt for LinkedIn is reported", async () => {
    const { itemId, second } = await twoFailed();
    edit(itemId, ["x"]);
    await publishes(second, LINKEDIN);
    expect(statusOf(itemId)).toBe("draft");
  });

  it("is published when it names no platform", async () => {
    const { itemId, first } = await sent(false);
    updateContentItem(itemId, { platformTarget: null });
    await publishes(first);
    expect(statusOf(itemId)).toBe("published");
  });

  it("is published when its text is on one of its two platforms", async () => {
    const { itemId, first, second } = await twoFailed("New");
    edit(itemId, ["x", "linkedin"], "New");
    await publishes(first);
    expect(statusOf(itemId)).toBe("draft");
    await publishes(second, LINKEDIN);
    expect(statusOf(itemId)).toBe("published");
  });

  it.each([["another platform", ["linkedin"], "Hello"], ["another text", ["x"], "Edited"]] as const)(
    "stays a draft for %s when two attempts had failed and the first one is reported",
    async (_name, platforms, body) => {
      const { itemId, first } = await sent(true);
      await fails(first);
      await fails(String((await send(itemId, ["x"])).jobId));
      edit(itemId, [...platforms], body);
      expect(await publishes(first)).toMatchObject({ status: "completed" });
      expect(getContentItem(itemId)).toMatchObject({ status: "draft", body });
    });

  it("is published when it had failed and nobody works on it, also when it names only another platform", async () => {
    const { itemId, first } = await sent(true);
    updateContentItem(itemId, { platformTarget: "linkedin" });
    await fails(first);
    expect(statusOf(itemId)).toBe("failed");
    await publishes(first);
    expect(statusOf(itemId)).toBe("published");
  });

  it("stays as it was edited when an attempt that RealTimeX hadn't confirmed reports a failure", async () => {
    const { itemId, first } = await sent(false);
    edit(itemId, ["x"], "Edited");
    await fails(first);
    expect(getPublishJobById(first)?.status).toBe("failed");
    expect(getContentItem(itemId)).toMatchObject({ status: "draft", body: "Edited" });
  });

  it("is failed after such a report when nothing was changed", async () => {
    const { itemId, first } = await sent(false);
    await fails(first);
    expect(statusOf(itemId)).toBe("failed");
  });
});
