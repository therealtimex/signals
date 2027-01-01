/** A person cancels a run that an agent works on (#850). */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as stopRun } from "@/app/api/workflows/[id]/stop/route";
import { runTemplateViaRtx, type RunTemplateViaRtxInput } from "@/lib/agents/run-template-via-rtx";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { db } from "@/lib/db/client";
import { getLatestWorkflowStepCreatedAt, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { workflowRuns, workflowSteps } from "@/lib/db/schema";
import { readCancelledAgent } from "@/lib/rtx/cancelled-agent";
import * as browserTeardown from "@/lib/rtx/run-browser-teardown";
import * as runtimeSessions from "@/lib/rtx/runtime-sessions";
import { getWorkflowRunHeartbeatAtMs } from "@/lib/rtx/workflow-run-heartbeat";
import { isWaitingRun } from "@/lib/rtx/waiting-run-record";
import {
  readWorkflowTerminalLifecycle,
  writeWorkflowTerminalLifecycle,
  type WorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import { runWorkflowTerminalMaintenancePass } from "@/lib/rtx/workflow-terminal-reconciler-runner";
import * as researchTab from "@/lib/workflows/contact-web-research-tab";
import * as researchTarget from "@/lib/workflows/contact-web-research-target";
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

  const storedOutcomes = (id: string) =>
    read(id).steps.filter(({ tool }) => tool === "cancel_run").map(({ output }) => JSON.parse(output!).agent);

  it("stores the end and ends the session, also while its turn is running", async () => {
    const run = await start();
    expect(host.state.sessions.get(run.threadSlug)?.pending).toBeTruthy();
    host.state.whileListing = () => expect(read(run.id).status).toBe("cancelled");
    expect(await cancel(run.id)).toEqual({
      httpStatus: 200, status: "cancelled", workflowRunId: run.id, agent: "ended",
    });
    expect(read(run.id)).toMatchObject({ status: "cancelled", completedAt: expect.any(Number) });
    expect(host.state.ended.map(({ id }) => id)).toEqual([`cli-agent:${run.threadSlug}`]);
    expect(storedOutcomes(run.id)).toEqual(["ended"]);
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

  describe("when a session continues the recorded one", () => {
    // RealTimeX resumes in a new process, which keeps the activity card.
    const resumed = (threadSlug: string, more = {}) =>
      ({ id: "cli-agent:resumed", activityCardId: `terminal-card:cli-agent:${threadSlug}`, pending: "turn-9", ...more });

    it.each(["Cancel run", "Try again"])("leaves it alone at \"%s\"", async (click) => {
      const run = await start();
      const continues = () => void host.state.sessions.set(run.threadSlug, resumed(run.threadSlug));
      if (click === "Try again") {
        host.state.listing = "fails";
        await cancel(run.id);
        host.state.listing = "ok";
        // The usual clean-up finds the new session by its card and records it.
        continues();
        host.state.capabilities = { guardedTermination: 1 };
        later(5 * MINUTE);
        await runWorkflowTerminalMaintenancePass();
        expect(readWorkflowTerminalLifecycle(read(run.id).config)?.dispatch.session?.id).toBe("cli-agent:resumed");
        host.state.ended = [];
      }
      continues();
      expect((await cancel(run.id)).agent).toBe("unknown");
      expect(host.state.ended).toEqual([]);
    });

    it.each([
      ["has its lineage", [{ activityCardId: "terminal-card:other", lineageKey: "lineage-1" }]],
      ["names it as its lineage", [{ activityCardId: "terminal-card:other", lineageKey: "cli-agent:thread-1" }]],
      ["has an id and a card of its own", [{ activityCardId: "terminal-card:cli-agent:resumed" }]],
      ["has its card and an error, with which it may run on", [{ status: "error" }]],
      ["is one of two with its card", [{}, { id: "cli-agent:resumed-too" }]],
    ])("doesn't know when the recorded one is listed as closed and the other %s", async (_case, others) => {
      const run = await start();
      host.state.sessions.set(run.threadSlug, { status: "closed", lineageKey: "lineage-1" });
      host.state.others.set(run.threadSlug, others.map((more) => resumed(run.threadSlug, more)));
      expect((await cancel(run.id)).agent).toBe("unknown");
      expect(host.state.ended).toEqual([]);
      // Once the others are closed, too, nobody goes on.
      for (const other of host.state.others.get(run.threadSlug)!) other.status = "closed";
      expect((await cancel(run.id)).agent).toBe("ended");
    });

    it.each([2, 3])("doesn't know, and keeps the browser reserved, when a new agent starts before list %i is read", async (list) => {
      const release = vi.spyOn(snowballTarget, "releaseNetworkSnowballTargetForRun");
      const releaseResearch = vi.spyOn(researchTarget, "releaseContactWebResearchTargetFromRunConfig");
      const run = await start();
      host.state.sessions.set(run.threadSlug, { status: "closed" });
      let lists = 0;
      host.state.whileListing = () => {
        if (++lists === list) {
          host.state.others.set(run.threadSlug, [resumed(run.threadSlug, { activityCardId: "terminal-card:cli-agent:resumed" })]);
        }
      };
      expect((await cancel(run.id)).agent).toBe("unknown");
      expect(host.state.ended).toEqual([]);
      expect(release).not.toHaveBeenCalled();
      expect(releaseResearch).not.toHaveBeenCalled();

      host.state.others.get(run.threadSlug)![0]!.status = "closed";
      expect((await cancel(run.id)).agent).toBe("ended");
      expect(release).toHaveBeenCalledTimes(1);
      expect(releaseResearch).toHaveBeenCalledTimes(1);
    });

    it("doesn't know when the last list can't be read", async () => {
      const run = await start();
      host.state.sessions.set(run.threadSlug, { status: "closed" });
      let lists = 0;
      host.state.whileListing = () => { if (++lists === 2) host.state.listing = "fails"; };
      expect((await cancel(run.id)).agent).toBe("unknown");
    });

    it.each([
      ["card", {}],
      ["lineage", { activityCardId: "terminal-card:other", lineageKey: "lineage-1" }],
    ])("ends only the recorded one when both are open with one %s, and doesn't say that the agent has stopped", async (_what, more) => {
      const run = await start();
      host.state.sessions.set(run.threadSlug, { pending: "turn-1", lineageKey: "lineage-1" });
      host.state.others.set(run.threadSlug, [resumed(run.threadSlug, more)]);
      expect((await cancel(run.id)).agent).toBe("unknown");
      expect(host.state.ended.map(({ id }) => id)).toEqual([`cli-agent:${run.threadSlug}`]);
    });
  });

  it("isn't kept from it by another session that continues nothing", async () => {
    const run = await start();
    host.state.others.set(run.threadSlug, [{ id: "cli-agent:of-a-person", pending: "turn-9" }]);
    expect((await cancel(run.id)).agent).toBe("ended");
    expect(host.state.ended.map(({ id }) => id)).toEqual([`cli-agent:${run.threadSlug}`]);
  });

  it("ends none when two open sessions have the recorded id", async () => {
    const run = await start();
    host.state.others.set(run.threadSlug, [{ id: "cli-agent:twin", ptySessionId: run.threadSlug, pending: "turn-9" }]);
    expect((await cancel(run.id)).agent).toBe("unknown");
    expect(host.state.ended).toEqual([]);
  });

  it("isn't kept from \"ended\" by an older session that ended with an error", async () => {
    const run = await start();
    host.state.sessions.set(run.threadSlug, { status: "closed" });
    host.state.others.set(run.threadSlug, [{ id: "cli-agent:older", status: "error" }]);
    expect((await cancel(run.id)).agent).toBe("ended");
  });

  it("isn't kept from \"ended\" by an old session whose end RealTimeX never stored", async () => {
    const run = await start();
    host.state.sessions.set(run.threadSlug, { status: "closed" });
    host.state.others.set(run.threadSlug, [{ id: "cli-agent:older", status: "resumed", history: true }]);
    expect((await cancel(run.id)).agent).toBe("ended");
  });

  it.each([
    ["an error, with which it may run on", { status: "error" }],
    ["a status from RealTimeX's history that says no end", { status: "resumed", history: true }],
  ])("doesn't know when the recorded session itself has %s", async (_what, session) => {
    const run = await start();
    host.state.sessions.set(run.threadSlug, session);
    expect((await cancel(run.id)).agent).toBe("unknown");
    expect(host.state.ended).toEqual([]);
  });

  it("finds its session closed when RealTimeX lists it without the prefix", async () => {
    const run = await start();
    host.state.sessions.set(run.threadSlug, { id: run.threadSlug, status: "closed" });
    expect((await cancel(run.id)).agent).toBe("ended");
  });

  it("keeps \"ended\" when two tries run at once and the later one can't tell", async () => {
    const run = await start();
    host.state.whileListing = () => { host.state.listing = "fails"; };
    const answers = await Promise.all([cancel(run.id), cancel(run.id)]);
    expect(answers.map(({ agent }) => agent)).toEqual(["ended", "ended"]);
    expect(storedOutcomes(run.id)).toEqual(["ended"]);
    expect(host.state.ended).toHaveLength(1);
  });

  it("isn't a sign of the agent", async () => {
    const run = await start();
    host.state.listing = "fails";
    await cancel(run.id);
    const muchLater = 4_000_000_000;
    db.update(workflowSteps).set({ createdAt: muchLater }).where(eq(workflowSteps.tool, "cancel_run")).run();
    expect(read(run.id).steps.map(({ createdAt }) => createdAt)).toContain(muchLater);
    expect(getLatestWorkflowStepCreatedAt(run.id)).not.toBe(muchLater);
  });

  it("isn't a sign of the agent when it is tried again, and the clean-up goes on by itself", async () => {
    const stopBrowsers = vi.spyOn(browserTeardown, "stopRunOwnedBrowserSessions");
    const cleanup = (id: string) => readWorkflowTerminalLifecycle(read(id).config)!.cleanup;
    const lastSign = (id: string) => getWorkflowRunHeartbeatAtMs(read(id), getLatestWorkflowStepCreatedAt(id));
    const run = await start();
    host.state.listing = "fails";
    await cancel(run.id);
    await vi.waitFor(() => expect(cleanup(run.id)).toMatchObject({ requested: true, reason: "workflow_cancelled_resumable" }));
    const signBefore = lastSign(run.id);
    later(14 * MINUTE);
    await cancel(run.id);
    // Nobody waits for the last steps of a try.
    await vi.waitFor(() => expect(stopBrowsers).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lastSign(run.id)).toBe(signBefore);

    host.state.listing = "ok";
    host.state.capabilities = { guardedTermination: 1 };
    host.state.sessions.get(run.threadSlug)!.pending = null;
    await runWorkflowTerminalMaintenancePass();
    expect(host.state.ended).toMatchObject([{ id: `cli-agent:${run.threadSlug}`, body: { guard: { version: 1 } } }]);
    expect(cleanup(run.id).state).toBe("released");
  });

  it("doesn't end its session when RealTimeX names another thread for it", async () => {
    const run = await start();
    host.state.sessions.set(run.threadSlug, { pending: "turn-9", namedThread: "another-thread" });
    expect((await cancel(run.id)).agent).toBe("unknown");
    expect(host.state.ended).toEqual([]);
  });

  it.each([["ok", "ended", 1], ["fails", "unknown", 0]] as const)(
    "with a list that answers %s, the agent is %s and a reserved browser is released %i times", async (listing, agent, times) => {
      const release = vi.spyOn(snowballTarget, "releaseNetworkSnowballTargetForRun");
      const releaseResearch = vi.spyOn(researchTarget, "releaseContactWebResearchTargetFromRunConfig");
      // Before the release: after it, the next run may have the tab.
      const giveBackTab = vi.spyOn(researchTab, "giveBackResearchTab").mockImplementation(async () => {
        expect(releaseResearch).not.toHaveBeenCalled();
      });
      const stopBrowsers = vi.spyOn(browserTeardown, "stopRunOwnedBrowserSessions");
      const run = await start();
      const messages = host.state.sent.length;
      host.state.listing = listing;
      expect((await cancel(run.id)).agent).toBe(agent);
      expect(release).toHaveBeenCalledTimes(times);
      expect(releaseResearch).toHaveBeenCalledTimes(times);
      expect(giveBackTab.mock.calls.map(([id]) => id)).toEqual(times ? [run.id] : []);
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

    // RealTimeX names the session after all.
    updateWorkflowRun(run.id, { config: JSON.stringify({ ...config, rtxRuntimeSessionId: _id }) });
    expect(readCancelledAgent(read(run.id), read(run.id).steps)).toBe("unknown");
    expect((await cancel(run.id)).agent).toBe("ended");
  });

  it("isn't too late for a run whose message still waits for its turn in Signals", async () => {
    const first = await start();
    let free = () => {};
    const busy = runtimeSessions.withTerminalThreadAdmission("signals", first.threadSlug, () =>
      new Promise<void>((resolve) => { free = resolve; }));
    const starting = runTemplateViaRtx({ templateId, cannotWait: true }, process.env, host.fetchImpl);
    const own = () => db.select().from(workflowRuns).all().find(({ id }) => id !== first.id);
    await vi.waitFor(() => expect(readWorkflowTerminalLifecycle(own()?.config)?.dispatch.state).toBe("dispatching"));
    later(11 * MINUTE);
    expect((await cancel(own()!.id)).agent).toBe("no_session");
    const told = host.state.sent.length;
    free();
    await busy;
    expect(await starting).toMatchObject({ success: false });
    expect(host.state.sent.slice(told).filter(({ body }) => !body.skipTerminalDispatch)).toEqual([]);
    expect(own()).toMatchObject({
      status: "cancelled",
      errors: JSON.stringify(["The run ended before Signals handed it over, so no agent got it."]),
    });
    expect(readWorkflowTerminalLifecycle(own()!.config)?.dispatch.state).toBe("failed");
    expect(readCancelledAgent(read(own()!.id), read(own()!.id).steps)).toBeNull();
    // The conversation is as good as before.
    updateWorkflowRun(first.id, { status: "completed" });
    expect((await start({ cannotWait: true })).threadSlug).toBe(first.threadSlug);
  });

  it("sends nothing for a run that was ended for its silence while its message waited", async () => {
    const first = await start();
    let free = () => {};
    const busy = runtimeSessions.withTerminalThreadAdmission("signals", first.threadSlug, () =>
      new Promise<void>((resolve) => { free = resolve; }));
    const starting = runTemplateViaRtx({ templateId, cannotWait: true }, process.env, host.fetchImpl);
    const own = () => db.select().from(workflowRuns).all().find(({ id }) => id !== first.id);
    await vi.waitFor(() => expect(readWorkflowTerminalLifecycle(own()?.config)?.dispatch.state).toBe("dispatching"));
    updateWorkflowRun(own()!.id, { status: "failed", result: JSON.stringify({ timedOut: true }) });
    const told = host.state.sent.length;
    free();
    await busy;
    expect(await starting).toMatchObject({ success: false });
    expect(host.state.sent.slice(told).filter(({ body }) => !body.skipTerminalDispatch)).toEqual([]);
    expect(own()!.status).toBe("failed");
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

  it.each(["the recorded session is gone", "RealTimeX doesn't answer"])(
    "sends nobody to the agent of another unfinished run when %s", async (why) => {
      const run = await start();
      const joined = await start({ cannotWait: true });
      expect(joined.threadSlug).toBe(run.threadSlug);
      host.state.sessions.set(run.threadSlug, { id: "cli-agent:of-the-other-run", pending: "turn-9" });
      if (why === "RealTimeX doesn't answer") host.state.listing = "fails";
      expect((await cancel(run.id)).agent).toBe("shared");
      updateWorkflowRun(joined.id, { status: "completed" });
      expect((await cancel(run.id)).agent).toBe("unknown");
      expect(host.state.ended).toEqual([]);
    });

  it("doesn't know when RealTimeX didn't confirm the end, also if another run gets the conversation meanwhile", async () => {
    const run = await start();
    const other = await start();
    host.state.ending = "unconfirmed";
    host.state.whileEnding = () => void updateWorkflowRun(other.id, {
      config: JSON.stringify({ ...JSON.parse(read(other.id).config!), rtxWorkspaceSlug: "signals", rtxThreadSlug: run.threadSlug }),
    });
    expect((await cancel(run.id)).agent).toBe("unknown");
    expect(host.state.ended).toHaveLength(1);
    // By now, RealTimeX lists the session as closed.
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

  it("gives up a call that hangs after ten seconds, and the conversation is free again", async () => {
    const run = await start();
    host.state.ending = "hang";
    vi.useFakeTimers();
    // Node's own timer for this doesn't follow the clock of the test.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("The operation timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    let answer: Record<string, unknown> | null = null;
    let isFree = false;
    void cancel(run.id).then((given) => { answer = given; });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(host.state.ended).toHaveLength(1);
    const next = runtimeSessions.withTerminalThreadAdmission("signals", run.threadSlug, async () => { isFree = true; });
    const wasFreeBefore = isFree;
    await vi.advanceTimersByTimeAsync(2_000);
    const [answerInTime, wasFreeInTime] = [answer, isFree];
    // Before any check, so that a failure here doesn't hold up the tests that follow.
    host.state.giveUpEnding();
    await next;
    expect(wasFreeBefore).toBe(false);
    expect(answerInTime).toMatchObject({ status: "cancelled", agent: "unknown" });
    expect(wasFreeInTime).toBe(true);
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

  it("is loaded by the route of the click, and by nothing else", () => {
    const callers = readdirSync("src", { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => /\.tsx?$/.test(file) && !file.endsWith(".test.ts"))
      // Any way to load it has this name: a path of its neighbours and a dynamic import, too.
      .filter((file) => readFileSync(join("src", file), "utf8").includes("cancel-run-at-work"));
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
