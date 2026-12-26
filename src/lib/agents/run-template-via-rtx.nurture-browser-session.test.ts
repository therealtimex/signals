/**
 * #645: a Contact Relationship Nurture run uses the signed-in `signals-publish` browser session,
 * or stops with a clear "no signed-in session" result before it browses; a session an agent started
 * from the run's thread is stopped when the dispatch watchdog fails the run as lost.
 *
 * Before #645 a nurture dispatch named no browser session at all. A late-started agent created its
 * own isolated session (`nurture-27`), was not signed in, hit the LinkedIn sign-in wall, and that
 * session kept running until it was stopped by hand.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

const platformTargetMocks = vi.hoisted(() => ({
  prepareCurrentPlatformTarget: vi.fn(),
  releasePreparedPlatformTarget: vi.fn(),
}));
vi.mock("@/lib/platforms/platform-target-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platforms/platform-target-service")>();
  return { ...actual, ...platformTargetMocks };
});

import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { db } from "@/lib/db/client";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun, listWorkflowSteps } from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import { PlatformTargetError } from "@/lib/platforms/target-errors";
import liveOwnerList from "@/lib/rtx/host-fixtures/list-browser-sessions-owner.live.json";
import * as workflowCompletionThread from "@/lib/rtx/workflow-completion-thread";
import { releaseLostWorkflowDispatches } from "@/lib/rtx/workflow-run-terminal-watchdog";
import { buildContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { resetCoreTables } from "@/test/db";

type SendMode = "accept" | "unknown409";

function rtxStub() {
  const state = {
    mode: "accept" as SendMode,
    sends: 0,
    threads: 0,
    browserSessions: [] as Array<Record<string, unknown>>,
    stopped: [] as string[],
    unexpected: [] as string[],
  };
  const json = (payload: unknown, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  const impl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/health")) return json({ app: "signals", status: "ok" });
    if (url.endsWith("/cli/get-workspace/signals")) return json({ workspace: { slug: "signals" } });
    const get = url.match(/\/cli\/get-thread\/signals\/([^/?]+)$/);
    if (get) return json({ thread: { slug: decodeURIComponent(get[1]) } });
    if (url.endsWith("/cli/create-thread/signals")) {
      return json({ thread: { slug: `nurture-thread-${++state.threads}` } });
    }
    if (/\/cli\/send-message\/signals\/[^/?]+$/.test(url)) {
      state.sends += 1;
      if (state.mode === "unknown409") {
        return json(
          {
            success: false,
            status: "delivery_unknown",
            code: "SEND_MESSAGE_OUTCOME_UNKNOWN",
            error: "The receiving terminal did not confirm the message in time.",
          },
          409,
        );
      }
      return json({
        success: true,
        terminalDispatchAccepted: true,
        descriptor: { id: `cli-agent:session-${state.sends}` },
      });
    }
    if (url.includes("/cli/list-terminal-sessions")) return json({ success: true, sessions: [] });
    if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) return json({ success: true });
    if (url.includes("/cli/list-browser-sessions")) {
      return json({ success: true, sessions: state.browserSessions });
    }
    const stop = url.match(/\/cli\/stop-browser-session\/([^/?]+)$/);
    if (stop) {
      state.stopped.push(decodeURIComponent(stop[1]));
      return json({ success: true });
    }
    state.unexpected.push(url);
    return json({ error: `Unexpected request: ${url}` }, 500);
  }) as unknown as typeof fetch;
  return { state, impl };
}

const preparedLinkedIn = {
  targetId: "target-linkedin-owner",
  platform: "linkedin",
  kind: "profile",
  sessionName: "signals-publish",
  startUrl: "https://www.linkedin.com/in/session-owner",
  expectedHandle: "/in/session-owner",
  verified: true,
  verifiedHandle: "/in/session-owner",
  activation: { switched: false },
  lease: { leaseId: "lease-nurture-preflight", expiresAt: 1_800_000_000 },
};

/** Move a run, and its dispatch record, `minutes` into the past. */
function backdate(runId: string, minutes: number) {
  const shiftSec = minutes * 60;
  const run = getWorkflowRun(runId)!;
  const config = JSON.parse(run.config ?? "{}") as Record<string, unknown>;
  for (const value of Object.values(config)) {
    if (value && typeof value === "object" && "dispatch" in (value as object)) {
      const dispatch = (value as { dispatch: Record<string, unknown> }).dispatch;
      for (const key of ["startedAt", "settledAt"]) {
        if (typeof dispatch[key] === "number") dispatch[key] = (dispatch[key] as number) - shiftSec * 1000;
      }
    }
  }
  db.update(workflowRuns)
    .set({
      config: JSON.stringify(config),
      createdAt: run.createdAt - shiftSec,
      startedAt: (run.startedAt ?? run.createdAt) - shiftSec,
      updatedAt: run.updatedAt - shiftSec,
    })
    .where(eq(workflowRuns.id, runId))
    .run();
  db.run(`UPDATE workflow_steps SET created_at = created_at - ${shiftSec} WHERE workflow_run_id = '${runId}'`);
}

describe("a nurture run uses the signed-in signals-publish session or stops before browsing (#645)", () => {
  let storageDir = "";
  let env: NodeJS.ProcessEnv;
  let rtx: ReturnType<typeof rtxStub>;
  let nurtureTemplateId = "";

  beforeEach(() => {
    resetCoreTables();
    vi.restoreAllMocks();
    storageDir = mkdtempSync(join(tmpdir(), "signals-nurture-browser-"));
    env = {
      ...process.env,
      RTX_APP_ID: "nurture-browser-app",
      RTX_API_BASE_URL: "http://127.0.0.1:3996",
      STORAGE_DIR: storageDir,
    };
    rtx = rtxStub();
    nurtureTemplateId = createTemplate({
      name: "Contact Relationship Nurture",
      templateType: "nurture",
      status: "active",
      config: JSON.stringify(buildContactNurtureTemplateConfig()),
      isSystem: 1,
    }).id;
    platformTargetMocks.prepareCurrentPlatformTarget.mockReset().mockResolvedValue(preparedLinkedIn);
    platformTargetMocks.releasePreparedPlatformTarget.mockReset().mockReturnValue({ released: true });
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: false,
    });
  });

  afterEach(() => {
    rmSync(storageDir, { recursive: true, force: true });
  });

  async function dispatch(mode: SendMode = "accept") {
    rtx.state.mode = mode;
    return runTemplateViaRtx(
      {
        templateId: nurtureTemplateId,
        config: { targetPlatform: "linkedin", targetContactName: "Contact" },
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      env,
      rtx.impl,
    );
  }

  it("keeps the thread that the caller named, out of the brief, and never the one in a config (#553)", async () => {
    const start = (replyThread: { workspaceSlug?: string; threadSlug: string } | undefined) => runTemplateViaRtx(
      {
        templateId: nurtureTemplateId,
        config: {
          targetPlatform: "linkedin", targetContactName: "Contact",
          _replyThread: { workspaceSlug: "other", threadSlug: "from-config" },
        },
        replyThread,
        cannotWait: true,
        signalsBaseUrl: "http://127.0.0.1:3099",
      },
      env,
      rtx.impl,
    );
    const stored = (runId: string) => (JSON.parse(getWorkflowRun(runId)!.config!) as Record<string, unknown>)._replyThread;

    const used = await start({ threadSlug: "starting-thread" });
    expect(used).toMatchObject({ success: true, replyThread: { reportGoesTo: "reply_thread" } });
    expect(stored(used.workflowRunId!)).toEqual({ workspaceSlug: "signals", threadSlug: "starting-thread" });
    expect(briefOf(used.workflowRunId!)).not.toContain("starting-thread");

    const ignored = await start({ workspaceSlug: "other", threadSlug: "starting-thread" });
    expect(ignored).toMatchObject({ success: true, replyThread: { reportGoesTo: "run_thread", ignored: "other_workspace" } });
    expect(stored(ignored.workflowRunId!)).toBeUndefined();

    rtx.state.mode = "unknown409";
    const uncertain = await start(undefined);
    expect(uncertain).toMatchObject({ success: true, dispatchState: "uncertain", replyThread: { reportGoesTo: "run_thread" } });
    expect(stored(uncertain.workflowRunId!)).toBeUndefined();
  });

  function briefOf(runId: string): string {
    return readFileSync(join(storageDir, "working-data/signals/workflow-runs", runId, "brief.md"), "utf8");
  }

  it("fails with no_signed_in_session before any brief or hand-off when signals-publish is not signed in", async () => {
    platformTargetMocks.prepareCurrentPlatformTarget.mockRejectedValue(
      new PlatformTargetError("LOGIN_REQUIRED", "Login is required for linkedin in signals-publish", {
        sessionName: "signals-publish",
        platform: "linkedin",
      }),
    );

    const result = await dispatch();

    expect(result).toMatchObject({ success: false, errorCode: "no_signed_in_session", httpStatus: 409 });
    expect(result.success ? "" : result.error).toMatch(/no signed-in LinkedIn session/i);
    expect(rtx.state.sends).toBe(0);
    const runId = result.workflowRunId!;
    const run = getWorkflowRun(runId)!;
    expect(run.status).toBe("failed");
    expect(JSON.parse(run.result ?? "{}")).toMatchObject({ errorCode: "no_signed_in_session" });
    expect(() => briefOf(runId)).toThrow();
    expect(listWorkflowSteps(runId).map((step) => step.tool)).toContain("platform_target_preflight");
    expect(platformTargetMocks.prepareCurrentPlatformTarget).toHaveBeenCalledOnce();
    expect(platformTargetMocks.prepareCurrentPlatformTarget).toHaveBeenCalledWith(
      expect.objectContaining({ platform: "linkedin", intent: "browse" }),
      env,
      rtx.impl,
    );
  });

  it("names the verified signals-publish session in the brief, forbids a new session, and releases the lease at once", async () => {
    const result = await dispatch();

    expect(result).toMatchObject({ success: true });
    const brief = briefOf(result.workflowRunId!);
    expect(brief).toContain("use only the RealTimeX Browser session `signals-publish`");
    expect(brief).toContain("/in/session-owner");
    expect(brief).toContain("Never run `create-browser-session`");
    expect(brief).toContain('"no_signed_in_session"');
    // Verify, then release: the run never holds the shared session through the approval wait.
    expect(platformTargetMocks.prepareCurrentPlatformTarget).toHaveBeenCalledOnce();
    expect(platformTargetMocks.releasePreparedPlatformTarget).toHaveBeenCalledWith("lease-nurture-preflight");
    // Released before the hand-off: the agent never receives a run while Signals holds the session.
    const releasedAt = platformTargetMocks.releasePreparedPlatformTarget.mock.invocationCallOrder[0]!;
    const fetchCalls = vi.mocked(rtx.impl).mock;
    const handOffAt = fetchCalls.invocationCallOrder[
      fetchCalls.calls.findIndex(([input]) => /\/cli\/send-message\//.test(String(input)))
    ]!;
    expect(handOffAt).toBeGreaterThan(0);
    expect(releasedAt).toBeLessThan(handOffAt);
    expect(rtx.state.unexpected).toEqual([]);
  });

  it("stops only the sessions agents created from the run's thread when the watchdog fails it as dispatch_lost", async () => {
    const result = await dispatch("unknown409");
    expect(result).toMatchObject({ success: true, dispatchState: "uncertain" });
    const runId = result.workflowRunId!;
    const config = JSON.parse(getWorkflowRun(runId)!.config ?? "{}") as Record<string, unknown>;
    const own = { workspaceSlug: config.rtxWorkspaceSlug, threadSlug: config.rtxThreadSlug };
    expect(own.threadSlug).toBeTruthy();

    // The live capture's rows, all running, plus the session this run's agent made for itself.
    rtx.state.browserSessions = [
      ...structuredClone(liveOwnerList.sessions).map((entry) => ({ ...entry, running: true })),
      { sessionName: "nurture-27", status: "running", running: true, owner: { kind: "agent", ...own, live: "active" } },
    ];
    backdate(runId, 20);

    const sweep = await releaseLostWorkflowDispatches(env, rtx.impl);

    expect(sweep.released).toContain(runId);
    expect(JSON.parse(getWorkflowRun(runId)!.result ?? "{}")).toMatchObject({ errorCode: "dispatch_lost" });
    // Another thread's running session and signals-publish are kept.
    expect(rtx.state.stopped).toEqual(["nurture-27"]);
  });

  it("leaves an accepted nurture run to the terminal-run timeout: the dispatch watchdog never fails it as lost", async () => {
    const result = await dispatch("accept");
    expect(result).toMatchObject({ success: true });
    const runId = result.workflowRunId!;
    expect(result).not.toHaveProperty("dispatchState");
    rtx.state.browserSessions = [
      { sessionName: "nurture-27", status: "running", running: true, owner: { kind: "agent", live: "active" } },
    ];
    backdate(runId, 20);

    const sweep = await releaseLostWorkflowDispatches(env, rtx.impl);

    // Only runs whose hand-off RealTimeX could not confirm are dispatch_lost candidates.
    expect(sweep.released).not.toContain(runId);
    expect(sweep.skipped.map((entry) => entry.runId)).not.toContain(runId);
    expect(getWorkflowRun(runId)!.status).toBe("running");
    expect(rtx.state.stopped).toEqual([]);
  });

  it("finds the run's thread in the dispatch lifecycle routing when the top-level slugs are absent", async () => {
    const result = await dispatch("unknown409");
    const runId = result.workflowRunId!;
    const config = JSON.parse(getWorkflowRun(runId)!.config ?? "{}") as Record<string, unknown>;
    const own = { workspaceSlug: config.rtxWorkspaceSlug, threadSlug: config.rtxThreadSlug };
    expect(own.threadSlug).toBeTruthy();
    const { rtxWorkspaceSlug: _workspace, rtxThreadSlug: _thread, ...routedOnly } = config;
    expect(JSON.stringify(routedOnly)).toContain(String(own.threadSlug));
    db.update(workflowRuns).set({ config: JSON.stringify(routedOnly) }).where(eq(workflowRuns.id, runId)).run();
    rtx.state.browserSessions = [
      { sessionName: "nurture-27", status: "running", running: true, owner: { kind: "agent", ...own, live: "active" } },
    ];
    backdate(runId, 20);

    const sweep = await releaseLostWorkflowDispatches(env, rtx.impl);

    expect(sweep.released).toContain(runId);
    expect(rtx.state.stopped).toEqual(["nurture-27"]);
  });

  it("skips the lost-run stop entirely when the RealTimeX base is off-host (rule 8 addendum 1)", async () => {
    const result = await dispatch("unknown409");
    const runId = result.workflowRunId!;
    const config = JSON.parse(getWorkflowRun(runId)!.config ?? "{}") as Record<string, unknown>;
    rtx.state.browserSessions = [
      {
        sessionName: "nurture-27",
        status: "running",
        running: true,
        owner: { kind: "agent", workspaceSlug: config.rtxWorkspaceSlug, threadSlug: config.rtxThreadSlug, live: "active" },
      },
    ];
    backdate(runId, 20);
    const offHost = { ...env, RTX_API_BASE_URL: "http://10.20.30.40:3996" };
    vi.mocked(rtx.impl).mockClear();

    await releaseLostWorkflowDispatches(offHost, rtx.impl);

    const browserCalls = vi
      .mocked(rtx.impl)
      .mock.calls.map(([input]) => String(input))
      .filter((url) => /browser-session/.test(url));
    expect(browserCalls).toEqual([]);
    expect(rtx.state.stopped).toEqual([]);
  });

  it("passes nurtureBrowserTarget through unchanged for a template that is not nurture", async () => {
    const templateId = createTemplate({
      name: "Generic agent template",
      templateType: "enrichment",
      status: "active",
      config: JSON.stringify({ prompt: "Do the thing." }),
    }).id;
    const callerValue = { sessionName: "caller-session", note: "a generic template's own key" };

    const result = await runTemplateViaRtx(
      { templateId, config: { nurtureBrowserTarget: callerValue }, signalsBaseUrl: "http://127.0.0.1:3099" },
      env,
      rtx.impl,
    );

    const runConfig = JSON.parse(getWorkflowRun(result.workflowRunId!)!.config ?? "{}") as Record<string, unknown>;
    expect(runConfig.nurtureBrowserTarget).toEqual(callerValue);
    expect(platformTargetMocks.prepareCurrentPlatformTarget).not.toHaveBeenCalled();
  });
});
