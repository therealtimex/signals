/** The report of a nurture run goes once to its thread and to the one that started it (#553). */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createWorkflowRun, createWorkflowStep, getWorkflowRun, listWorkflowSteps, updateWorkflowRun } from "@/lib/db/queries/workflows";
import type { WorkflowRun } from "@/lib/db/types";
import { REPLY_THREAD_CONFIG_KEY, resolveReplyThread } from "@/lib/rtx/reply-thread";
import { postWorkflowCompletionThreadMessage } from "@/lib/rtx/workflow-completion-thread";
import { DISPATCH_LOST_SUMMARY } from "@/lib/rtx/workflow-run-watchdog-markers";
import { emitWorkflowCompletedEvent } from "@/lib/webhooks/workflow-events";
import { readCompletionCardStep } from "@/lib/workflows/completion-card-step";
import { buildContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { buildNurtureNextStepsView } from "@/lib/workflows/nurture-next-steps-view";
import { resetCoreTables } from "@/test/db";

const env = { RTX_APP_ID: "app-test", RTX_API_BASE_URL: "http://127.0.0.1:9" };
type Answer = () => Response | Promise<Response>;
const json = (body: unknown, status = 200): Answer => () => new Response(JSON.stringify(body), { status });

function rtx(answer: Answer) {
  const messages: Array<{ thread: string; text: string; body: Record<string, unknown> }> = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { message: string };
    messages.push({ thread: String(url).split("/cli/send-message/")[1]!, text: body.message, body });
    return answer();
  }) as unknown as typeof fetch;
  return { messages, impl };
}

function nurtureRun(config: Record<string, unknown> = {}, status: WorkflowRun["status"] = "completed") {
  return createWorkflowRun({
    workflowType: "agent", status,
    config: JSON.stringify({
      ...buildContactNurtureTemplateConfig(), rtxWorkspaceSlug: "signals", rtxThreadSlug: "own-thread", ...config,
    }),
  });
}
const post = (runId: string, impl: typeof fetch) =>
  postWorkflowCompletionThreadMessage(getWorkflowRun(runId)!, env, impl);
const cards = (runId: string) => listWorkflowSteps(runId).flatMap((step) => readCompletionCardStep(step) ?? []);

let storageDir = "";
beforeEach(() => {
  resetCoreTables();
  storageDir = mkdtempSync(join(tmpdir(), "signals-nurture-report-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(storageDir, { recursive: true, force: true });
});

describe("the report to a thread", () => {
  it("goes to the run's own thread as a note that starts no agent", async () => {
    const run = nurtureRun();
    const { messages, impl } = rtx(json({ success: true }));
    expect(await post(run.id, impl)).toEqual({ posted: true, state: "posted" });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      thread: "signals/own-thread", body: { skipTerminalDispatch: true, requireTerminalDispatch: false },
    });
    expect(messages[0]!.text).not.toContain("Lee Probe");
    expect(cards(run.id)).toEqual([{ kind: "report", thread: "run_thread", saidWatchdogFailed: false, runStatus: "completed", state: "posted" }]);
  });

  it("goes to the thread the run was started from, too", async () => {
    const run = nurtureRun({ [REPLY_THREAD_CONFIG_KEY]: { workspaceSlug: "signals", threadSlug: "starting-thread" } });
    const { messages, impl } = rtx(json({ success: false, error: "Thread not found" }, 404));
    expect(await post(run.id, impl)).toMatchObject({ posted: false, state: "refused", replyThread: { state: "refused" } });
    expect(messages.map(({ thread }) => thread)).toEqual(["signals/own-thread", "signals/starting-thread"]);
    expect(messages[1]!.text).toBe(messages[0]!.text);
    expect(buildNurtureNextStepsView(getWorkflowRun(run.id)!)!.report).toMatchObject({
      sent: true, isRunChangedSince: false,
      steps: [{ thread: "run_thread", state: "refused" }, { thread: "reply_thread", state: "refused" }],
    });
  });

  it("is sent once when two ends of the run are reported together", async () => {
    const run = nurtureRun();
    const { messages, impl } = rtx(json({ success: true }));
    await Promise.all([post(run.id, impl), post(run.id, impl)]);
    expect(messages).toHaveLength(1);
  });

  const failing = (code: string): Answer => () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code } }); };
  it.each([
    ["not found", json({ success: false }, 404), 2],
    ["not allowed", json({ success: false }, 403), 2],
    ["no connection", failing("ECONNREFUSED"), 2],
    ["delivery not confirmed", json({ success: false, status: "delivery_unknown" }, 409), 1],
    ["server error", json({ success: false }, 500), 1],
    ["success: false", json({ success: false }), 1],
    ["connection lost", failing("ECONNRESET"), 1],
  ])("is sent again only after a certain no: %s", async (_name, answer, sends) => {
    const run = nurtureRun();
    const { messages, impl } = rtx(answer);
    await post(run.id, impl);
    await post(run.id, impl);
    expect(messages).toHaveLength(sends);
    expect(cards(run.id)).toMatchObject([{ state: sends === 2 ? "refused" : "unknown" }]);
  });

  it("isn't sent again after a stop between the claim and the answer", async () => {
    const run = nurtureRun();
    let release = () => {};
    const { messages, impl } = rtx(() => new Promise<Response>((resolve) => {
      release = () => resolve(new Response(JSON.stringify({ success: true })));
    }));
    const first = post(run.id, impl);
    expect(cards(run.id)).toMatchObject([{ state: "sending" }]);
    expect(await post(run.id, impl)).toEqual({ posted: false, state: "sending" });
    release();
    await first;
    expect(messages).toHaveLength(1);
  });
});

describe("the correction", () => {
  const lost = { errorCode: "dispatch_lost", dispatchLost: true, summary: DISPATCH_LOST_SUMMARY };
  async function failThenReport(firstAnswer: Answer) {
    const run = nurtureRun({}, "running");
    updateWorkflowRun(run.id, { status: "failed", result: JSON.stringify(lost) });
    const first = rtx(firstAnswer);
    await post(run.id, first.impl);
    const later = rtx(json({ success: true }));
    vi.stubEnv("RTX_APP_ID", env.RTX_APP_ID);
    vi.stubEnv("RTX_API_BASE_URL", env.RTX_API_BASE_URL);
    vi.stubGlobal("fetch", later.impl);
    for (let count = 0; count < 2; count += 1) {
      await invokeAgentTool("complete_workflow_run", { runId: run.id, status: "completed" });
    }
    return { first: first.messages, later: later.messages.filter(({ thread }) => thread), run };
  }

  it.each([["arrived", json({ success: true })], ["may have arrived", json({ success: false }, 500)]])(
    "follows once when the message that the run failed %s", async (_name, answer) => {
      const { first, later } = await failThenReport(answer);
      expect(first).toHaveLength(1);
      expect(first[0]!.text).toContain("**failed**");
      expect(first[0]!.text).toContain("\nIts agent didn't report back.\n");
      expect(later).toHaveLength(1);
      expect(later[0]!.text).toContain("**Contact Relationship Nurture: corrected report**");
      expect(later[0]!.text).toContain("**completed**");
      expect(later[0]!.text).not.toContain("Its agent didn't report back.");
    });

  // 0.2.46 recorded one report, as sent to the named thread, also when that was the run's own.
  const reportedBefore = (saidWatchdogFailed: boolean, state: string) => {
    const run = nurtureRun({ [REPLY_THREAD_CONFIG_KEY]: { workspaceSlug: "signals", threadSlug: "own-thread" } });
    updateWorkflowRun(run.id, { result: JSON.stringify(saidWatchdogFailed ? { watchdogReleaseOverruled: { code: "dispatch_lost" } } : {}) });
    createWorkflowStep({
      workflowRunId: run.id, stepIndex: 0, stepType: "tool_call", tool: "completion_card", durationMs: 0,
      status: state === "refused" ? "failed" : "completed", output: JSON.stringify({ state }),
      input: JSON.stringify({ kind: "report", thread: "reply_thread", saidWatchdogFailed, runStatus: saidWatchdogFailed ? "failed" : "completed" }),
    });
    return run;
  };
  it.each([
    ["nothing after a report that arrived", false, "posted", []],
    ["the report after one that was refused", false, "refused", ["report"]],
    ["the correction after one that said the run had failed", true, "posted", ["corrected report"]],
  ] as const)("knows a report of 0.2.46 to the run's own thread: %s", async (_name, saidFailed, state, expected) => {
    const run = reportedBefore(saidFailed, state);
    const { messages, impl } = rtx(json({ success: true }));
    await post(run.id, impl);
    await post(run.id, impl);
    expect(messages.map(({ thread, text }) => [thread, text.split("\n")[0]])).toEqual(
      expected.map((kind) => ["signals/own-thread", `**Contact Relationship Nurture: ${kind}**`]));
  });

  it("doesn't follow a failure that the agent itself reported, and the run page tells of the change", async () => {
    const run = nurtureRun({}, "running");
    const { messages, impl } = rtx(json({ success: true }));
    vi.stubEnv("RTX_APP_ID", env.RTX_APP_ID);
    vi.stubEnv("RTX_API_BASE_URL", env.RTX_API_BASE_URL);
    vi.stubGlobal("fetch", impl);
    const isChanged = () => (buildNurtureNextStepsView(getWorkflowRun(run.id)!)!.report as { isRunChangedSince: boolean }).isRunChangedSince;
    await invokeAgentTool("complete_workflow_run", { runId: run.id, status: "failed" });
    expect(isChanged()).toBe(false);
    await invokeAgentTool("complete_workflow_run", { runId: run.id, status: "completed" });
    const sent = messages.filter(({ thread }) => thread);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("**failed**. That is the state of the run. It doesn't mean that a message was sent.\n\n");
    expect(getWorkflowRun(run.id)!.status).toBe("completed");
    expect(isChanged()).toBe(true);
  });

  it("corrects nothing when that message never arrived", async () => {
    const { later, run } = await failThenReport(json({ success: false }, 404));
    expect(later).toHaveLength(1);
    expect(later[0]!.text).toContain("**Contact Relationship Nurture: report**");
    expect(cards(run.id)).toEqual([{ kind: "report", thread: "run_thread", saidWatchdogFailed: false, runStatus: "completed", state: "posted" }]);
  });
});

describe("the thread that starts a run", () => {
  const found = json({ thread: { slug: "t" } });
  const resolve = (input: Parameters<typeof resolveReplyThread>[0], answer: Answer = found) => {
    const impl = vi.fn(async () => answer()) as unknown as typeof fetch;
    return resolveReplyThread(input, "signals", env, impl).then((result) => ({ result, impl }));
  };

  it("is used when RealTimeX finds it in the linked workspace", async () => {
    for (const input of [{ threadSlug: "mine" }, { workspaceSlug: "signals", threadSlug: " mine " }]) {
      expect((await resolve(input)).result).toEqual({
        thread: { workspaceSlug: "signals", threadSlug: "mine" }, choice: { reportGoesTo: "reply_thread" },
      });
    }
  });

  it.each([
    ["invalid", { threadSlug: " " }, found, 0],
    ["other_workspace", { workspaceSlug: "other", threadSlug: "mine" }, found, 0],
    ["not_found", { threadSlug: "mine" }, json({}, 404), 1],
    ["not_confirmed", { threadSlug: "mine" }, json({}, 500), 1],
  ] as const)("is ignored with a reason: %s", async (ignored, input, answer, calls) => {
    const { result, impl } = await resolve(input, answer);
    expect(result).toEqual({ thread: null, choice: { reportGoesTo: "run_thread", ignored } });
    expect(impl).toHaveBeenCalledTimes(calls);
  });

  it("is no topic when nobody named one", async () => {
    expect((await resolve(undefined)).result).toEqual({ thread: null, choice: { reportGoesTo: "run_thread" } });
  });
});

describe("the event for webhooks and the orchestrator", () => {
  it("carries the report of a nurture run instead of the agent's summary, and another run's summary as it is", async () => {
    vi.stubEnv("RTX_APP_ID", "");
    const nurture = nurtureRun();
    const other = createWorkflowRun({ workflowType: "enrich", status: "completed" });
    const event = async (runId: string) =>
      JSON.stringify(await emitWorkflowCompletedEvent(runId, { summary: "Lee Probe wrote: no budget." }));
    expect(await event(nurture.id)).not.toContain("Lee Probe");
    expect(await event(nurture.id)).toContain("This is a report from Signals. It asks for nothing.");
    expect(await event(other.id)).toContain("Lee Probe wrote: no budget.");
  });
});
