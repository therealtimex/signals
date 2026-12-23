import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCompleteWorkflowRun, handleDispatchFollowOnWorkflow } from "@/lib/agent-tools/handlers";
import { handleCompletePublish } from "@/lib/agent-tools/publish-handlers";
import * as runTemplateViaRtxModule from "@/lib/agents/run-template-via-rtx";
import { db } from "@/lib/db/client";
import { browserConnections } from "@/lib/db/schema";
import { createContentItem } from "@/lib/db/queries/content";
import { ensureBrowserConnection } from "@/lib/db/queries/platform-targets";
import { createPublishJob } from "@/lib/db/queries/publish-jobs";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import * as orchestratorCompletionThread from "@/lib/rtx/orchestrator-completion-thread";
import * as orchestratorThread from "@/lib/rtx/orchestrator-thread";
import * as publishCompletionThread from "@/lib/rtx/publish-completion-thread";
import * as workflowCompletionThread from "@/lib/rtx/workflow-completion-thread";
import {
  beginWorkflowTerminalDispatch,
  readWorkflowTerminalLifecycle,
  RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
  settleWorkflowTerminalDispatch,
  writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import { releaseTimedOutWorkflowTerminalRun } from "@/lib/rtx/workflow-run-terminal-watchdog";
import { requestWorkflowOrchestratorTerminalCleanup } from "@/lib/rtx/workflow-terminal-reconciler";
import {
  runWorkflowTerminalMaintenancePass,
  stopWorkflowTerminalCleanupReconciler,
} from "@/lib/rtx/workflow-terminal-reconciler-runner";
import * as workflowEvents from "@/lib/webhooks/workflow-events";
import { resetCoreTables } from "@/test/db";

const WORKSPACE = "f3a8c2e1-0000-4000-8000-000000000001";
const OWN_THREAD = "run-thread";
const LIVE_THREAD = "live-run-thread";
const ENDED_THREAD = "ended-run-thread";
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

type HostSession = Record<string, unknown> & { sessionName: string };

/** A fake RealTimeX: only listing and stopping sessions answer, and every request is recorded. */
let sessions: HostSession[];
let requests: string[];
const stoppedNames = () =>
  requests
    .filter((path) => path.startsWith("/cli/stop-browser-session/"))
    .map((path) => decodeURIComponent(path.split("/").at(-1)!));
const listCalls = () => requests.filter((path) => path === "/cli/list-browser-sessions").length;

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const secondsAgo = (ms: number) => Math.floor((Date.now() - ms) / 1000);
const agentOwner = (threadSlug: string, live = "active") => ({
  kind: "agent",
  workspaceSlug: WORKSPACE,
  threadSlug,
  at: iso(3 * HOUR_MS),
  live,
});

const STATUS = {
  running: { status: "running", running: true },
  unknown: { status: "unknown", running: false },
  stopped: { status: "stale", running: false },
} as const;

/** One session as the host lists it: created three hours ago and last used two hours ago. */
function hostSession(sessionName: string, over: Record<string, unknown> = {}): HostSession {
  const quietSince = iso(2 * HOUR_MS);
  return {
    sessionName,
    ...STATUS.running,
    control: {
      mode: "agent",
      agent: { clients: 1, lastCommandAt: quietSince, active: false },
      person: { since: null },
      startedBy: null,
    },
    createdAt: iso(3 * HOUR_MS),
    lastUsedAt: quietSince,
    ...over,
  };
}

const OWNERS = {
  "this run": { owner: agentOwner(OWN_THREAD) },
  "another live run": { owner: agentOwner(LIVE_THREAD) },
  "another ended run": { owner: agentOwner(ENDED_THREAD) },
  "this run, person in control": {
    owner: agentOwner(OWN_THREAD),
    control: { mode: "person", person: { since: iso(2 * HOUR_MS) }, startedBy: null },
  },
  nobody: {},
  "an unknown owner": { owner: { kind: "unknown", workspaceSlug: null, threadSlug: null, live: "unknown" } },
} as const;

function createRun(threadSlug: string, status: "running" | "completed" | "failed", over: Record<string, unknown> = {}) {
  return createWorkflowRun({
    workflowType: "agent",
    status,
    trigger: "template",
    startedAt: secondsAgo(status === "running" ? MINUTE_MS : 3 * HOUR_MS),
    ...(status === "running" ? {} : { completedAt: secondsAgo(2 * HOUR_MS) }),
    config: JSON.stringify({ rtxWorkspaceSlug: WORKSPACE, rtxThreadSlug: threadSlug }),
    ...over,
  });
}

const EVENTS = {
  completed: () =>
    handleCompleteWorkflowRun({ runId: createRun(OWN_THREAD, "running").id, status: "completed" }),
  failed: () =>
    handleCompleteWorkflowRun({ runId: createRun(OWN_THREAD, "running").id, status: "failed" }),
  timeout: async () => {
    const run = createRun(OWN_THREAD, "running", {
      startedAt: secondsAgo(8 * HOUR_MS),
      config: JSON.stringify({
        rtxRuntimeSessionId: "cli-agent:own",
        rtxWorkspaceSlug: WORKSPACE,
        rtxThreadSlug: OWN_THREAD,
      }),
    });
    expect(await releaseTimedOutWorkflowTerminalRun(run.id)).toMatchObject({ released: true });
  },
  "follow-on": async () => {
    const parent = createParentWithOrchestrator();
    const result = await handleDispatchFollowOnWorkflow({
      parentWorkflowRunId: parent.id,
      followOnAction: "profile_pipeline",
      contactIds: ["c_401"],
    });
    expect(result.success).toBe(true);
  },
  "publish end": () => completePublishJob(),
  "late agent": async () => {
    createLostRun();
    await runWorkflowTerminalMaintenancePass();
  },
} as const;

/** A run the 4-hour timeout ended two hours ago: its agent never reported. */
function createLostRun(over: Record<string, unknown> = {}) {
  return createRun(OWN_THREAD, "failed", { result: JSON.stringify({ timedOut: true }), ...over });
}

/** A finished run whose hand-off to the orchestrator went to `threadSlug`. */
function createParentWithOrchestrator(threadSlug = OWN_THREAD, dispatch: "accepted" | "uncertain" = "accepted") {
  const template = createTemplate({
    name: "Contact profile pipeline",
    templateType: "enrichment",
    status: "active",
  });
  const run = createWorkflowRun({
    templateId: template.id,
    workflowType: "search",
    status: "completed",
    trigger: "template",
  });
  const lifecycle = settleWorkflowTerminalDispatch(
    beginWorkflowTerminalDispatch(
      run.config,
      {
        runId: run.id,
        workspaceSlug: WORKSPACE,
        threadSlug,
        briefPath: `/orchestrator-events/${run.id}/brief.md`,
        message: `Route ${run.id}`,
      },
      Date.now(),
      { key: RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY, cleanupRequested: false },
    ),
    dispatch === "accepted"
      ? { state: dispatch, descriptor: { id: `cli-agent:${run.id}` } }
      : { state: dispatch, error: "no answer" },
  );
  updateWorkflowRun(run.id, {
    config: writeWorkflowTerminalLifecycle(
      run.config,
      lifecycle,
      RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
    ),
  });
  if (dispatch === "uncertain") {
    // As the hand-off itself does when RealTimeX could not confirm it.
    requestWorkflowOrchestratorTerminalCleanup(run.id, "workflow_dispatch_uncertain_resumable");
  }
  return getWorkflowRun(run.id)!;
}

/** The orchestrator's terminal is gone: its cleanup is recorded as released. */
function releaseOrchestrator(runId: string) {
  const config = getWorkflowRun(runId)!.config;
  const lifecycle = readWorkflowTerminalLifecycle(config, RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY)!;
  updateWorkflowRun(runId, {
    config: writeWorkflowTerminalLifecycle(
      config,
      { ...lifecycle, cleanup: { ...lifecycle.cleanup, state: "released" } },
      RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
    ),
  });
}

async function completePublishJob() {
  const item = createContentItem({
    title: "Post",
    body: "Body",
    contentType: "post",
    platformTarget: "x",
    status: "draft",
    origin: "authored",
    direction: "outbound",
    platformAccountId: null,
  });
  const job = createPublishJob({
    contentItemId: item.id,
    payload: { text: "Body", mediaAssetIds: [], platforms: ["x"], composedAt: secondsAgo(0) },
    platforms: ["x"],
  });
  return handleCompletePublish({
    jobId: job.id,
    platform: "x",
    success: true,
    handle: "@user",
    platformPostId: "123",
    platformUrl: "https://x.com/user/status/123",
  });
}

describe("browser sessions a run may stop (#388, #645)", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.restoreAllMocks();
    // Also forgets when the late-agent check last listed the sessions.
    stopWorkflowTerminalCleanupReconciler();
    vi.stubEnv("RTX_APP_ID", "synthetic-signals");
    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:3001");
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue({} as never);
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({ posted: true });
    vi.spyOn(publishCompletionThread, "postPublishCompletionThreadMessage").mockResolvedValue({ posted: true });
    vi.spyOn(orchestratorCompletionThread, "postOrchestratorDispatchThreadMessage").mockResolvedValue({ posted: true });
    vi.spyOn(orchestratorThread, "getOrCreateOrchestratorThread").mockResolvedValue({
      workspaceSlug: WORKSPACE,
      threadSlug: OWN_THREAD,
      threadName: "Signals Orchestrator",
      resolution: "reused",
    });
    vi.spyOn(runTemplateViaRtxModule, "runTemplateViaRtx").mockResolvedValue({ success: true } as never);
    sessions = [];
    requests = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      requests.push(path);
      if (path === "/cli/list-browser-sessions") return Response.json({ success: true, sessions });
      if (path.startsWith("/cli/stop-browser-session/")) return Response.json({ success: true });
      if (path === "/cli/list-terminal-sessions") return Response.json({ success: true, workspaces: [] });
      return Response.json({ success: false, error: "not in this fake" }, { status: 404 });
    }));
  });

  afterEach(() => {
    stopWorkflowTerminalCleanupReconciler();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const cases = Object.keys(EVENTS).flatMap((event) =>
    Object.keys(OWNERS).flatMap((owner) =>
      Object.keys(STATUS).map((status) => {
        const owned = event !== "publish end" && owner === "this run";
        return { event, owner, status, stops: owned && status !== "stopped" };
      }),
    ),
  ) as Array<{
    event: keyof typeof EVENTS;
    owner: keyof typeof OWNERS;
    status: keyof typeof STATUS;
    stops: boolean;
  }>;

  it("covers every owner, status and event", () => {
    expect(cases).toHaveLength(6 * 3 * 6);
    expect(cases.filter((entry) => entry.stops)).toHaveLength(10);
  });

  it.each(cases)("$event: a $status session of $owner is stopped: $stops", async ({ event, owner, status, stops }) => {
    createRun(LIVE_THREAD, "running");
    createRun(ENDED_THREAD, "completed");
    sessions = [
      hostSession("session-under-test", { ...OWNERS[owner], ...STATUS[status] }),
      hostSession("signals-publish", { owner: agentOwner(OWN_THREAD) }),
    ];
    await EVENTS[event]();
    expect(stoppedNames()).toEqual(stops ? ["session-under-test"] : []);
  });

  const kept: Array<[string, () => HostSession]> = [
    ["a browser connection the user set up", () => {
      ensureBrowserConnection({ sessionName: "User-LinkedIn" });
      return hostSession("user-linkedin", { owner: agentOwner(OWN_THREAD) });
    }],
    ["a browser connection that is no longer active", () => {
      const { id } = ensureBrowserConnection({ sessionName: "user-old" });
      db.update(browserConnections).set({ status: "archived" }).where(eq(browserConnections.id, id)).run();
      return hostSession("user-old", { owner: agentOwner(OWN_THREAD) });
    }],
    ["a session the app created", () =>
      hostSession("app-made", { owner: { ...agentOwner(OWN_THREAD), kind: "app" } })],
    ["a session another thread started again", () =>
      hostSession("taken-over", {
        owner: agentOwner(OWN_THREAD),
        control: { mode: "agent", startedBy: { kind: "agent", workspaceSlug: WORKSPACE, threadSlug: "other" } },
      })],
    ["a session the person started again from Settings", () =>
      hostSession("person-started", {
        owner: agentOwner(OWN_THREAD),
        control: { mode: "idle", startedBy: { kind: "app", surface: "settings" } },
      })],
    ["the same thread name in another workspace", () =>
      hostSession("other-workspace", { owner: { ...agentOwner(OWN_THREAD), workspaceSlug: "other" } })],
  ];
  const endingEvents = ["completed", "failed", "timeout", "follow-on", "late agent"] as const;

  it.each(endingEvents.flatMap((event) => kept.map(([name, build]) => ({ event, name, build }))))(
    "$event keeps $name",
    async ({ event, build }) => {
      sessions = [build(), hostSession("own", { owner: agentOwner(OWN_THREAD) })];
      await EVENTS[event]();
      expect(stoppedNames()).toEqual(["own"]);
    },
  );

  it.each(["pending", "running", "paused"] as const)(
    "keeps the thread's sessions while another %s run uses the thread, and the late check stops them afterwards",
    async (status) => {
      const other = createWorkflowRun({
        workflowType: "agent",
        status,
        trigger: "template",
        startedAt: secondsAgo(MINUTE_MS),
        config: JSON.stringify({ rtxWorkspaceSlug: WORKSPACE, rtxThreadSlug: OWN_THREAD }),
      });
      sessions = [hostSession("shared", { owner: agentOwner(OWN_THREAD) })];
      await EVENTS.completed();
      await EVENTS.timeout();
      await runWorkflowTerminalMaintenancePass();
      expect(stoppedNames()).toEqual([]);

      updateWorkflowRun(other.id, { status: "cancelled", completedAt: secondsAgo(2 * HOUR_MS) });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + HOUR_MS);
      await runWorkflowTerminalMaintenancePass();
      expect(stoppedNames()).toEqual(["shared"]);
    },
  );

  it("keeps the orchestrator thread's sessions while another hand-off there is open", async () => {
    createParentWithOrchestrator();
    sessions = [hostSession("orchestrator-tab", { owner: agentOwner(OWN_THREAD) })];
    await EVENTS["follow-on"]();
    expect(stoppedNames()).toEqual([]);
  });

  it.each([
    { name: "its orchestrator reports", close: (id: string) => requestWorkflowOrchestratorTerminalCleanup(id) },
    { name: "its terminal is released", close: releaseOrchestrator },
  ])("a hand-off RealTimeX could not confirm keeps the sessions until $name", async ({ close }) => {
    const uncertain = createParentWithOrchestrator(OWN_THREAD, "uncertain");
    sessions = [hostSession("orchestrator-tab", { owner: agentOwner(OWN_THREAD) })];
    await EVENTS["follow-on"]();
    expect(stoppedNames()).toEqual([]);

    close(uncertain.id);
    await EVENTS["follow-on"]();
    expect(stoppedNames()).toEqual(["orchestrator-tab"]);
  });

  it("a hand-off RealTimeX could not confirm keeps the sessions for 4 hours at most", async () => {
    createParentWithOrchestrator(OWN_THREAD, "uncertain");
    sessions = [hostSession("orchestrator-tab", { owner: agentOwner(OWN_THREAD) })];
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 4 * HOUR_MS + MINUTE_MS);
    await EVENTS["follow-on"]();
    expect(stoppedNames()).toEqual(["orchestrator-tab"]);
  });

  it("a publish job that ends does not even list the sessions", async () => {
    sessions = [hostSession("own", { owner: agentOwner(OWN_THREAD) })];
    const result = await completePublishJob();
    expect(requests.filter((path) => path.includes("browser-session"))).toEqual([]);
    expect(result).toMatchObject({ browserSessionTeardown: { stopped: [], failed: [] } });
  });

  describe("late agent", () => {
    const quiet = (ms: number, live: string, active = false) => ({
      owner: { ...agentOwner(OWN_THREAD, live), at: iso(Math.max(ms, 1)) },
      createdAt: iso(ms),
      lastUsedAt: iso(ms),
      control: {
        mode: "agent",
        agent: { clients: 1, lastCommandAt: iso(ms), active },
        person: { since: null },
        startedBy: null,
      },
    });

    it.each([
      { name: "ended, quiet 11 minutes", over: () => quiet(11 * MINUTE_MS, "ended"), stops: true },
      { name: "ended, used 5 minutes ago", over: () => quiet(5 * MINUTE_MS, "ended"), stops: false },
      { name: "active, quiet 51 minutes", over: () => quiet(51 * MINUTE_MS, "active"), stops: true },
      { name: "active, quiet 45 minutes", over: () => quiet(45 * MINUTE_MS, "active"), stops: false },
      { name: "liveness unknown, quiet 45 minutes", over: () => quiet(45 * MINUTE_MS, "unknown"), stops: false },
      { name: "a command running now", over: () => quiet(2 * HOUR_MS, "ended", true), stops: false },
      {
        name: "no readable time",
        over: () => ({ owner: { ...agentOwner(OWN_THREAD), at: null }, createdAt: null, lastUsedAt: null, control: null }),
        stops: false,
      },
    ])("terminal $name is stopped: $stops", async ({ over, stops }) => {
      sessions = [hostSession("late", over())];
      await EVENTS["late agent"]();
      expect(stoppedNames()).toEqual(stops ? ["late"] : []);
    });

    it("waits after the run was settled, however old the session is", async () => {
      createLostRun({ completedAt: secondsAgo(5 * MINUTE_MS) });
      sessions = [hostSession("late", { owner: agentOwner(OWN_THREAD, "ended") })];
      await runWorkflowTerminalMaintenancePass();
      expect(stoppedNames()).toEqual([]);
    });

    it("lists at most every 10 minutes", async () => {
      createLostRun({ completedAt: secondsAgo(MINUTE_MS) });
      await runWorkflowTerminalMaintenancePass();
      await runWorkflowTerminalMaintenancePass();
      expect(listCalls()).toBe(1);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * MINUTE_MS);
      await runWorkflowTerminalMaintenancePass();
      expect(listCalls()).toBe(2);
    });

    it.each([
      ["no run was settled in the last 24 hours", () =>
        createLostRun({ completedAt: secondsAgo(25 * HOUR_MS) })],
      ["the settled run has no thread", () => createLostRun({ config: "{}" })],
      ["RealTimeX is not on this computer", () => {
        vi.stubEnv("RTX_API_BASE_URL", "https://rtx.example.test");
        createLostRun();
      }],
    ])("does not list when %s", async (_name, arrange) => {
      arrange();
      await runWorkflowTerminalMaintenancePass();
      expect(listCalls()).toBe(0);
    });

    it("logs the names of the sessions it could not stop, and nothing else about them", async () => {
      createLostRun();
      sessions = [hostSession("late", { owner: agentOwner(OWN_THREAD) })];
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const host = fetch;
      vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) =>
        String(url).includes("/cli/stop-browser-session/")
          ? Response.json({ success: false, error: "host detail" }, { status: 503 })
          : host(url)));
      await runWorkflowTerminalMaintenancePass();
      const lines = warn.mock.calls.map((call) => call.join(" "));
      expect(lines.filter((line) => line.includes("could not stop 1 session(s): late"))).toHaveLength(1);
      expect(lines.join("\n")).not.toContain("host detail");
    });

    it("runs even when the terminal cleanup before it fails, and the pass still reports that", async () => {
      createLostRun();
      sessions = [hostSession("late", { owner: agentOwner(OWN_THREAD) })];
      await expect(
        runWorkflowTerminalMaintenancePass({
          reconcileCleanups: async () => { throw new Error("cleanup broke"); },
        }),
      ).rejects.toThrow("cleanup broke");
      expect(stoppedNames()).toEqual(["late"]);
    });

    it("a failing list does not fail the maintenance pass", async () => {
      createLostRun();
      vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
      await expect(runWorkflowTerminalMaintenancePass()).resolves.toBeUndefined();
    });
  });
});
