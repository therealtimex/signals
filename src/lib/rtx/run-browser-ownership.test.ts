import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCompleteWorkflowRun, handleDispatchFollowOnWorkflow } from "@/lib/agent-tools/handlers";
import { handleCompletePublish } from "@/lib/agent-tools/publish-handlers";
import * as runTemplateViaRtxModule from "@/lib/agents/run-template-via-rtx";
import { createContentItem } from "@/lib/db/queries/content";
import { ensureBrowserConnection } from "@/lib/db/queries/platform-targets";
import { createPublishJob } from "@/lib/db/queries/publish-jobs";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import * as orchestratorCompletionThread from "@/lib/rtx/orchestrator-completion-thread";
import * as orchestratorThread from "@/lib/rtx/orchestrator-thread";
import * as publishCompletionThread from "@/lib/rtx/publish-completion-thread";
import * as workflowCompletionThread from "@/lib/rtx/workflow-completion-thread";
import {
  beginWorkflowTerminalDispatch,
  RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
  settleWorkflowTerminalDispatch,
  writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import { releaseTimedOutWorkflowTerminalRun } from "@/lib/rtx/workflow-run-terminal-watchdog";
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
} as const;

/** A finished run whose hand-off to the orchestrator went to `threadSlug`. */
function createParentWithOrchestrator(threadSlug = OWN_THREAD) {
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
    { state: "accepted", descriptor: { id: `cli-agent:${run.id}` } },
  );
  return updateWorkflowRun(run.id, {
    config: writeWorkflowTerminalLifecycle(
      run.config,
      lifecycle,
      RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
    ),
  })!;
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
    expect(cases).toHaveLength(5 * 3 * 6);
    expect(cases.filter((entry) => entry.stops)).toHaveLength(8);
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
  const endingEvents = ["completed", "failed", "timeout", "follow-on"] as const;

  it.each(endingEvents.flatMap((event) => kept.map(([name, build]) => ({ event, name, build }))))(
    "$event keeps $name",
    async ({ event, build }) => {
      sessions = [build(), hostSession("own", { owner: agentOwner(OWN_THREAD) })];
      await EVENTS[event]();
      expect(stoppedNames()).toEqual(["own"]);
    },
  );

  it.each(["pending", "running", "paused"] as const)(
    "keeps the thread's sessions while another %s run uses the thread",
    async (status) => {
      createWorkflowRun({
        workflowType: "agent",
        status,
        trigger: "template",
        startedAt: secondsAgo(MINUTE_MS),
        config: JSON.stringify({ rtxWorkspaceSlug: WORKSPACE, rtxThreadSlug: OWN_THREAD }),
      });
      sessions = [hostSession("shared", { owner: agentOwner(OWN_THREAD) })];
      await EVENTS.completed();
      await EVENTS.timeout();
      expect(stoppedNames()).toEqual([]);
    },
  );

  it("keeps the orchestrator thread's sessions while another hand-off there is open", async () => {
    createParentWithOrchestrator();
    sessions = [hostSession("orchestrator-tab", { owner: agentOwner(OWN_THREAD) })];
    await EVENTS["follow-on"]();
    expect(stoppedNames()).toEqual([]);
  });

  it("a publish job that ends does not even list the sessions", async () => {
    sessions = [hostSession("own", { owner: agentOwner(OWN_THREAD) })];
    const result = await completePublishJob();
    expect(requests.filter((path) => path.includes("browser-session"))).toEqual([]);
    expect(result).toMatchObject({ browserSessionTeardown: { stopped: [], failed: [] } });
  });
});
