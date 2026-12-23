import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/snowball-seed-scout/calendar-dispatch/route";
import { handleCompleteWorkflowRun } from "@/lib/agent-tools/handlers";
import { createTemplate, getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import * as completionThread from "@/lib/rtx/workflow-completion-thread";
import {
  beginWorkflowTerminalDispatch,
  writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import * as workflowEvents from "@/lib/webhooks/workflow-events";
import * as identityEvidence from "@/lib/workflows/snowball-identity-evidence";
import { resetCoreTables } from "@/test/db";

/**
 * #679: a Calendar task ends with its Network Snowball run. These tests play the dispatcher against
 * the real route and run records; only the hand-over to RealTimeX is replaced.
 */
const runTemplateViaRtx = vi.hoisted(() => vi.fn());
vi.mock("@/lib/agents/run-template-via-rtx", () => ({ runTemplateViaRtx }));

const TASK = "70e9bcc5-348f-49ff-a12a-4d99d8bc7838";
const RUN = `calendar-${TASK}`;
const START = new Date("2026-12-22T05:13:00Z").getTime();
const MINUTE = 60_000;

type Answer = {
  success: boolean;
  dispatchState: string;
  duplicate: boolean;
  calendarTaskAction?: string;
  calendarTaskError?: string;
};

async function send(): Promise<Answer> {
  const response = await POST(new NextRequest("http://127.0.0.1:3010/api/snowball-seed-scout/calendar-dispatch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      calendarEventUuid: "event-1",
      taskUuid: TASK,
      dispatchKind: "workflow.run",
      workflowTemplate: "Network Snowball",
      workflowRunConfig: { seedType: "source_url", focus: "all_connected" },
      queueMeta: { seedValue: "https://www.linkedin.com/posts/acme-1" },
    }),
  }));
  return await response.json() as Answer;
}

/** The hand-over ends with this state; the run is live, as after a real launch. */
function launchesAs(state: "accepted" | "uncertain") {
  runTemplateViaRtx.mockImplementation(async () => {
    const config = getWorkflowRun(RUN)!.config;
    const lifecycle = beginWorkflowTerminalDispatch(config, {
      runId: RUN, workspaceSlug: "signals", threadSlug: "research", briefPath: "brief.md", message: "launch",
    });
    lifecycle.dispatch.state = state;
    updateWorkflowRun(RUN, {
      status: "running",
      startedAt: Math.floor(Date.now() / 1000),
      config: writeWorkflowTerminalLifecycle(config, lifecycle),
    });
    return { success: true, workflowRunId: RUN, ...(state === "uncertain" ? { dispatchState: state } : {}) };
  });
}

describe("a Calendar task ends with its Network Snowball run (#679)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    resetCoreTables();
    runTemplateViaRtx.mockReset();
    createTemplate({
      name: "Network Snowball", templateType: "prospecting", status: "active", isSystem: 1,
      config: JSON.stringify({ networkSnowball: { version: 1 } }),
    });
  });
  afterEach(() => vi.useRealTimers());

  it.each(["accepted", "uncertain"] as const)("completes the task once a run with an %s launch has completed", async (state) => {
    launchesAs(state);
    expect(await send()).toMatchObject({ dispatchState: state, calendarTaskAction: "wait" });

    vi.setSystemTime(START + 2 * MINUTE);
    expect(await send()).toMatchObject({ duplicate: true, calendarTaskAction: "wait" });

    updateWorkflowRun(RUN, { status: "completed" });
    const answer = await send();
    expect(answer).toMatchObject({ success: true, dispatchState: "accepted", calendarTaskAction: "complete" });
    expect(answer).not.toHaveProperty("calendarTaskError");
    expect(runTemplateViaRtx).toHaveBeenCalledTimes(1);
  });

  it.each(["accepted", "uncertain"] as const)("fails the task with the run's reason when a run with an %s launch fails", async (state) => {
    launchesAs(state);
    await send();
    updateWorkflowRun(RUN, { status: "failed", errors: JSON.stringify(["The source page is not public"]) });
    expect(await send()).toMatchObject({
      success: false,
      calendarTaskAction: "fail",
      calendarTaskError: "The Network Snowball run failed: The source page is not public",
    });
  });

  it("fails the task at once when the run could not start", async () => {
    runTemplateViaRtx.mockImplementation(async () => {
      updateWorkflowRun(RUN, { status: "failed" });
      return { success: false, error: "LinkedIn browser target unavailable" };
    });
    expect(await send()).toMatchObject({
      dispatchState: "failed",
      calendarTaskAction: "fail",
      calendarTaskError: "The Network Snowball run failed: LinkedIn browser target unavailable",
    });
  });

  it("fails the task when the launch is refused before the run changes", async () => {
    runTemplateViaRtx.mockResolvedValue({ success: false, error: "Source links must be public" });
    expect(await send()).toMatchObject({
      success: false,
      dispatchState: "failed",
      calendarTaskAction: "fail",
      calendarTaskError: "The Network Snowball run failed: Source links must be public",
    });
  });

  it("fails the task when the run was cancelled", async () => {
    launchesAs("accepted");
    await send();
    updateWorkflowRun(RUN, { status: "cancelled" });
    expect(await send()).toMatchObject({
      calendarTaskAction: "fail",
      calendarTaskError: "The Network Snowball run was cancelled.",
    });
  });

  it("stops waiting after 12 minutes: a confirmed launch counts as done, an unconfirmed one as failed", async () => {
    launchesAs("accepted");
    await send();
    vi.setSystemTime(START + 12 * MINUTE - 1000);
    expect(await send()).toMatchObject({ calendarTaskAction: "wait" });
    vi.setSystemTime(START + 12 * MINUTE);
    expect(await send()).toMatchObject({ dispatchState: "accepted", calendarTaskAction: "complete" });

    resetCoreTables();
    createTemplate({
      name: "Network Snowball", templateType: "prospecting", status: "active", isSystem: 1,
      config: JSON.stringify({ networkSnowball: { version: 1 } }),
    });
    launchesAs("uncertain");
    await send();
    vi.setSystemTime(START + 24 * MINUTE);
    const answer = await send();
    expect(answer).toMatchObject({ success: false, dispatchState: "uncertain", calendarTaskAction: "fail" });
    expect(answer.calendarTaskError).toBe(
      "The start of the Network Snowball run was not confirmed within 12 minutes. The run may still have started. Check it in Signals.",
    );
    expect(answer.calendarTaskError).not.toContain("failed");
  });

  it("starts no second run while the first request is still starting it", async () => {
    let finishLaunch = () => {};
    runTemplateViaRtx.mockImplementation(() => new Promise((resolve) => {
      finishLaunch = () => {
        updateWorkflowRun(RUN, { status: "running" });
        resolve({ success: true });
      };
    }));
    const first = send();
    await vi.waitFor(() => expect(runTemplateViaRtx).toHaveBeenCalledTimes(1));
    expect(await send()).toMatchObject({
      success: false, duplicate: true, dispatchState: "uncertain", calendarTaskAction: "wait",
    });
    finishLaunch();
    expect(await first).toMatchObject({ dispatchState: "accepted", calendarTaskAction: "wait" });
    expect(runTemplateViaRtx).toHaveBeenCalledTimes(1);
  });

  // After a restart only the run record is left: no launch is in progress in the new process.
  describe("when Signals stopped during the first launch", () => {
    function runLeftBehind(status: "pending" | "running", handingOver = false) {
      const config = JSON.stringify({ networkSnowball: { version: 1 } });
      createWorkflowRun({
        id: RUN, templateId: getSystemTemplateByName("Network Snowball")!.id, workflowType: "search", trigger: "template",
        status, ...(status === "running" ? { startedAt: START / 1000 } : {}),
        config: handingOver ? writeWorkflowTerminalLifecycle(config, beginWorkflowTerminalDispatch(config, {
          runId: RUN, workspaceSlug: "signals", threadSlug: "research", briefPath: "brief.md", message: "launch",
        })) : config,
      });
    }

    it.each([
      ["before the hand-over", false],
      ["during the hand-over", true],
    ])("starts no second run for a run left running %s, and ends the task", async (_when, handingOver) => {
      runLeftBehind("running", handingOver);
      launchesAs("accepted");
      expect(await send()).toMatchObject({ duplicate: true, dispatchState: "uncertain", calendarTaskAction: "wait" });
      vi.setSystemTime(START + 12 * MINUTE);
      expect(await send()).toMatchObject({
        success: false,
        calendarTaskAction: "fail",
        calendarTaskError:
          "The start of the Network Snowball run was not confirmed within 12 minutes. The run may still have started. Check it in Signals.",
      });
      expect(runTemplateViaRtx).not.toHaveBeenCalled();
    });

    it("starts a run left pending once, because nothing had been handed over", async () => {
      runLeftBehind("pending");
      launchesAs("accepted");
      expect(await send()).toMatchObject({ duplicate: true, dispatchState: "accepted", calendarTaskAction: "wait" });
      expect(await send()).toMatchObject({ dispatchState: "accepted", calendarTaskAction: "wait" });
      expect(runTemplateViaRtx).toHaveBeenCalledTimes(1);
    });
  });

  it("gives the fail command a short message without characters a shell could act on", async () => {
    launchesAs("accepted");
    await send();
    updateWorkflowRun(RUN, {
      status: "failed",
      errors: JSON.stringify([`Can't read "Đặng's" page; $(touch x) \`id\`\n| & < > % ! \\ ${"é".repeat(600)}`]),
    });
    const { calendarTaskError } = await send();
    expect(calendarTaskError).toContain("Can t read Đặng s page; (touch x) id");
    expect(calendarTaskError).not.toMatch(/['"`$\\|&<>%!\n]/);
    expect([...calendarTaskError!].length).toBe(300);
  });
});

describe("the reason a failed Calendar task gives (#679)", () => {
  const BROWSER_WARNING = "No signed-in LinkedIn browser session is available";
  const REASON = "The source page is not public";

  beforeEach(() => {
    resetCoreTables();
    runTemplateViaRtx.mockReset();
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue({ emitted: false, reason: "test" } as never);
    vi.spyOn(completionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({ posted: false } as never);
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({ stopped: [], failed: [] });
    createTemplate({
      name: "Network Snowball", templateType: "prospecting", status: "active", isSystem: 1,
      config: JSON.stringify({ networkSnowball: { version: 1 } }),
    });
  });
  afterEach(() => vi.restoreAllMocks());

  /** An accepted Snowball run; `browserWarning` is what the launcher stores when it goes on without a signed-in browser. */
  async function startRun(options: { browserWarning?: boolean } = {}) {
    launchesAs("accepted");
    await send();
    updateWorkflowRun(RUN, {
      config: JSON.stringify({ ...JSON.parse(getWorkflowRun(RUN)!.config!), networkSnowball: { version: 1 } }),
      ...(options.browserWarning ? {
        errors: JSON.stringify([BROWSER_WARNING]),
        errorItems: 1,
        result: JSON.stringify({ partial: true, browserFallback: { code: "no_session", message: BROWSER_WARNING } }),
      } : {}),
    });
  }

  it("names the agent's error, not the launcher's earlier browser warning", async () => {
    await startRun({ browserWarning: true });
    await handleCompleteWorkflowRun({ runId: RUN, status: "failed", errors: [REASON] } as never);
    expect(JSON.parse(getWorkflowRun(RUN)!.errors!)).toEqual([BROWSER_WARNING, REASON]);
    expect(await send()).toMatchObject({
      calendarTaskAction: "fail", calendarTaskError: `The Network Snowball run failed: ${REASON}`,
    });
  });

  it("names the first line of the agent's summary when it reported no errors", async () => {
    await startRun();
    await handleCompleteWorkflowRun({ runId: RUN, status: "failed", summary: `${REASON}\nMore detail` } as never);
    expect(await send()).toMatchObject({
      calendarTaskAction: "fail", calendarTaskError: `The Network Snowball run failed: ${REASON}`,
    });
  });

  it("names the identity audit's violation, not a warning the agent reported with a completed run", async () => {
    vi.spyOn(identityEvidence, "auditSnowballLinkedInIdentityEvidence")
      .mockReturnValue({ auditedIdentityIds: [], errors: ["identity_evidence_missing"] } as never);
    await startRun();
    await handleCompleteWorkflowRun({ runId: RUN, status: "completed", errors: ["one avatar was not found"] } as never);
    expect(getWorkflowRun(RUN)!.status).toBe("failed");
    expect(await send()).toMatchObject({
      calendarTaskAction: "fail", calendarTaskError: "The Network Snowball run failed: identity_evidence_missing",
    });
  });

  it("says that no reason was recorded instead of 'is already failed'", async () => {
    await startRun();
    updateWorkflowRun(RUN, { status: "failed" });
    expect(await send()).toMatchObject({
      calendarTaskAction: "fail",
      calendarTaskError: "The Network Snowball run failed: no reason was recorded",
      error: `Workflow run ${RUN} is already failed`,
    });
  });
});
