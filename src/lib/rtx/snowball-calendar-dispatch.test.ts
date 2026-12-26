import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { resetCoreTables } from "@/test/db";
import { beginWorkflowTerminalDispatch, writeWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";
import {
  dispatchSnowballCalendarTask,
  SNOWBALL_CALENDAR_DISPATCH_CONFIG_KEY,
  snowballCalendarWorkflowRunId,
  type SnowballCalendarDispatchContext,
  type SnowballCalendarDispatchResult,
} from "@/lib/rtx/snowball-calendar-dispatch";

const mocks = vi.hoisted(() => ({
  runTemplateViaRtx: vi.fn(),
  resolveSignalsRtxWorkspaceSlug: vi.fn(async () => "signals"),
  resolveNetworkSnowballDispatchThread: vi.fn(async () => "network-snowball"),
  resolveActiveTerminalSessionIdForThread: vi.fn(async () => "cli-agent:dispatcher"),
  scheduleWorkflowTerminalSessionRelease: vi.fn(() => ({
    scheduled: true,
    sessionId: "cli-agent:dispatcher",
  })),
}));

vi.mock("@/lib/agents/run-template-via-rtx", () => ({
  runTemplateViaRtx: mocks.runTemplateViaRtx,
}));

vi.mock("@/lib/rtx/cli-provisioning", () => ({
  getSignalsRtxWorkspaceSlug: () => "signals",
  resolveSignalsRtxWorkspaceSlug: mocks.resolveSignalsRtxWorkspaceSlug,
  resolveNetworkSnowballDispatchThread: mocks.resolveNetworkSnowballDispatchThread,
}));

vi.mock("@/lib/rtx/runtime-sessions", () => ({
  resolveActiveTerminalSessionIdForThread: mocks.resolveActiveTerminalSessionIdForThread,
}));

vi.mock("@/lib/rtx/resource-teardown", () => ({
  scheduleWorkflowTerminalSessionRelease: mocks.scheduleWorkflowTerminalSessionRelease,
}));

const context: SnowballCalendarDispatchContext = {
  calendarEventUuid: "event-1",
  taskUuid: "70e9bcc5-348f-49ff-a12a-4d99d8bc7838",
  dispatchKind: "workflow.run",
  workflowTemplate: "Network Snowball",
  workflowRunConfig: {
    seedType: "event_url",
    seedValue: "https://www.linkedin.com/posts/acme-1",
    focus: "all_connected",
  },
};

function seedTemplate() {
  return createTemplate({
    name: "Network Snowball",
    templateType: "prospecting",
    status: "active",
    isSystem: 1,
    config: JSON.stringify({ networkSnowball: { version: 1 } }),
  });
}

function recordDispatch(runId: string, state: "accepted" | "uncertain" | "dispatching") {
  const run = getWorkflowRun(runId)!;
  const lifecycle = beginWorkflowTerminalDispatch(run.config, {
    runId, workspaceSlug: "signals", threadSlug: "research", briefPath: "brief.md", message: "launch",
  });
  lifecycle.dispatch.state = state;
  updateWorkflowRun(runId, { config: writeWorkflowTerminalLifecycle(run.config, lifecycle) });
}

describe("Snowball Calendar dispatch", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.clearAllMocks();
    mocks.resolveSignalsRtxWorkspaceSlug.mockResolvedValue("signals");
    mocks.resolveNetworkSnowballDispatchThread.mockResolvedValue("network-snowball");
    mocks.resolveActiveTerminalSessionIdForThread.mockResolvedValue("cli-agent:dispatcher");
    mocks.scheduleWorkflowTerminalSessionRelease.mockReturnValue({
      scheduled: true,
      sessionId: "cli-agent:dispatcher",
    });
  });

  it("launches once and leaves reporting and release to the assigned terminal", async () => {
    const template = seedTemplate();
    mocks.runTemplateViaRtx.mockImplementation(async (input: { existingRunId: string }) => {
      updateWorkflowRun(input.existingRunId, { status: "running" });
      recordDispatch(input.existingRunId, "accepted");
      return {
        success: true,
        workflowRunId: input.existingRunId,
        workspaceSlug: "signals",
        threadSlug: "network-snowball-workflow",
        threadPath: "/workspace/signals/t/network-snowball-workflow",
        workflowRun: getWorkflowRun(input.existingRunId),
      };
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true }), {
      status: 200,
    }));
    const fetchImpl = fetchMock as unknown as typeof fetch;

    const first = await dispatchSnowballCalendarTask(
      context,
      "http://127.0.0.1:3010",
      { RTX_API_BASE_URL: "http://127.0.0.1:3101" },
      fetchImpl,
    );

    const runId = snowballCalendarWorkflowRunId(context.taskUuid);
    expect(first).toMatchObject({
      success: true,
      workflowRunId: runId,
      workflowStatus: "running",
      duplicate: false,
      calendarTaskAcknowledged: false,
      dispatcherTerminalSessionId: null,
      dispatcherReleaseScheduled: false,
    });
    expect(mocks.runTemplateViaRtx).toHaveBeenCalledWith(
      expect.objectContaining({
        templateId: template.id,
        existingRunId: runId,
        cannotWait: true,
        signalsBaseUrl: "http://127.0.0.1:3010",
        config: expect.objectContaining({
          seedType: "source_url",
          seedValue: "https://linkedin.com/posts/acme-1",
          [SNOWBALL_CALENDAR_DISPATCH_CONFIG_KEY]: {
            version: 1,
            taskUuid: context.taskUuid,
            calendarEventUuid: context.calendarEventUuid,
          },
        }),
      }),
      expect.anything(),
      fetchImpl,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.scheduleWorkflowTerminalSessionRelease).not.toHaveBeenCalled();

    const repeated = await dispatchSnowballCalendarTask(
      context,
      "http://127.0.0.1:3010",
      { RTX_API_BASE_URL: "http://127.0.0.1:3101" },
      fetchImpl,
    );
    expect(repeated).toMatchObject({ success: true, duplicate: true, workflowRunId: runId });
    expect(mocks.runTemplateViaRtx).toHaveBeenCalledTimes(1);
  });

  it("returns launch failure for the terminal reporter without unauthenticated acknowledgement", async () => {
    seedTemplate();
    mocks.runTemplateViaRtx.mockImplementation(async (input: { existingRunId: string }) => {
      updateWorkflowRun(input.existingRunId, { status: "failed" });
      return {
        success: false,
        error: "LinkedIn browser target unavailable",
        errorCode: "snowball_browser_target_unavailable",
        httpStatus: 409,
        workflowRunId: input.existingRunId,
      };
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true }), {
      status: 200,
    }));
    const fetchImpl = fetchMock as unknown as typeof fetch;

    const result = await dispatchSnowballCalendarTask(
      context,
      "http://127.0.0.1:3010",
      { RTX_API_BASE_URL: "http://127.0.0.1:3101" },
      fetchImpl,
    );

    expect(result).toMatchObject({
      success: false,
      workflowStatus: "failed",
      calendarTaskAcknowledged: false,
      error: "LinkedIn browser target unavailable",
      dispatcherReleaseScheduled: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.scheduleWorkflowTerminalSessionRelease).not.toHaveBeenCalled();
  });

  it("never calls the unauthenticated Calendar webhook or tears down a dispatcher", async () => {
    seedTemplate();
    mocks.runTemplateViaRtx.mockImplementation(async (input: { existingRunId: string }) => {
      updateWorkflowRun(input.existingRunId, { status: "running" });
      return {
        success: true,
        workflowRunId: input.existingRunId,
        workspaceSlug: "signals",
        threadSlug: "network-snowball-workflow",
        threadPath: "/workspace/signals/t/network-snowball-workflow",
        workflowRun: getWorkflowRun(input.existingRunId),
      };
    });
    const fetchMock = vi.fn();
    const fetchImpl = fetchMock as unknown as typeof fetch;

    const result = await dispatchSnowballCalendarTask(
      context,
      "http://127.0.0.1:3010",
      { RTX_API_BASE_URL: "http://127.0.0.1:3101" },
      fetchImpl,
    );

    expect(result).toMatchObject({
      success: true,
      calendarTaskAcknowledged: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.scheduleWorkflowTerminalSessionRelease).not.toHaveBeenCalled();
  });

  it.each(["dispatching", "uncertain"] as const)("keeps a repeated %s launch unresolved", async (state) => {
    seedTemplate();
    mocks.runTemplateViaRtx.mockImplementation(async (input: { existingRunId: string }) => {
      updateWorkflowRun(input.existingRunId, { status: "failed" });
      recordDispatch(input.existingRunId, state);
      return { success: false, error: "Host delivery unknown", details: { dispatchState: "uncertain" } };
    });
    const first = await dispatchSnowballCalendarTask(context, "http://127.0.0.1:3010");
    expect(first).toMatchObject({ success: false, dispatchState: "uncertain" });
    const repeated = await dispatchSnowballCalendarTask(context, "http://127.0.0.1:3010");
    expect(repeated).toMatchObject({ success: false, duplicate: true, dispatchState: "uncertain" });
    expect(mocks.runTemplateViaRtx).toHaveBeenCalledTimes(1);
  });

  it("does not mistake a running reservation for durable terminal acceptance", async () => {
    seedTemplate();
    mocks.runTemplateViaRtx.mockImplementation(async (input: { existingRunId: string }) => {
      updateWorkflowRun(input.existingRunId, { status: "running" });
      return { success: true };
    });
    await dispatchSnowballCalendarTask(context, "http://127.0.0.1:3010");
    const repeated = await dispatchSnowballCalendarTask(context, "http://127.0.0.1:3010");
    expect(repeated).toMatchObject({ success: false, duplicate: true, dispatchState: "uncertain" });
    expect(mocks.runTemplateViaRtx).toHaveBeenCalledTimes(1);
  });
});

describe("deprecated Calendar dispatch response fields (#648)", () => {
  const DEPRECATED_FIELDS = {
    calendarTaskAcknowledged: false,
    dispatcherTerminalSessionId: null,
    dispatcherReleaseScheduled: false,
  };

  function deprecatedFields(result: Awaited<ReturnType<typeof dispatchSnowballCalendarTask>>) {
    return {
      calendarTaskAcknowledged: result.calendarTaskAcknowledged,
      dispatcherTerminalSessionId: result.dispatcherTerminalSessionId,
      dispatcherReleaseScheduled: result.dispatcherReleaseScheduled,
    };
  }

  beforeEach(() => {
    resetCoreTables();
    vi.clearAllMocks();
  });

  it("types the three as the literals false, null and false", () => {
    // Checked by `npm run typecheck`: widening any field type fails it.
    expectTypeOf<SnowballCalendarDispatchResult["calendarTaskAcknowledged"]>().toEqualTypeOf<false>();
    expectTypeOf<SnowballCalendarDispatchResult["dispatcherTerminalSessionId"]>().toEqualTypeOf<null>();
    expectTypeOf<SnowballCalendarDispatchResult["dispatcherReleaseScheduled"]>().toEqualTypeOf<false>();
  });

  it("keeps all three on every outcome: accepted, duplicate, failed, uncertain, missing template", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const env = { RTX_API_BASE_URL: "http://127.0.0.1:3101" };
    const results: Array<Awaited<ReturnType<typeof dispatchSnowballCalendarTask>>> = [];

    // No template seeded yet: the template-not-found path.
    results.push(await dispatchSnowballCalendarTask(context, "http://127.0.0.1:3010", env, fetchImpl));
    expect(results.at(-1)).toMatchObject({ success: false, dispatchState: "failed" });

    seedTemplate();
    const accepted = { ...context, taskUuid: "8c1f0f3e-7a43-4c7e-9a3f-2f7f6d1e0a01" };
    mocks.runTemplateViaRtx.mockImplementationOnce(async (input: { existingRunId: string }) => {
      updateWorkflowRun(input.existingRunId, { status: "running" });
      recordDispatch(input.existingRunId, "accepted");
      return { success: true, workflowRunId: input.existingRunId };
    });
    results.push(await dispatchSnowballCalendarTask(accepted, "http://127.0.0.1:3010", env, fetchImpl));
    expect(results.at(-1)).toMatchObject({ success: true, dispatchState: "accepted", duplicate: false });
    results.push(await dispatchSnowballCalendarTask(accepted, "http://127.0.0.1:3010", env, fetchImpl));
    expect(results.at(-1)).toMatchObject({ success: true, dispatchState: "accepted", duplicate: true });

    const failed = { ...context, taskUuid: "8c1f0f3e-7a43-4c7e-9a3f-2f7f6d1e0a02" };
    mocks.runTemplateViaRtx.mockImplementationOnce(async (input: { existingRunId: string }) => {
      updateWorkflowRun(input.existingRunId, { status: "failed" });
      return { success: false, error: "LinkedIn browser target unavailable" };
    });
    results.push(await dispatchSnowballCalendarTask(failed, "http://127.0.0.1:3010", env, fetchImpl));
    expect(results.at(-1)).toMatchObject({ success: false, dispatchState: "failed", duplicate: false });
    results.push(await dispatchSnowballCalendarTask(failed, "http://127.0.0.1:3010", env, fetchImpl));
    expect(results.at(-1)).toMatchObject({ success: false, duplicate: true });

    const uncertain = { ...context, taskUuid: "8c1f0f3e-7a43-4c7e-9a3f-2f7f6d1e0a03" };
    mocks.runTemplateViaRtx.mockResolvedValueOnce({ success: true, dispatchState: "uncertain" });
    results.push(await dispatchSnowballCalendarTask(uncertain, "http://127.0.0.1:3010", env, fetchImpl));
    expect(results.at(-1)).toMatchObject({ success: false, dispatchState: "uncertain" });

    expect(results).toHaveLength(6);
    for (const result of results) {
      expect(deprecatedFields(result)).toStrictEqual(DEPRECATED_FIELDS);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mocks.scheduleWorkflowTerminalSessionRelease).not.toHaveBeenCalled();
    expect(mocks.resolveActiveTerminalSessionIdForThread).not.toHaveBeenCalled();
  });
});

it("never reports a pending reservation or uncertain launch as successful execution", async () => {
  resetCoreTables(); seedTemplate();
  mocks.runTemplateViaRtx.mockResolvedValue({ success: true, dispatchState: "uncertain", workflowRunId: snowballCalendarWorkflowRunId(context.taskUuid) });
  const fetchImpl = vi.fn();
  const result = await dispatchSnowballCalendarTask(context, "http://127.0.0.1:3010", {}, fetchImpl);
  expect(result.success).toBe(false);
  expect(result.workflowStatus).toBe("pending");
  expect(result.calendarTaskAcknowledged).toBe(false);
  expect(fetchImpl).not.toHaveBeenCalled();
});
