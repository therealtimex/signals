/** A person cancels a run that an agent works on (#850). */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as stopRun } from "@/app/api/workflows/[id]/stop/route";
import { runTemplateViaRtx, type RunTemplateViaRtxInput } from "@/lib/agents/run-template-via-rtx";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import * as browserTeardown from "@/lib/rtx/run-browser-teardown";
import * as runtimeSessions from "@/lib/rtx/runtime-sessions";
import { isWaitingRun } from "@/lib/rtx/waiting-run-record";
import {
  readWorkflowTerminalLifecycle,
  writeWorkflowTerminalLifecycle,
  type WorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import { runWorkflowTerminalMaintenancePass } from "@/lib/rtx/workflow-terminal-reconciler-runner";
import * as snowballTarget from "@/lib/workflows/network-snowball-target";
import { resetCoreTables } from "@/test/db";
import { createRunThreadHost, type RunThreadHost } from "@/test/run-thread-host";

const MINUTE = 60_000;

describe("cancelling a run that an agent works on (#850)", () => {
  let storageDir = "";
  let host: RunThreadHost;
  let templateId = "";

  beforeEach(() => {
    resetCoreTables();
    storageDir = mkdtempSync(join(tmpdir(), "signals-cancel-run-"));
    host = createRunThreadHost();
    vi.stubEnv("RTX_APP_ID", "test-app-id");
    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:3001");
    vi.stubEnv("STORAGE_DIR", storageDir);
    vi.stubEnv("PORT", "3099");
    vi.stubGlobal("fetch", host.fetchImpl);
    templateId = createTemplate({
      name: "Prospect Finder", templateType: "prospecting", status: "active", config: "{}", isSystem: 0,
    }).id;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(storageDir, { recursive: true, force: true });
  });

  async function start(input: Partial<RunTemplateViaRtxInput> = {}) {
    const result = await runTemplateViaRtx({ templateId, ...input }, process.env, host.fetchImpl);
    if (!result.success) throw new Error(result.error);
    return { id: result.workflowRunId, threadSlug: result.threadSlug ?? "" };
  }
  const read = (id: string) => getWorkflowRun(id)!;
  const cancel = async (id: string, body: unknown = { endAgentSession: true }) => {
    const response = await stopRun(
      new Request("http://localhost/stop", { method: "POST", body: JSON.stringify(body) }),
      { params: Promise.resolve({ id }) },
    );
    return { httpStatus: response.status, ...(await response.json()) } as Record<string, unknown>;
  };
  const later = (ms: number) => {
    const now = Date.now() + ms;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  };
  const changeLifecycle = (id: string, change: (lifecycle: WorkflowTerminalLifecycle) => void) => {
    const lifecycle = readWorkflowTerminalLifecycle(read(id).config)!;
    change(lifecycle);
    updateWorkflowRun(id, { config: writeWorkflowTerminalLifecycle(read(id).config, lifecycle) });
  };

  it("stores the end and ends the session, also while its turn is running", async () => {
    const run = await start();
    expect(host.state.sessions.get(run.threadSlug)?.pending).toBeTruthy();
    host.state.whileListing = () => expect(read(run.id).status).toBe("cancelled");
    expect(await cancel(run.id)).toEqual({
      httpStatus: 200, status: "cancelled", workflowRunId: run.id, agent: "ended",
    });
    expect(read(run.id)).toMatchObject({ status: "cancelled", completedAt: expect.any(Number) });
    expect(host.state.ended.map(({ id }) => id)).toEqual([`cli-agent:${run.threadSlug}`]);
    expect(read(run.id).steps.filter(({ tool }) => tool === "cancel_run").map(({ output }) => JSON.parse(output!)))
      .toEqual([{ agent: "ended" }]);
    // Ended is ended: another click asks for nothing.
    expect((await cancel(run.id)).agent).toBe("ended");
    expect(host.state.ended).toHaveLength(1);
  });

  it.each([null, {}, { endAgentSession: "true" }])("answers a caller that sends %j as before", async (body) => {
    const run = await start();
    expect(await cancel(run.id, body)).toEqual({
      httpStatus: 400,
      errorCode: "not_a_pipeline_run",
      error: "Only pipeline runs and runs that wait can be stopped here",
    });
    expect(read(run.id).status).toBe("running");
    expect(host.state.ended).toEqual([]);
  });

  it("ends only the session that the run recorded, and only in the run's thread", async () => {
    const run = await start();
    host.state.sessions.set(run.threadSlug, { id: "cli-agent:of-a-person", pending: "turn-9" });
    host.state.sessions.set("another-thread", { id: `cli-agent:${run.threadSlug}`, pending: "turn-8" });
    expect((await cancel(run.id)).agent).toBe("unknown");
    expect(host.state.ended).toEqual([]);
  });

  it("doesn't end its session when RealTimeX names another thread for it", async () => {
    const run = await start();
    host.state.sessions.set(run.threadSlug, { pending: "turn-9", namedThread: "another-thread" });
    expect((await cancel(run.id)).agent).toBe("unknown");
    expect(host.state.ended).toEqual([]);
  });

  it.each([["ok", "ended", 1], ["fails", "unknown", 0]] as const)(
    "with a list that answers %s, the agent is %s and the reserved browser is released %i times", async (listing, agent, times) => {
      const release = vi.spyOn(snowballTarget, "releaseNetworkSnowballTargetForRun");
      const stopBrowsers = vi.spyOn(browserTeardown, "stopRunOwnedBrowserSessions");
      const run = await start();
      const messages = host.state.sent.length;
      host.state.listing = listing;
      expect((await cancel(run.id)).agent).toBe(agent);
      expect(release).toHaveBeenCalledTimes(times);
      expect(stopBrowsers).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(host.state.sent).toHaveLength(messages + 1));
      expect(host.state.sent.at(-1)!.body).toMatchObject({
        skipTerminalDispatch: true, message: expect.stringContaining("Cancelled"),
      });
    });

  it("ends nothing when the run recorded no session", async () => {
    const run = await start();
    changeLifecycle(run.id, (lifecycle) => { delete lifecycle.dispatch.session; });
    const { rtxRuntimeSessionId: _id, ...config } = JSON.parse(read(run.id).config!) as Record<string, unknown>;
    updateWorkflowRun(run.id, { config: JSON.stringify(config) });
    expect((await cancel(run.id)).agent).toBe("no_session");
    expect(host.state.ended).toEqual([]);
  });

  it("leaves the session to another unfinished run in the conversation, and can try again later", async () => {
    const run = await start();
    const joined = await start({ cannotWait: true });
    expect(joined.threadSlug).toBe(run.threadSlug);
    expect((await cancel(run.id)).agent).toBe("shared");
    expect(host.state.ended).toEqual([]);
    updateWorkflowRun(joined.id, { status: "completed" });
    expect((await cancel(run.id)).agent).toBe("ended");
  });

  it("looks for another run again right before it ends the session", async () => {
    const run = await start();
    const other = await start();
    expect(isWaitingRun(read(other.id))).toBe(true);
    host.state.whileListing = () => void updateWorkflowRun(other.id, {
      config: JSON.stringify({ ...JSON.parse(read(other.id).config!), rtxWorkspaceSlug: "signals", rtxThreadSlug: run.threadSlug }),
    });
    expect((await cancel(run.id)).agent).toBe("shared");
    expect(host.state.ended).toEqual([]);
  });

  it("isn't kept from it by a run that only waits in line", async () => {
    const run = await start();
    await start();
    expect((await cancel(run.id)).agent).toBe("ended");
  });

  it("says that it doesn't know when RealTimeX doesn't confirm, and a new click finds out", async () => {
    const run = await start();
    host.state.ending = "unconfirmed";
    expect((await cancel(run.id)).agent).toBe("unknown");
    expect(read(run.id).status).toBe("cancelled");
    // RealTimeX lists the session as closed by now.
    expect((await cancel(run.id)).agent).toBe("ended");
    expect(host.state.ended).toHaveLength(1);
  });

  it("doesn't take a session that RealTimeX no longer lists for an ended one", async () => {
    const run = await start();
    host.state.sessions.delete(run.threadSlug);
    expect((await cancel(run.id)).agent).toBe("unknown");
  });

  it("answers when RealTimeX doesn't, and ends no session after that", async () => {
    const run = await start();
    let release!: () => void;
    const busy = runtimeSessions.withTerminalThreadAdmission("signals", run.threadSlug, () =>
      new Promise<void>((resolve) => { release = resolve; }));
    vi.useFakeTimers();
    let answer: Record<string, unknown> | null = null;
    void cancel(run.id).then((given) => { answer = given; });
    await vi.advanceTimersByTimeAsync(20_000);
    const answerInTime = answer;
    // Before any check, so that a failure here doesn't hold up the tests that follow.
    release();
    await busy;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(answerInTime).toMatchObject({ status: "cancelled", agent: "unknown" });
    expect(host.state.ended).toEqual([]);
  });

  it("only a click cuts off a turn: the clean-up of ended runs doesn't", async () => {
    const run = await start();
    host.state.listing = "fails";
    expect((await cancel(run.id)).agent).toBe("unknown");
    host.state.listing = "ok";
    host.state.capabilities = { guardedTermination: 1 };
    later(5 * MINUTE);
    await runWorkflowTerminalMaintenancePass();
    expect(host.state.sessions.get(run.threadSlug)).toMatchObject({ pending: expect.any(String) });
    expect(host.state.ended.filter(({ body }) => !body.guard)).toEqual([]);
  });

  it("is called by the route of the click, and by nothing else", () => {
    const callers = readdirSync("src", { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => /\.tsx?$/.test(file) && !file.endsWith(".test.ts"))
      .filter((file) => readFileSync(join("src", file), "utf8").includes("rtx/cancel-run-at-work"));
    expect(callers).toEqual(["app/api/workflows/[id]/stop/route.ts"]);
  });

  it("waits until the run is handed over, for ten minutes at most", async () => {
    const run = await start();
    changeLifecycle(run.id, (lifecycle) => { lifecycle.dispatch.state = "dispatching"; });
    expect(await cancel(run.id)).toMatchObject({ httpStatus: 409, errorCode: "being_handed_over" });
    expect(read(run.id).status).toBe("running");
    later(11 * MINUTE);
    expect((await cancel(run.id)).status).toBe("cancelled");
  });

  it.each(["completed", "failed"] as const)("leaves a run that has %s as it is", async (status) => {
    const run = await start();
    updateWorkflowRun(run.id, { status });
    expect(await cancel(run.id)).toMatchObject({ httpStatus: 409, errorCode: "already_ended" });
    expect(read(run.id).status).toBe(status);
    expect(host.state.ended).toEqual([]);
  });

  it("shares the order of a thread between two copies of the module", async () => {
    vi.resetModules();
    const copy = await import("@/lib/rtx/runtime-sessions");
    expect(copy.withTerminalThreadAdmission).not.toBe(runtimeSessions.withTerminalThreadAdmission);
    const order: string[] = [];
    await Promise.all([
      runtimeSessions.withTerminalThreadAdmission("signals", "thread-1", async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push("first");
      }),
      copy.withTerminalThreadAdmission("signals", "thread-1", async () => void order.push("second")),
    ]);
    expect(order).toEqual(["first", "second"]);
  });
});
