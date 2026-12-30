/** What a start of Signals does with the runs of an earlier one (#850). */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, createWorkflowStep, getWorkflowRun } from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import { seedTemplates } from "@/lib/db/seed-templates";
import { acquireSessionLease, getSessionLease } from "@/lib/leases/session-lease";
import * as platformTargets from "@/lib/platforms/platform-target-service";
import { STOPPED_BEFORE_HAND_OVER, sendMissedReports, settleAfterStop } from "@/lib/rtx/interrupted-runs";
import {
  initWorkflowTerminalCleanupReconciler,
  stopWorkflowTerminalCleanupReconciler,
} from "@/lib/rtx/workflow-terminal-reconciler-runner";
import * as briefFiles from "@/lib/rtx/workspace-brief-files";
import { dispatchWorkflowCascade } from "@/lib/workflows/chaining";
import * as researchTarget from "@/lib/workflows/contact-web-research-target";
import { readContinuation } from "@/lib/workflows/continuation";
import * as snowballTarget from "@/lib/workflows/network-snowball-target";
import { resetCoreTables } from "@/test/db";
import { createRunThreadHost, type RunThreadHost } from "@/test/run-thread-host";

const HOUR_S = 3600;
const nowS = () => Math.floor(Date.now() / 1000);

describe("after Signals was closed", () => {
  let storageDir = "";
  let host: RunThreadHost;
  let server: Server;

  beforeEach(async () => {
    resetCoreTables();
    seedTemplates();
    storageDir = mkdtempSync(join(tmpdir(), "signals-interrupted-runs-"));
    host = createRunThreadHost();
    // The other process asks the same RealTimeX as this one.
    server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const answer = await host.fetchImpl(`http://host${request.url}`, { method: request.method, body: body || undefined });
      response.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = String((server.address() as AddressInfo).port);
    const env = { RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: `http://127.0.0.1:${port}`, STORAGE_DIR: storageDir, PORT: port };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.stubGlobal("fetch", host.fetchImpl);
  });
  afterEach(() => {
    stopWorkflowTerminalCleanupReconciler();
    server.closeAllConnections();
    server.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(storageDir, { recursive: true, force: true });
  });

  const template = (name = "Top AI Influencers") => getSystemTemplateByName(name)!;
  const read = (id: string) => getWorkflowRun(id)!;
  const agentsTold = () => host.state.sent.filter(({ body }) => !body.skipTerminalDispatch).length;
  const reports = () => host.state.sent.filter(({ body }) => body.skipTerminalDispatch).map(({ threadSlug }) => threadSlug);
  const row = (config: object = {}, more: object = {}) => createWorkflowRun({
    templateId: template().id, workflowType: "agent", status: "running", trigger: "template",
    config: JSON.stringify({ _startedIn: "an earlier start", ...config }), ...more,
  });
  /** As a start stores it once the thread is chosen. */
  const inThread = (threadSlug: string) => ({ rtxWorkspaceSlug: "signals", rtxThreadSlug: threadSlug, rtxRuntimeSessionId: null });
  const endedRow = (threadSlug: string, config: object = {}, more: object = {}) =>
    row({ ...inThread(threadSlug), ...config }, { status: "completed", completedAt: nowS(), ...more });

  async function startSignals() {
    stopWorkflowTerminalCleanupReconciler();
    await initWorkflowTerminalCleanupReconciler();
  }
  /** Another Signals does this until the moment is reached, and is killed there. */
  async function closeSignalsWhile(what: string, id: string, isReached: () => boolean, moment = "host") {
    const child = spawn(process.execPath, [
      "node_modules/vite-node/vite-node.mjs", "--config", "vitest.config.ts", "src/test/stopped-run-child.ts", what, id, moment,
    ], { env: process.env });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
    const exited = once(child, "exit");
    try {
      await vi.waitFor(() => expect(isReached(), output).toBe(true), { timeout: 60_000, interval: 20 });
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  }
  async function startedEarlier() {
    const result = await runTemplateViaRtx({ templateId: template().id });
    if (!result.success) throw new Error(result.error);
    db.run(sql`UPDATE workflow_runs SET config = json_set(config, '$._startedIn', 'an earlier start') WHERE id = ${result.workflowRunId}`);
    return { id: result.workflowRunId, threadSlug: result.threadSlug! };
  }
  const runs = () => db.select().from(workflowRuns).all();
  const hasThread = () => runs().some(({ status, config }) => status === "running" && JSON.parse(config!).rtxThreadSlug);

  describe("in a process that is killed", () => {
    it.each([
      ["before it had a thread", "host", 0],
      ["when it had its thread", "brief", 1],
    ])("ends a run that was stopped %s, and offers to continue it", async (_when, moment, count) => {
      if (moment === "host") host.state.workspace = "hang";
      await closeSignalsWhile("start", template().id, () => moment === "host" ? host.state.reachedWorkspace : hasThread(), moment);
      const [run] = runs();
      expect(run).toMatchObject({ status: "running" });
      host.state.workspace = "ok";
      await startSignals();
      expect(read(run!.id)).toMatchObject({ status: "failed", errors: JSON.stringify([STOPPED_BEFORE_HAND_OVER]) });
      expect(readContinuation(read(run!.id)).offer).toEqual({ canContinue: true });
      await startSignals();
      expect(agentsTold()).toBe(0);
      expect(reports()).toHaveLength(count);
    });

    it("leaves a run whose message went out, and sends it no second time", async () => {
      host.state.sending = "hang";
      await closeSignalsWhile("start", template().id, () => agentsTold() === 1);
      host.state.sending = "ok";
      await startSignals();
      expect(runs()).toMatchObject([{ status: "running", errors: "[]" }]);
      expect(host.state.sent).toHaveLength(1);
    });

    it.each([
      ["before it had a thread", "host"],
      ["when it had its thread", "brief"],
    ])("starts the follow-on run of a completed run that was stopped %s, once", async (_when, moment) => {
      const parent = createWorkflowRun({ workflowType: "search", status: "completed" });
      const id = dispatchWorkflowCascade({
        parentRunId: parent.id, createdContactIds: [], overrideAction: "social_patrol", atRunEnd: true,
      }).childRunId!;
      db.update(workflowRuns).set({ createdAt: nowS() - 180 }).where(eq(workflowRuns.id, id)).run();
      if (moment === "host") host.state.workspace = "hang";
      await closeSignalsWhile("follow", id, () => moment === "host" ? host.state.reachedWorkspace : hasThread(), moment);
      expect(read(id).status).toBe("running");
      host.state.workspace = "ok";
      await startSignals();
      await vi.waitFor(() => expect(read(id).config).toContain('"rtxRuntimeSessionId":"cli-agent:'));
      await startSignals();
      expect(read(id).status).toBe("running");
      expect(agentsTold()).toBe(1);
    });

    it("sends the report of a run that was cancelled, once", async () => {
      const run = await startedEarlier();
      host.state.ending = "hang";
      await closeSignalsWhile("cancel", run.id, () => host.state.ended.length === 1);
      expect(read(run.id).status).toBe("cancelled");
      expect(reports()).toEqual([]);
      host.state.ending = "ok";
      await startSignals();
      await startSignals();
      expect(reports()).toEqual([run.threadSlug]);
    });

    it("sends no second report when the first one was on its way", async () => {
      const run = await startedEarlier();
      host.state.sending = "hang";
      await closeSignalsWhile("complete", run.id, () => reports().length === 1);
      expect(read(run.id).status).toBe("completed");
      host.state.sending = "ok";
      await startSignals();
      expect(reports()).toEqual([run.threadSlug]);
    });
  });

  it("gives back what a run held that wasn't handed over, and tells its conversation", async () => {
    const research = vi.spyOn(researchTarget, "releaseContactWebResearchTargetFromRunConfig");
    const snowball = vi.spyOn(snowballTarget, "releaseNetworkSnowballTargetForRun");
    const run = row({
      ...inThread("thread-a"), _runThread: { number: 1, claimedAt: 1 }, _writingScopeTokenHash: "a",
      _snowballIdentityScopeTokenHash: "b", cascadeConfig: { startedBy: "dispatch" },
    });
    settleAfterStop();
    expect(read(run.id).status).toBe("failed");
    expect(JSON.parse(read(run.id).config!)).not.toHaveProperty("_writingScopeTokenHash");
    expect(JSON.parse(read(run.id).config!)).not.toHaveProperty("_snowballIdentityScopeTokenHash");
    expect(JSON.parse(read(run.id).config!).cascadeConfig).toMatchObject({ startFailed: true });
    expect(research).toHaveBeenCalledWith(run.config);
    expect(snowball).toHaveBeenCalledWith(run.id);
    await sendMissedReports();
    expect(reports()).toEqual(["thread-a"]);
  });

  it.each([
    ["Network Snowball", () => ({ seedType: "topic_search", seedValue: "wooden toys" })],
    ["Contact Web Research", () => ({ contactId: createContact({ name: "Ada Example" }).id })],
  ])("gives back the browser that a %s run had really reserved, and its token", async (name, config) => {
    const connection = ensureBrowserConnection({ sessionName: "signals-publish" });
    const target = registerPlatformTarget({
      connectionId: connection.id, platform: "linkedin", kind: "profile", name: "/in/operator", handle: "/in/operator",
      capabilities: ["browse"], source: "test",
    });
    // Only the look at the browser is left out.
    vi.spyOn(platformTargets, "prepareCurrentPlatformTarget").mockImplementation(async ({ holder, intent, leaseTtlSeconds }) => ({
      targetId: target.id, platform: "linkedin", kind: "profile", sessionName: connection.sessionName,
      startUrl: "https://www.linkedin.com/in/operator", expectedHandle: "/in/operator", verified: true,
      verifiedHandle: "/in/operator", activation: { switched: false },
      lease: acquireSessionLease(connection.id, { holder: holder!, targetId: target.id, intent, ttlSeconds: leaseTtlSeconds }),
    }) as Awaited<ReturnType<typeof platformTargets.prepareCurrentPlatformTarget>>);
    const writeBrief = vi.spyOn(briefFiles, "writeRtxWorkspaceBriefFile").mockReturnValue(new Promise(() => {}));
    void runTemplateViaRtx({ templateId: template(name).id, config: config() });
    await vi.waitFor(() => expect(writeBrief).toHaveBeenCalled());
    const [run] = runs();
    const hasToken = () => "_snowballIdentityScopeTokenHash" in JSON.parse(read(run!.id).config!);
    expect(getSessionLease(connection.id)?.holder).toContain(run!.id);
    expect(hasToken()).toBe(name === "Network Snowball");
    db.run(sql`UPDATE workflow_runs SET config = json_set(config, '$._startedIn', 'an earlier start')`);
    settleAfterStop();
    expect(read(run!.id).status).toBe("failed");
    expect(getSessionLease(connection.id)).toBeUndefined();
    expect(hasToken()).toBe(false);
  });

  it("settles the other runs when one of them can't be settled", () => {
    const [first, second] = [row(), row()];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(researchTarget, "releaseContactWebResearchTargetFromRunConfig").mockImplementationOnce(() => {
      throw new Error("The lease can't be read");
    });
    settleAfterStop();
    expect([first, second].map(({ id }) => read(id).status).sort()).toEqual(["failed", "running"]);
    settleAfterStop();
    expect([first, second].map(({ id }) => read(id).status)).toEqual(["failed", "failed"]);
  });

  it("stores a follow-on run as not started, without its conversation, and ends one from before yesterday", () => {
    const config = { ...inThread("thread-a"), _runThread: { number: 1, claimedAt: 1 }, cascadeConfig: { startedBy: "run_end" } };
    const young = row(config);
    const old = row(config, { createdAt: nowS() - 25 * HOUR_S });
    settleAfterStop();
    expect(read(young.id)).toMatchObject({ status: "pending", startedAt: null });
    expect(JSON.parse(read(young.id).config!)).toEqual({ cascadeConfig: { startedBy: "run_end" } });
    expect(read(old.id).status).toBe("failed");
  });

  it.each([
    ["was handed over", { rtxTerminalLifecycle: {} }],
    ["has a session", { rtxRuntimeSessionId: "cli-agent:1" }],
    ["waits for its turn", { _waiting: { since: 1 } }],
    ["has no record of its start, like a sync", { _startedIn: undefined, syncSubType: "contacts" }],
    ["is a pipeline", { _startedIn: undefined, pipeline: { steps: [] }, rtxRuntimeSessionId: null }],
  ])("leaves a run that %s as it is", (_what, config) => {
    const run = row(config);
    settleAfterStop();
    expect(read(run.id)).toMatchObject({ status: "running", config: run.config });
  });

  it("leaves the runs of its own start, also from another copy of the module", async () => {
    host.state.workspace = "hang";
    void runTemplateViaRtx({ templateId: template().id });
    await vi.waitFor(() => expect(host.state.reachedWorkspace).toBe(true));
    const own = endedRow("thread-own", { _startedIn: JSON.parse(runs()[0]!.config!)._startedIn });
    vi.resetModules();
    const copy = await import("@/lib/rtx/interrupted-runs");
    copy.settleAfterStop();
    await copy.sendMissedReports();
    expect(runs().find(({ id }) => id !== own.id)?.status).toBe("running");
    expect(reports()).toEqual([]);
  });

  describe("the reports that it owes", () => {
    const failed = { status: "failed" };
    const accepted = { rtxTerminalLifecycle: { version: 1, dispatch: {
      generation: 1, attempt: 1, state: "accepted", startedAt: 1,
      routing: { runId: "r", workspaceSlug: "signals", threadSlug: "thread-a", briefPath: "b", message: "" },
    }, cleanup: { requested: false, state: "not_requested", reason: "workflow_completed_resumable", attempt: 0 } } };

    it.each([
      ["was cancelled", {}, { status: "cancelled" }, 1],
      ["failed at its agent", accepted, failed, 1],
      ["was ended for its silence", {}, { ...failed, result: JSON.stringify({ timedOut: true }) }, 1],
      ["failed after it had waited", { _waiting: { since: 1, behindRunId: null, start: {} } }, failed, 1],
      ["failed while its caller waited for the answer", {}, failed, 0],
      ["ended more than a day ago", {}, { completedAt: nowS() - 25 * HOUR_S }, 0],
      ["has no record of its start", { _startedIn: undefined }, {}, 0],
    ])("for a run that %s", async (_what, config, more, count) => {
      endedRow("thread-a", config, more);
      settleAfterStop();
      await sendMissedReports();
      expect(reports()).toHaveLength(count);
    });

    it.each(["dispatching", "uncertain"])("can be corrected later when an agent may have the run (%s)", async (state) => {
      const dispatch = { ...accepted.rtxTerminalLifecycle.dispatch, state };
      const waited = { _waiting: { since: 1, behindRunId: null, start: {} } };
      const { id } = endedRow("thread-a", { ...waited, rtxTerminalLifecycle: { ...accepted.rtxTerminalLifecycle, dispatch } }, failed);
      settleAfterStop();
      await sendMissedReports();
      expect(JSON.parse(read(id).steps[0]!.input!)).toMatchObject({ kind: "report", saidWatchdogFailed: true });
    });

    it.each(["posted", "sending", "unknown"])("isn't one whose record says %s", async (state) => {
      createWorkflowStep({
        workflowRunId: endedRow("thread-a").id, stepIndex: 0, stepType: "tool_call", status: "pending", tool: "completion_card",
        input: JSON.stringify({ kind: "report", thread: "run_thread", saidWatchdogFailed: false }),
        output: JSON.stringify({ state }), durationMs: 0,
      });
      settleAfterStop();
      await sendMissedReports();
      expect(reports()).toEqual([]);
    });

    it("go out five at a time and twenty for one start, the oldest first", async () => {
      const slugs = Array.from({ length: 22 }, (_, n) => `thread-${n}`);
      const now = nowS();
      for (const [n, slug] of [...slugs.entries()].reverse()) endedRow(slug, {}, { completedAt: now - 100 + n });
      settleAfterStop();
      await sendMissedReports();
      expect(reports()).toEqual(slugs.slice(0, 5));
      for (let pass = 0; pass < 5; pass++) await sendMissedReports();
      expect(reports()).toEqual(slugs.slice(0, 20));
      settleAfterStop();
      await sendMissedReports();
      expect(reports()).toEqual(slugs);
    });

    it("are tried three times over all starts while RealTimeX refuses them, one in a pass", async () => {
      endedRow("thread-a", {}, { completedAt: nowS() - 10 });
      endedRow("thread-b");
      const tried = () => vi.mocked(host.fetchImpl).mock.calls.map(([url]) => String(url).split("/").at(-1));
      host.state.sending = "refused";
      settleAfterStop();
      await sendMissedReports();
      expect(tried()).toEqual(["thread-a"]);
      settleAfterStop();
      for (let pass = 0; pass < 2; pass++) await sendMissedReports();
      expect(tried()).toEqual(["thread-a", "thread-a", "thread-a"]);
      host.state.sending = "ok";
      await sendMissedReports();
      expect(reports()).toEqual(["thread-b"]);
      settleAfterStop();
      await sendMissedReports();
      expect(reports()).toEqual(["thread-b"]);
    });

    it("are tried again for the thread that started the run, while the run's own thread has its report", async () => {
      const run = endedRow("thread-a", { _replyThread: { workspaceSlug: "signals", threadSlug: "thread-b" } });
      createWorkflowStep({
        workflowRunId: run.id, stepIndex: 0, stepType: "tool_call", status: "completed", tool: "completion_card",
        input: JSON.stringify({ kind: "report", thread: "run_thread", saidWatchdogFailed: false }),
        output: JSON.stringify({ state: "posted" }), durationMs: 0,
      });
      host.state.sending = "refused";
      settleAfterStop();
      await sendMissedReports();
      host.state.sending = "ok";
      await sendMissedReports();
      expect(reports()).toEqual(["thread-b"]);
    });

    it("stay owed without RealTimeX", async () => {
      endedRow("thread-a");
      settleAfterStop();
      vi.stubEnv("RTX_APP_ID", "");
      for (let pass = 0; pass < 4; pass++) await sendMissedReports();
      vi.stubEnv("RTX_APP_ID", "test-app-id");
      await sendMissedReports();
      expect(reports()).toEqual(["thread-a"]);
    });
  });
});
