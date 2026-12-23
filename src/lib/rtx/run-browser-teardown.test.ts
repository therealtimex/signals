import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import {
  resetLateAgentBrowserCheck,
  stopLateAgentBrowserSessions,
  stopReportedRunBrowserSessions,
} from "@/lib/rtx/run-browser-teardown";
import {
  beginWorkflowTerminalDispatch,
  settleWorkflowTerminalDispatch,
  writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import { resetCoreTables } from "@/test/db";

const env = { RTX_APP_ID: "signals", RTX_API_BASE_URL: "http://127.0.0.1:3001" };
const thread = { workspaceSlug: "signals", threadSlug: "template-thread" };
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const START_MS = Date.parse("2026-12-22T00:00:00.000Z");

let nowMs: number;
let sessions: Array<Record<string, unknown>>;
let stopped: string[];
let listCalls: number;
let failing: "list" | "stop" | null;
/** What else happens on the host while it stops a session. */
let whileStopping: (name: string) => void;

const fakeHost = (async (input: RequestInfo | URL) => {
  const path = new URL(String(input)).pathname;
  if (path === "/cli/list-browser-sessions") {
    listCalls += 1;
    if (failing === "list") throw new Error("offline");
    return Response.json({ success: true, sessions });
  }
  const name = decodeURIComponent(path.split("/").at(-1)!);
  if (failing === "stop") return Response.json({ success: false, error: "busy" }, { status: 503 });
  stopped.push(name);
  sessions = sessions.filter((entry) => entry.sessionName !== name);
  whileStopping(name);
  return Response.json({ success: true });
}) as typeof fetch;

const session = (over: Record<string, unknown> = {}) => ({
  sessionName: "own",
  status: "running",
  running: true,
  createdAt: new Date(START_MS - HOUR_MS).toISOString(),
  owner: { kind: "agent", ...thread, live: "ended" },
  ...over,
});

function createRun(over: Record<string, unknown> = {}) {
  return createWorkflowRun({
    workflowType: "agent",
    status: "running",
    trigger: "template",
    startedAt: Math.floor(nowMs / 1000),
    config: JSON.stringify({ rtxWorkspaceSlug: thread.workspaceSlug, rtxThreadSlug: thread.threadSlug }),
    ...over,
  });
}

const settle = (id: string, status: "completed" | "failed" | "cancelled", result = {}) =>
  updateWorkflowRun(id, {
    status,
    completedAt: Math.floor(nowMs / 1000),
    result: JSON.stringify(result),
  });

/** Run the late check once a minute, as the maintenance pass does, and count its list calls. */
async function runChecks(minutes: number): Promise<number> {
  const before = listCalls;
  for (let minute = 0; minute < minutes; minute += 1) {
    await stopLateAgentBrowserSessions(env, fakeHost).catch(() => undefined);
    nowMs += MINUTE_MS;
  }
  return listCalls - before;
}

describe("late browser session check (#645)", () => {
  beforeEach(() => {
    resetCoreTables();
    resetLateAgentBrowserCheck();
    nowMs = START_MS;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    sessions = [];
    stopped = [];
    listCalls = 0;
    failing = null;
    whileStopping = () => undefined;
  });
  afterEach(() => {
    resetLateAgentBrowserCheck();
    vi.restoreAllMocks();
  });

  it("lists nothing on a day with only normal runs", async () => {
    for (let hour = 0; hour < 24; hour += 1) {
      const run = createRun();
      const status = hour % 2 === 0 ? "completed" : "failed";
      settle(run.id, status);
      sessions = [session()];
      await stopReportedRunBrowserSessions(getWorkflowRun(run.id)!, env, fakeHost);
      expect(await runChecks(60)).toBe(0);
    }
    // One list and one stop for each run's own end, none for the late check.
    expect(listCalls).toBe(24);
    expect(stopped).toHaveLength(24);
  });

  it("lists every 10 minutes for 2 hours, then hourly, and never after 24 hours", async () => {
    settle(createRun().id, "failed", { timedOut: true });
    expect(await runChecks(121)).toBe(13);
    expect(await runChecks(22 * 60)).toBe(22);
    expect(await runChecks(6 * 60)).toBe(0);
  });

  it("shares one list call between runs", async () => {
    settle(createRun().id, "failed", { timedOut: true });
    settle(
      createRun({ config: JSON.stringify({ rtxWorkspaceSlug: "signals", rtxThreadSlug: "second" }) }).id,
      "failed",
      { dispatchLost: true },
    );
    expect(await runChecks(10)).toBe(1);
  });

  it.each(["list", "stop"] as const)("a failed %s call waits for the next turn", async (call) => {
    settle(createRun().id, "failed", { timedOut: true });
    nowMs += HOUR_MS;
    sessions = [session()];
    failing = call;
    expect(await runChecks(10)).toBe(1);
    expect(stopped).toEqual([]);
    failing = null;
    expect(await runChecks(1)).toBe(1);
    expect(stopped).toEqual(["own"]);
  });

  function dispatchedConfig(state: "accepted" | "uncertain" | "failed") {
    const started = beginWorkflowTerminalDispatch(
      "{}",
      { runId: "run", ...thread, briefPath: "brief.md", message: "Run" },
      nowMs,
    );
    return writeWorkflowTerminalLifecycle(
      "{}",
      state === "accepted"
        ? settleWorkflowTerminalDispatch(started, { state, descriptor: { id: "cli-agent:1" } }, nowMs)
        : settleWorkflowTerminalDispatch(started, { state, error: "no answer" }, nowMs),
    );
  }

  it.each([
    { name: "a timeout", status: "failed", result: { timedOut: true }, checked: true },
    { name: "a lost dispatch", status: "failed", result: { dispatchLost: true }, checked: true },
    { name: "an uncertain dispatch", status: "failed", dispatch: "uncertain", checked: true },
    { name: "a failed dispatch", status: "failed", dispatch: "failed", checked: true },
    { name: "a cancelled run", status: "cancelled", checked: true },
    { name: "an accepted run that failed by itself", status: "failed", dispatch: "accepted", checked: false },
    { name: "a completed run without a record", status: "completed", checked: false },
  ] as const)("$name is checked: $checked", async (entry) => {
    const run = createRun("dispatch" in entry && entry.dispatch ? { config: dispatchedConfig(entry.dispatch) } : {});
    settle(run.id, entry.status, "result" in entry ? entry.result : {});
    expect(await runChecks(1)).toBe(entry.checked ? 1 : 0);
  });

  it("an agent's own report ends the check of a run whose dispatch was uncertain", async () => {
    const run = createRun({ config: dispatchedConfig("uncertain") });
    settle(run.id, "failed");
    expect(await runChecks(1)).toBe(1);
    await stopReportedRunBrowserSessions(getWorkflowRun(run.id)!, env, fakeHost);
    expect(await runChecks(120)).toBe(0);
  });

  it("keeps what others write to the run's config while its sessions are listed and stopped", async () => {
    const run = createRun();
    settle(run.id, "completed");
    sessions = [session()];
    const write = (key: string) =>
      updateWorkflowRun(run.id, {
        config: JSON.stringify({ ...JSON.parse(getWorkflowRun(run.id)!.config!), [key]: true }),
      });
    whileStopping = () => void write("duringStop");
    const host = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fakeHost(input, init);
      if (String(input).includes("list-browser-sessions")) write("duringList");
      return response;
    }) as typeof fetch;
    await stopReportedRunBrowserSessions(getWorkflowRun(run.id)!, env, host);
    expect(JSON.parse(getWorkflowRun(run.id)!.config!)).toMatchObject({
      duringList: true,
      duringStop: true,
      _browserSessionStop: { runId: run.id, state: "done" },
    });
  });

  it("does not trust a stop record copied from another run's config", async () => {
    const first = createRun();
    settle(first.id, "completed");
    await stopReportedRunBrowserSessions(getWorkflowRun(first.id)!, env, fakeHost);
    const copy = createRun({ config: getWorkflowRun(first.id)!.config });
    settle(copy.id, "failed", { timedOut: true });
    expect(await runChecks(1)).toBe(1);
  });

  it.each(["list", "stop"] as const)(
    "makes up for a %s call that failed at the end of a reported run, then stops checking",
    async (call) => {
      const run = createRun();
      settle(run.id, "completed");
      sessions = [session()];
      failing = call;
      const result = await stopReportedRunBrowserSessions(getWorkflowRun(run.id)!, env, fakeHost);
      expect(result.failed).toHaveLength(1);
      failing = null;
      await runChecks(11);
      expect(stopped).toEqual(["own"]);
      expect(await runChecks(12 * 60)).toBe(0);
    },
  );

  it("makes up for a stop skipped on a shared thread once the other run is over", async () => {
    const other = createRun();
    const run = createRun();
    settle(run.id, "completed");
    sessions = [session()];
    await stopReportedRunBrowserSessions(getWorkflowRun(run.id)!, env, fakeHost);
    expect(await runChecks(30)).toBe(0);
    expect(stopped).toEqual([]);
    settle(other.id, "completed");
    failing = "stop";
    await stopReportedRunBrowserSessions(getWorkflowRun(other.id)!, env, fakeHost);
    failing = null;
    await runChecks(11);
    expect(stopped).toEqual(["own"]);
  });

  it("gives every request of the late check its own minute", async () => {
    settle(createRun().id, "failed", { timedOut: true });
    nowMs += HOUR_MS;
    sessions = ["first", "second"].map((sessionName) => session({ sessionName }));
    const deadlines: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      deadlines.push(controller);
      return controller.signal;
    });
    // Every request takes so long that the time it was given is over once it has answered.
    const slowHost = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new Error("aborted");
      const response = await fakeHost(input, init);
      for (const deadline of deadlines) deadline.abort();
      return response;
    }) as typeof fetch;
    const result = await stopLateAgentBrowserSessions(env, slowHost);
    expect(result).toEqual({ stopped: ["first", "second"], failed: [] });
    expect(timeout.mock.calls).toEqual(Array.from({ length: 4 }, () => [MINUTE_MS]));
  });

  describe("several sessions to stop", () => {
    const change = (name: string, over: Record<string, unknown>) => {
      sessions = sessions.map((entry) => (entry.sessionName === name ? { ...entry, ...over } : entry));
    };
    const takeovers = [
      ["the person takes control", { control: { mode: "person", person: { since: "2026-12-22T00:00:00.000Z" } } }],
      ["another thread starts it", {
        control: { mode: "agent", startedBy: { kind: "agent", workspaceSlug: "signals", threadSlug: "other" } },
      }],
    ] as const;
    const ways = [
      ["the end of a reported run", async () => {
        const run = createRun();
        settle(run.id, "completed");
        await stopReportedRunBrowserSessions(getWorkflowRun(run.id)!, env, fakeHost);
      }],
      ["the late check", async () => {
        settle(createRun().id, "failed", { timedOut: true });
        nowMs += HOUR_MS;
        await stopLateAgentBrowserSessions(env, fakeHost);
      }],
    ] as const;

    it.each(ways.flatMap(([way, end]) => takeovers.map(([what, over]) => ({ way, end, what, over }))))(
      "$way keeps the second session when $what during the first stop",
      async ({ end, over }) => {
        sessions = ["first", "second", "third"].map((sessionName) => session({ sessionName }));
        whileStopping = (name) => {
          if (name === "first") change("second", over);
        };
        await end();
        expect(stopped).toEqual(["first", "third"]);
      },
    );

    it.each(ways)("%s lists once for each stop, and once when there is nothing to stop", async (_way, end) => {
      sessions = ["first", "second", "third"].map((sessionName) => session({ sessionName }));
      await end();
      expect(stopped).toHaveLength(3);
      expect(listCalls).toBe(3);
      resetLateAgentBrowserCheck();
      await end();
      expect(listCalls).toBe(4);
    });

    it("the late check lists again before it goes on with another thread", async () => {
      settle(createRun().id, "failed", { timedOut: true });
      settle(
        createRun({ config: JSON.stringify({ rtxWorkspaceSlug: "signals", rtxThreadSlug: "second" }) }).id,
        "failed",
        { timedOut: true },
      );
      nowMs += HOUR_MS;
      sessions = [
        session({ sessionName: "first" }),
        session({ sessionName: "second", owner: { kind: "agent", workspaceSlug: "signals", threadSlug: "second" } }),
      ];
      whileStopping = () => change("second", { control: { mode: "agent", agent: { active: true } } });
      await stopLateAgentBrowserSessions(env, fakeHost);
      expect(stopped).toEqual(["first"]);
    });

    it("stops no further session, and lists no more, once a run starts on the thread", async () => {
      sessions = ["first", "second"].map((sessionName) => session({ sessionName }));
      whileStopping = () => void createRun();
      await ways[0][1]();
      expect(stopped).toEqual(["first"]);
      expect(listCalls).toBe(1);
    });

    it("keeps the rest when listing again fails, and the late check makes up for it", async () => {
      const run = createRun();
      settle(run.id, "completed");
      sessions = ["first", "second", "third"].map((sessionName) => session({ sessionName }));
      whileStopping = () => {
        failing = "list";
      };
      const result = await stopReportedRunBrowserSessions(getWorkflowRun(run.id)!, env, fakeHost);
      expect(result).toEqual({
        stopped: ["first"],
        failed: [
          { sessionName: "second", error: "offline" },
          { sessionName: "third", error: "offline" },
        ],
      });
      failing = null;
      whileStopping = () => undefined;
      await runChecks(11);
      expect(stopped).toEqual(["first", "second", "third"]);
    });
  });

  it("stops nothing when a run starts on the thread while the sessions are listed", async () => {
    const run = createRun();
    settle(run.id, "completed");
    sessions = [session()];
    const lateDispatch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fakeHost(input, init);
      if (String(input).includes("list-browser-sessions")) createRun();
      return response;
    }) as typeof fetch;
    const result = await stopReportedRunBrowserSessions(getWorkflowRun(run.id)!, env, lateDispatch);
    expect(result).toEqual({ stopped: [], failed: [] });
    expect(stopped).toEqual([]);
  });
});
