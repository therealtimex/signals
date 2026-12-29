import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { POST as markFailed } from "@/app/api/content/publish-jobs/[id]/fail/route";
import { POST as invoke } from "@/app/api/agent-tools/invoke/route";
import { POST as uploadMultipart } from "@/app/api/media/route";
import { createWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { buildProfilePublishTemplateConfig } from "@/lib/workflows/profile-publish";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contentItems, publishJobs, variants } from "@/lib/db/schema";
import { createContentItem, getContentItem } from "@/lib/db/queries/content";
import { getPublishJobById } from "@/lib/db/queries/publish-jobs";
import { updateContact } from "@/lib/db/queries/contacts";
import { upsertLaunch } from "@/lib/db/queries/launches";
import {
  ensureBrowserConnection,
  registerPlatformTarget,
} from "@/lib/db/queries/platform-targets";
import { upsertVariant } from "@/lib/db/queries/variants";
import { handleCompletePublish, handleGetPublishJob, handleUpdatePublishJob } from "@/lib/agent-tools/publish-handlers";
import { sendContentToAgent } from "@/lib/publish/send-to-agent";
import { NO_TERMINAL_AGENT_MESSAGE } from "@/lib/rtx/runtime-sessions";
import terminalDispatchRequired from "@/lib/rtx/host-fixtures/send-message-terminal-dispatch-required.json";
import { buildWritingUnits, mergeContentWriting } from "@/lib/writing/content-writing";
import { resetCoreTables } from "@/test/db";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import {
  createPersonalityWritingFixture,
  unbindPersonalityBinding,
} from "@/test/personality-writing-fixture";

const env: NodeJS.ProcessEnv = {
  ...process.env,
  RTX_APP_ID: "app-test",
  RTX_API_BASE_URL: "http://127.0.0.1:3001",
  SIGNALS_RTX_WORKSPACE_SLUG: "signals",
};

let storageDir = "";

function fakeRtxFetch(
  dispatch = "success",
  beforeDispatch?: () => Promise<void> | void,
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/cli/get-workspace/signals") && init?.method === "GET") {
      return new Response(JSON.stringify({
        workspace: { slug: "signals", id: "workspace-test-id" },
      }), { status: 200 });
    }
    if (url.endsWith("/cli/create-thread/signals") && init?.method === "POST") {
      return new Response(JSON.stringify({ thread: { slug: "publish-thread" } }), {
        status: 200,
      });
    }
    if (url.endsWith("/cli/send-message/signals/publish-thread") && init?.method === "POST") {
      await beforeDispatch?.();
      if (dispatch === "failure") {
        return Response.json(terminalDispatchRequired, { status: 409 });
      }
      if (dispatch === "unknown") {
        return Response.json(
          { success: false, code: "SEND_MESSAGE_OUTCOME_UNKNOWN", status: "delivery_unknown", error: "not confirmed" },
          { status: 409 },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          terminalDispatchAccepted: true,
          descriptor: { id: "runtime-1" },
          workspaceSlug: "signals",
          threadSlug: "publish-thread",
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
  }) as unknown as typeof fetch;
}

function createApprovedWritingItem(input?: {
  itemUnits?: string[];
  variantUnits?: string[];
  approvalState?: string;
  materializationHash?: string;
}) {
  const connection = ensureBrowserConnection({ sessionName: "writing-send-tests" });
  const target = registerPlatformTarget({
    connectionId: connection.id,
    platform: "x",
    kind: "account",
    name: "Approved target",
    handle: "@approved",
    capabilities: ["publish"],
    source: "test",
  });
  const launch = upsertLaunch({ name: "Writing launch" });
  const variantUnits = buildWritingUnits(input?.variantUnits ?? ["A", "B", "C"]);
  const variant = upsertVariant({
    launchId: launch.id,
    variantType: "thread",
    metadata: {
      writing: {
        audit: { id: "audit-1", inputHash: "hash-1", verdict: "pass" },
        approval: {
          state: input?.approvalState ?? "approved",
          at: 10,
          by: "user",
          auditId: "audit-1",
        },
        units: variantUnits,
        targetId: target.id,
      },
    },
  });
  const itemUnits = buildWritingUnits(input?.itemUnits ?? ["A", "B", "C"]);
  const item = createContentItem({
    title: "Thread",
    body: itemUnits.texts[0],
    contentType: "thread",
    platformTarget: "x",
    status: "approved",
    origin: "authored",
    direction: "outbound",
    aiGenerated: true,
    platformData: mergeContentWriting({}, {
      schemaVersion: 1,
      surface: "x/thread",
      capability: { publish: "direct" },
      units: itemUnits,
      variantId: variant.id,
      targetId: target.id,
      materialization: {
        auditId: "audit-1",
        inputHash: input?.materializationHash ?? "hash-1",
        approvalAt: 10,
        approvalBy: "user",
      },
    }),
  });
  return Object.assign(item, { approvedTargetId: target.id });
}

describe("send-to-agent writing gates", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetCoreTables();
    resetPersonalityStore();
    storageDir = mkdtempSync(join(tmpdir(), "signals-writing-send-tests-"));
    env.STORAGE_DIR = storageDir;
  });

  afterEach(() => {
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("rejects bare agent drafts and draft-only surfaces before provisioning", async () => {
    const draft = createContentItem({
      body: "Draft",
      contentType: "post",
      platformTarget: "x",
      status: "draft",
      platformData: mergeContentWriting({}, {
        schemaVersion: 1,
        surface: "x/post",
        capability: { publish: "direct" },
        units: buildWritingUnits(["Draft"]),
      }),
    });
    await expect(
      sendContentToAgent(
        { contentItemId: draft.id, platforms: ["x"], text: "bypass" },
        env,
        fakeRtxFetch(),
      ),
    ).resolves.toMatchObject({
      success: false,
      errorCode: "writing_approval_required",
    });

    const draftOnly = createContentItem({
      body: "Threads draft",
      contentType: "thread",
      platformTarget: "threads",
      status: "approved",
      platformData: mergeContentWriting({}, {
        schemaVersion: 1,
        surface: "threads/thread",
        capability: { publish: "draft_only" },
        units: buildWritingUnits(["A", "B"]),
      }),
    });
    const unsupported = await sendContentToAgent(
      {
        contentItemId: draftOnly.id,
        platforms: ["x"],
        text: "bypass",
      },
      env,
      fakeRtxFetch(),
    );
    expect(unsupported).toMatchObject({
      success: false,
      errorCode: "capability_unsupported",
    });
  });

  it("rejects revoked approval and every stale artifact mismatch", async () => {
    const revoked = createApprovedWritingItem({ approvalState: "revoked" });
    expect(
      await sendContentToAgent(
        { contentItemId: revoked.id, platforms: ["x"], text: "bypass" },
        env,
        fakeRtxFetch(),
      ),
    ).toMatchObject({ success: false, errorCode: "writing_approval_required" });

    const staleHash = createApprovedWritingItem({ materializationHash: "old-hash" });
    expect(
      await sendContentToAgent(
        { contentItemId: staleHash.id, platforms: ["x"], text: "bypass" },
        env,
        fakeRtxFetch(),
      ),
    ).toMatchObject({ success: false, errorCode: "writing_artifact_stale" });

    const staleUnits = createApprovedWritingItem({ itemUnits: ["changed"] });
    expect(
      await sendContentToAgent(
        { contentItemId: staleUnits.id, platforms: ["x"], text: "bypass" },
        env,
        fakeRtxFetch(),
      ),
    ).toMatchObject({ success: false, errorCode: "writing_artifact_stale" });
  });

  it("fails closed when the writing marker is present but malformed", async () => {
    const malformed = createContentItem({
      body: "Stored body",
      contentType: "post",
      platformTarget: "x",
      status: "approved",
      platformData: JSON.stringify({ writing: {} }),
    });

    await expect(
      sendContentToAgent(
        { contentItemId: malformed.id, platforms: ["x"], text: "caller bypass" },
        env,
        fakeRtxFetch(),
      ),
    ).resolves.toMatchObject({
      success: false,
      errorCode: "writing_artifact_stale",
    });
    expect(getContentItem(malformed.id)?.status).toBe("approved");
  });

  it("rejects omitted, substituted, and multiple acting targets", async () => {
    const item = createApprovedWritingItem();
    const connection = ensureBrowserConnection({ sessionName: "writing-send-tests" });
    const substituted = registerPlatformTarget({
      connectionId: connection.id,
      platform: "x",
      kind: "account",
      name: "Substituted target",
      handle: "@substituted",
      capabilities: ["publish"],
      source: "test",
    });

    for (const targets of [
      undefined,
      [{ targetId: substituted.id }],
      [{ targetId: item.approvedTargetId }, { targetId: substituted.id }],
    ]) {
      await expect(
        sendContentToAgent(
          { contentItemId: item.id, platforms: ["x"], targets, text: "bypass" },
          env,
          fakeRtxFetch(),
        ),
      ).resolves.toMatchObject({ success: false, errorCode: "invalid_target" });
    }
  });

  it("carries materialized writing media when send-to-agent omits mediaAssetIds", async () => {
    const item = createApprovedWritingItem();
    const platformData = mergeContentWriting(item.platformData, {
      media: { assetIds: ["writing-media-1", "writing-media-2"] },
    });
    db.update(contentItems)
      .set({ platformData })
      .where(eq(contentItems.id, item.id))
      .run();

    const result = await sendContentToAgent(
      {
        contentItemId: item.id,
        platforms: ["x"],
        targets: [{ targetId: item.approvedTargetId }],
        text: "ignored",
        kind: "original",
        signalsBaseUrl: "http://127.0.0.1:3000",
      },
      env,
      fakeRtxFetch(),
    );
    expect(result).toMatchObject({
      success: true,
      payload: {
        text: "A",
        threadTexts: ["B", "C"],
        mediaAssetIds: ["writing-media-1", "writing-media-2"],
      },
    });
  });

  it("ignores caller text and carries persisted X thread units through the job API", async () => {
    const item = createApprovedWritingItem();
    const result = await sendContentToAgent(
      {
        contentItemId: item.id,
        platforms: ["x"],
        targets: [{ targetId: item.approvedTargetId }],
        text: "EVIL",
        threadTexts: ["EVIL2"],
        kind: "original",
        signalsBaseUrl: "http://127.0.0.1:3000",
      },
      env,
      fakeRtxFetch(),
    );
    expect(result).toMatchObject({
      success: true,
      payload: { text: "A", threadTexts: ["B", "C"], platforms: ["x"] },
    });
    if (!result.success) throw new Error(result.error);
    const job = getPublishJobById(result.jobId)!;
    expect(job.payloadParsed).toMatchObject({ text: "A", threadTexts: ["B", "C"] });
    expect(getContentItem(item.id)?.status).toBe("queued");
    await expect(handleGetPublishJob({ jobId: result.jobId })).resolves.toMatchObject({
      payload: { text: "A", threadTexts: ["B", "C"] },
    });
  });

  it("restores approved writing state when terminal dispatch fails", async () => {
    const item = createApprovedWritingItem();
    const result = await sendContentToAgent(
      {
        contentItemId: item.id,
        platforms: ["x"],
        targets: [{ targetId: item.approvedTargetId }],
        text: "ignored",
      },
      env,
      fakeRtxFetch("failure"),
    );
    expect(result).toMatchObject({
      success: false,
      errorCode: "terminal_dispatch_required",
      error: NO_TERMINAL_AGENT_MESSAGE,
    });
    expect(getContentItem(item.id)?.status).toBe("approved");
    expect(db.select().from(publishJobs).where(eq(publishJobs.contentItemId, item.id)).get()).toMatchObject({
      status: "failed",
      error: NO_TERMINAL_AGENT_MESSAGE,
    });
  });

  it("keeps queued bound rows and job payload byte-identical after Personality unbind", async () => {
    const fixture = await createPersonalityWritingFixture(storageDir);
    const result = await sendContentToAgent({
      contentItemId: fixture.contentItemId,
      platforms: ["x"],
      targets: [{ targetId: fixture.target.id }],
      text: "ignored",
    }, env, fakeRtxFetch());
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    const before = {
      variant: db.select().from(variants).where(eq(variants.id, fixture.variantId)).get(),
      item: db.select().from(contentItems).where(eq(contentItems.id, fixture.contentItemId)).get(),
      job: getPublishJobById(result.jobId),
    };

    await unbindPersonalityBinding(fixture.workspace, fixture.dependencies);

    expect({
      variant: db.select().from(variants).where(eq(variants.id, fixture.variantId)).get(),
      item: db.select().from(contentItems).where(eq(contentItems.id, fixture.contentItemId)).get(),
      job: getPublishJobById(result.jobId),
    }).toEqual(before);
    expect(before.item?.status).toBe("queued");
    expect(before.job?.payloadParsed).toMatchObject({
      text: "Personality-bound publish proof.",
      platforms: ["x"],
    });
  });

  it("drafts and revokes bound rows when source drifts before dispatch failure restore", async () => {
    const fixture = await createPersonalityWritingFixture(storageDir);
    const result = await sendContentToAgent({
      contentItemId: fixture.contentItemId,
      platforms: ["x"],
      targets: [{ targetId: fixture.target.id }],
      text: "ignored",
    }, env, fakeRtxFetch("failure", () => {
      updateContact(fixture.self.id, { name: "Changed after queue" });
    }));
    expect(result).toMatchObject({
      success: false,
      errorCode: "terminal_dispatch_required",
    });
    const item = getContentItem(fixture.contentItemId);
    const variant = db.select().from(variants).where(eq(variants.id, fixture.variantId)).get()!;
    const writing = JSON.parse(variant.metadata ?? "{}").writing;
    const job = db.select().from(publishJobs).where(eq(publishJobs.contentItemId, item!.id)).get()!;
    expect(item?.status).toBe("draft");
    expect(variant.status).toBe("draft");
    expect(writing.approval).toMatchObject({
      state: "revoked",
      revokedReason: "personality_source_stale",
    });
    expect(job).toMatchObject({ status: "failed", errorCode: "terminal_dispatch_required" });
    expect(JSON.parse(job.payload)).toMatchObject({
      text: "Personality-bound publish proof.",
      platforms: ["x"],
    });
  });

  it("returns dispatch failure and never reports approved when both restore transactions fail", async () => {
    const fixture = await createPersonalityWritingFixture(storageDir);
    const queuedVariant = db.select().from(variants).where(eq(variants.id, fixture.variantId)).get()!;
    const result = await sendContentToAgent({
      contentItemId: fixture.contentItemId,
      platforms: ["x"],
      targets: [{ targetId: fixture.target.id }],
      text: "ignored",
    }, env, fakeRtxFetch("failure", () => {
      vi.spyOn(db, "transaction").mockImplementation((() => {
        throw new Error("injected restoration transaction failure");
      }) as typeof db.transaction);
    }));
    expect(result).toMatchObject({
      success: false,
      errorCode: "terminal_dispatch_required",
    });
    const item = getContentItem(fixture.contentItemId);
    const variant = db.select().from(variants).where(eq(variants.id, fixture.variantId)).get()!;
    const job = db.select().from(publishJobs).where(eq(publishJobs.contentItemId, item!.id)).get()!;
    expect(item?.status).toBe("failed");
    expect(item?.status).not.toBe("approved");
    expect(variant.metadata).toBe(queuedVariant.metadata);
    expect(job).toMatchObject({ status: "failed", errorCode: "terminal_dispatch_required" });
    expect(JSON.parse(job.payload)).toMatchObject({
      text: "Personality-bound publish proof.",
      platforms: ["x"],
    });
  });

  describe("when RealTimeX doesn't know whether the agent got the job (#823)", () => {
    const jobOf = (contentItemId: string) =>
      db.select().from(publishJobs).where(eq(publishJobs.contentItemId, contentItemId)).get()!;

    async function sendWithReport(report?: (jobId: string) => Promise<unknown>, platforms: ("x" | "linkedin")[] = ["x"]) {
      const item = createContentItem({ body: "Hello", contentType: "post", platformTarget: "x", status: "approved" });
      const result = await sendContentToAgent(
        { contentItemId: item.id, platforms, text: "Hello" },
        env,
        fakeRtxFetch("unknown", async () => { await report?.(jobOf(item.id).id); }),
      );
      return { result, itemId: item.id, job: getPublishJobById(jobOf(item.id).id)! };
    }

    it("keeps the agent's report that the post is out", async () => {
      const { result, itemId, job } = await sendWithReport((jobId) => handleCompletePublish({
        jobId, platform: "x", success: true, handle: "@me", platformPostId: "99", platformUrl: "https://x.com/me/status/99",
      }));
      expect(result).toMatchObject({ success: true, jobId: job.id, rtxThreadSlug: "publish-thread" });
      expect(job).toMatchObject({ status: "completed", error: null, targetsParsed: [{ status: "published" }] });
      expect(getContentItem(itemId)?.status).toBe("published");
    });

    it("keeps a job that the agent is posting, which can be marked failed after the usual time", async () => {
      const { result, itemId, job } = await sendWithReport((jobId) =>
        handleUpdatePublishJob({ jobId, platform: "x", status: "publishing" }));
      expect(result).toMatchObject({ success: true, jobId: job.id });
      expect(job).toMatchObject({ status: "publishing", error: null, rtxThreadSlug: "publish-thread" });
      expect(getContentItem(itemId)?.status).toBe("publishing");

      const press = () => markFailed(new Request("http://127.0.0.1/fail", { method: "POST" }), { params: Promise.resolve({ id: job.id }) });
      expect((await press()).status).toBe(400);
      db.update(publishJobs).set({ updatedAt: 100 }).where(eq(publishJobs.id, job.id)).run();
      expect((await press()).status).toBe(200);
      expect(getPublishJobById(job.id)?.status).toBe("failed");
      expect(getContentItem(itemId)?.status).toBe("failed");
    });

    it("keeps the reason of an agent that has failed already", async () => {
      const { result, itemId, job } = await sendWithReport((jobId) =>
        handleCompletePublish({ jobId, platform: "x", success: false, error: "Signed out", errorCode: "session_expired" }));
      expect(result).toMatchObject({ success: true, jobId: job.id });
      expect(job).toMatchObject({ status: "failed", errorCode: null, targetsParsed: [{ status: "failed", errorCode: "session_expired" }] });
      expect(getContentItem(itemId)?.status).toBe("failed");
    });

    it("keeps a report on one of two platforms", async () => {
      const { result, itemId, job } = await sendWithReport(
        (jobId) => handleUpdatePublishJob({ jobId, platform: "x", status: "publishing" }), ["x", "linkedin"]);
      expect(result).toMatchObject({ success: true, jobId: job.id });
      expect(job).toMatchObject({ status: "publishing", targetsParsed: [{ status: "publishing" }, { status: "pending" }] });
      expect(getContentItem(itemId)?.status).toBe("publishing");
    });

    it("counts the job as failed when no agent has reported", async () => {
      const { result, itemId, job } = await sendWithReport();
      expect(result).toMatchObject({ success: false, errorCode: "launch_failed", httpStatus: 502 });
      expect(job).toMatchObject({ status: "failed", errorCode: "launch_failed", targetsParsed: [{ status: "pending" }] });
      expect(getContentItem(itemId)?.status).toBe("draft");
    });
  });

  it("sends no message and fails the job when the agent's brief can't be written", async () => {
    // A file stands where the folder of the workspaces would be.
    writeFileSync(join(storageDir, "working-data"), "");
    const item = createContentItem({ body: "Hello", contentType: "post", platformTarget: "x", status: "approved" });
    const rtx = fakeRtxFetch();
    const result = await sendContentToAgent({ contentItemId: item.id, platforms: ["x"], text: "Hello" }, env, rtx);
    // The thread is there: the brief is the step that failed.
    const calls = vi.mocked(rtx).mock.calls.map(([url]) => String(url));
    expect(calls.at(-1)).toContain("/create-thread/");
    expect(calls.filter((url) => url.includes("/send-message/"))).toEqual([]);
    expect(result).toMatchObject({ success: false, errorCode: "launch_failed" });
    expect(db.select().from(publishJobs).where(eq(publishJobs.contentItemId, item.id)).get()).toMatchObject({
      status: "failed",
      errorCode: "launch_failed",
    });
    expect(getContentItem(item.id)?.status).toBe("draft");
  });

  it("preserves legacy caller text and restores legacy failures to draft", async () => {
    const legacy = createContentItem({
      body: "Stored",
      contentType: "post",
      platformTarget: "x",
      status: "failed",
      title: "Legacy",
    });
    const success = await sendContentToAgent(
      { contentItemId: legacy.id, platforms: ["x"], text: "Caller text" },
      env,
      fakeRtxFetch(),
    );
    expect(success).toMatchObject({ success: true, payload: { text: "Caller text" } });

    const failing = createContentItem({
      body: "Stored",
      contentType: "post",
      platformTarget: "x",
      status: "approved",
      title: "Legacy failure",
    });
    const failure = await sendContentToAgent(
      { contentItemId: failing.id, platforms: ["x"], text: "Caller text" },
      env,
      fakeRtxFetch("failure"),
    );
    expect(failure.success).toBe(false);
    expect(getContentItem(failing.id)?.status).toBe("draft");

    const nonThread = createContentItem({
      body: "Stored",
      contentType: "post",
      platformTarget: "x",
      status: "draft",
    });
    expect(
      await sendContentToAgent(
        {
          contentItemId: nonThread.id,
          platforms: ["x"],
          text: "Caller text",
          threadTexts: ["B"],
        },
        env,
        fakeRtxFetch(),
      ),
    ).toMatchObject({ success: false, errorCode: "invalid_request" });
  });
});

describe("Profile Publishing B4 and B9 through agent-tools (#659)", () => {
  let targetId: string;
  let workflowRunId: string;

  beforeEach(() => {
    resetCoreTables();
    storageDir = mkdtempSync(join(tmpdir(), "signals-profile-publish-"));
    vi.stubEnv("STORAGE_DIR", storageDir);
    vi.stubEnv("RTX_APP_ID", env.RTX_APP_ID);
    vi.stubEnv("RTX_API_BASE_URL", env.RTX_API_BASE_URL);
    vi.stubEnv("SIGNALS_RTX_WORKSPACE_SLUG", "signals");
    vi.stubGlobal("fetch", fakeRtxFetch());
    const connection = ensureBrowserConnection({ sessionName: "profile-publishing" });
    targetId = registerPlatformTarget({
      connectionId: connection.id, platform: "x", kind: "account", name: "Profile",
      handle: "@profile", capabilities: ["publish"], source: "test",
    }).id;
    workflowRunId = createWorkflowRun({
      workflowType: "agent", status: "running", trigger: "template",
      config: JSON.stringify({ ...buildProfilePublishTemplateConfig(), targetIds: [targetId] }),
    }).id;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(storageDir, { recursive: true, force: true });
  });

  async function tool(name: string, input: object, status = 200) {
    const response = await invoke(new NextRequest("http://localhost:4545/api/agent-tools/invoke", {
      method: "POST",
      headers: { host: "localhost:4545", "content-type": "application/json" },
      body: JSON.stringify({ tool: name, input }),
    }));
    const json = await response.json();
    expect(response.status, JSON.stringify(json)).toBe(status);
    return response.ok ? json.result : json;
  }

  function draft(body = "Hello") {
    return tool("create_publish_draft", { workflowRunId, targetId, contentType: "post", body });
  }

  it.each(["original", "repost", "quote"])("queues one %s job for the selected profile", async (kind) => {
    const body = kind === "repost" ? "" : "My commentary";
    const { contentItemId } = await draft(body);
    const item = getContentItem(contentItemId)!;
    expect(item).toMatchObject({ body, origin: "authored", direction: "outbound", status: "draft" });
    expect(JSON.parse(item.platformData!)).toEqual({ workflowRunId, targetId });
    const source = kind === "original" ? {} : { kind, sourcePostId: "123" };
    const { jobId } = await tool("send_content_to_agent", { contentItemId, targetId, ...source });
    expect(db.select().from(publishJobs).all()).toHaveLength(1);
    expect(getPublishJobById(jobId)).toMatchObject({
      contentItemId, status: "queued", targetsParsed: [{ targetId, platform: "x" }],
      payloadParsed: { kind, text: body, ...source },
    });
  });

  const upload = {
    filename: "chart.png", platformTarget: "x", mimeType: "image/png",
    dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  };

  it("makes the uploaded bytes and ordered X continuation available to the publishing agent", async () => {
    const { mediaAssetId } = await tool("upload_publish_media", upload);
    const { contentItemId } = await tool("create_publish_draft", {
      workflowRunId, targetId, contentType: "thread", body: "Hook", threadTexts: ["Part two"],
    });
    const { jobId } = await tool("send_content_to_agent", {
      contentItemId, targetId, mediaAssetIds: [mediaAssetId],
    });
    const { payload } = await tool("get_publish_job", { jobId });
    expect(payload).toMatchObject({
      text: "Hook", threadTexts: ["Part two"], media: [{ assetId: mediaAssetId, mimeType: "image/png" }],
    });
    expect(readFileSync(payload.media[0].path).toString("base64")).toBe(upload.dataBase64);
    const brief = join(storageDir, "working-data", "signals", "publish-jobs", jobId, "brief.md");
    expect(readFileSync(brief, "utf8")).toContain("http://localhost:4545/api/agent-tools/invoke");
  });

  it("rejects incomplete threads, continuations on posts and threads outside X", async () => {
    const thread = { workflowRunId, targetId, contentType: "thread", body: "Hook" };
    await tool("create_publish_draft", thread, 400);
    await tool("create_publish_draft", { ...thread, threadTexts: [" "] }, 400);
    await tool("create_publish_draft", { ...thread, contentType: "post", threadTexts: ["Next"] }, 400);
    const linkedin = registerPlatformTarget({
      connectionId: ensureBrowserConnection({ sessionName: "profile-publishing" }).id,
      platform: "linkedin", kind: "account", name: "LinkedIn",
      handle: "@example", capabilities: ["publish"], source: "test",
    });
    updateWorkflowRun(workflowRunId, {
      config: JSON.stringify({ ...buildProfilePublishTemplateConfig(), targetIds: [linkedin.id] }),
    });
    await tool("create_publish_draft", { ...thread, targetId: linkedin.id, threadTexts: ["Next"] }, 400);
    expect(db.select().from(contentItems).all()).toHaveLength(0);
  });

  it("keeps multipart attachments local and refuses them for public posts", async () => {
    const form = new FormData();
    form.set("file", new File([Buffer.from(upload.dataBase64, "base64")], upload.filename, {
      type: upload.mimeType,
    }));
    form.set("context", "attachment");
    const response = await uploadMultipart(new NextRequest("http://localhost:4545/api/media", {
      method: "POST", body: form,
    }));
    expect(response.status).toBe(201);
    const asset = await response.json();
    expect(asset).toMatchObject({ scope: "local_only", width: 1, height: 1 });
    const { contentItemId } = await draft();
    await tool("send_content_to_agent", { contentItemId, targetId, mediaAssetIds: [asset.id] }, 400);
    expect(db.select().from(publishJobs).all()).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["original", "repost", "quote"])("retains the writing gate for %s", async (kind) => {
    const { contentItemId } = await tool("create_content_draft", {
      idempotencyKey: "writing", platform: "x", targetId, contentType: "post", body: "Unapproved",
    });
    const error = await tool("send_content_to_agent", {
      contentItemId, targetId, kind, sourcePostId: "123",
    }, kind === "original" ? 409 : 400);
    expect(error.details.errorCode).toBe(kind === "original" ? "writing_approval_required" : "invalid_request");
    expect(db.select().from(publishJobs).all()).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects invalid uploads, missing assets, target substitution and stale runs before dispatch", async () => {
    await tool("upload_publish_media", { ...upload, dataBase64: "!broken" }, 400);
    await tool("upload_publish_media", { ...upload, filename: "chart.html" }, 400);
    await tool("upload_publish_media", { ...upload, mimeType: "text/plain" }, 400);
    const { contentItemId } = await draft();
    await tool("send_content_to_agent", { contentItemId, targetId, mediaAssetIds: ["missing"] }, 400);
    await tool("send_content_to_agent", { contentItemId, targetId: "other" }, 400);
    updateWorkflowRun(workflowRunId, { status: "completed" });
    await tool("send_content_to_agent", { contentItemId, targetId }, 400);
    expect(db.select().from(publishJobs).all()).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("respects the Dev instance guard", async () => {
    vi.stubEnv("SIGNALS_INSTANCE", "dev");
    const { contentItemId } = await draft();
    const error = await tool("send_content_to_agent", { contentItemId, targetId }, 403);
    expect(error.code).toBe("DEV_INSTANCE_GUARD");
    expect(db.select().from(publishJobs).all()).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("send-to-agent Dev instance guard (ADR-541-5)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetCoreTables();
    resetPersonalityStore();
    storageDir = mkdtempSync(join(tmpdir(), "signals-dev-guard-send-tests-"));
    env.STORAGE_DIR = storageDir;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(storageDir, { recursive: true, force: true });
  });

  function sendableItem() {
    return createContentItem({
      body: "Stored",
      contentType: "post",
      platformTarget: "x",
      status: "approved",
      title: "Dev guard",
    });
  }

  it("refuses publish.dispatch on a dev instance before any row, status change or RTX call", async () => {
    const item = sendableItem();
    const fetchImpl = fakeRtxFetch();

    await expect(
      sendContentToAgent(
        { contentItemId: item.id, platforms: ["x"], text: "Caller text" },
        { ...env, SIGNALS_INSTANCE: "dev" },
        fetchImpl,
      ),
    ).rejects.toMatchObject({ code: "DEV_INSTANCE_GUARD", effect: "publish.dispatch" });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(db.select().from(publishJobs).all()).toHaveLength(0);
    expect(getContentItem(item.id)?.status).toBe("approved");
  });

  it("refuses when only the process is a dev instance", async () => {
    vi.stubEnv("SIGNALS_INSTANCE", "dev");
    const item = sendableItem();
    const fetchImpl = fakeRtxFetch();

    await expect(
      sendContentToAgent(
        { contentItemId: item.id, platforms: ["x"], text: "Caller text" },
        { ...env, SIGNALS_INSTANCE: undefined },
        fetchImpl,
      ),
    ).rejects.toMatchObject({ code: "DEV_INSTANCE_GUARD" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(db.select().from(publishJobs).all()).toHaveLength(0);
  });

  it("queues the same send on a canonical instance", async () => {
    const item = sendableItem();
    const fetchImpl = fakeRtxFetch();

    const result = await sendContentToAgent(
      { contentItemId: item.id, platforms: ["x"], text: "Caller text" },
      env,
      fetchImpl,
    );

    expect(result).toMatchObject({ success: true, status: "queued" });
    expect(fetchImpl).toHaveBeenCalled();
    expect(db.select().from(publishJobs).all()).toHaveLength(1);
  });
});
