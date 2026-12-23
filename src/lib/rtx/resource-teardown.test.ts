import { describe, expect, it, vi } from "vitest";
import {
  finalizeChatLinkedTerminalSession,
  formatAgentLaneTeardownNote,
  releaseAgentLaneResources,
  RESUMABLE_TERMINAL_RELEASE_REASON,
  scheduleTerminalSessionRelease,
  scheduleWorkflowTerminalSessionRelease,
  stopRunningRtxBrowserSessions,
  WORKFLOW_COMPLETED_TERMINAL_RELEASE_REASON,
} from "@/lib/rtx/resource-teardown";
import * as browserSessions from "@/lib/rtx/browser-sessions";
import liveOwnerList from "@/lib/rtx/host-fixtures/list-browser-sessions-owner.live.json";
import * as runtimeSessions from "@/lib/rtx/runtime-sessions";

describe("stopRunningRtxBrowserSessions", () => {
  it("stops the named sessions that may be running and nothing else (#388)", async () => {
    vi.spyOn(browserSessions, "listRtxBrowserSessions").mockResolvedValue([
      { sessionName: "named", running: true },
      { sessionName: "Named", running: true },
      { sessionName: "named-status-only", runtime: { status: "running" } },
      { sessionName: "named-unknown", status: "unknown", running: false },
      { sessionName: "named-stale", status: "stale", running: false },
      { sessionName: "named-stopped", running: false },
      { sessionName: "named-person", running: true, control: { mode: "person" } },
      { sessionName: "someone-else", running: true },
    ]);
    const stopSpy = vi
      .spyOn(browserSessions, "stopRtxBrowserSession")
      .mockResolvedValue({ success: true });

    await expect(
      stopRunningRtxBrowserSessions(
        {
          sessionNames: [
            "named",
            "named-status-only",
            "named-unknown",
            "named-stale",
            "named-stopped",
            "named-person",
          ],
        },
        { RTX_APP_ID: "app-1" },
      )
    ).resolves.toEqual({
      stopped: ["named", "named-status-only", "named-unknown"],
      failed: [],
    });

    expect(stopSpy).toHaveBeenCalledTimes(3);
  });

  it("keeps a borrowed session when every selector matches it", async () => {
    const thread = { workspaceSlug: "signals", threadSlug: "snowball" };
    vi.spyOn(browserSessions, "listRtxBrowserSessions").mockResolvedValue([
      { sessionName: "Borrowed-Event", running: true, owner: { kind: "agent", ...thread } },
      { sessionName: "research", running: true, owner: { kind: "agent", ...thread } },
    ]);
    const stop = vi.spyOn(browserSessions, "stopRtxBrowserSession").mockResolvedValue({ success: true });
    await expect(stopRunningRtxBrowserSessions({
      sessionNames: ["Borrowed-Event"], ownedByThread: thread,
      keepSessionNames: [" borrowed-event "],
    }, { RTX_APP_ID: "app-1" })).resolves.toEqual({ stopped: ["research"], failed: [] });
    expect(stop).toHaveBeenCalledExactlyOnceWith("research", expect.anything(), expect.anything());
  });

  it("retains the shared publish session even when explicitly requested", async () => {
    vi.spyOn(browserSessions, "listRtxBrowserSessions").mockResolvedValue([
      { sessionName: "network-snowball", running: true },
      { sessionName: "signals-publish", running: true },
    ]);
    const stopSpy = vi
      .spyOn(browserSessions, "stopRtxBrowserSession")
      .mockResolvedValue({ success: true });

    await expect(
      stopRunningRtxBrowserSessions(
        { sessionNames: ["signals-publish"] },
        { RTX_APP_ID: "app-1" }
      )
    ).resolves.toEqual({
      stopped: [],
      failed: [],
    });

    expect(stopSpy).not.toHaveBeenCalled();
  });
});

describe("stopRunningRtxBrowserSessions ownedByThread (#645)", () => {
  /** The trimmed live capture, with every session marked running so only ownership decides. */
  function liveSessionsAllRunning(): browserSessions.RtxBrowserSessionEntry[] {
    return structuredClone(liveOwnerList.sessions).map((entry) => ({ ...entry, running: true }));
  }
  const owned = liveOwnerList.sessions.find((entry) => entry.sessionName === "nurture-27-contact")!;
  const thread = { workspaceSlug: owned.owner.workspaceSlug!, threadSlug: owned.owner.threadSlug! };

  it("stops only running agent sessions created from the run's own workspace and thread", async () => {
    vi.spyOn(browserSessions, "listRtxBrowserSessions").mockResolvedValue([
      ...liveSessionsAllRunning(),
      // Same thread, but not an agent's: RealTimeX or an unknown caller made it. Kept.
      { sessionName: "same-thread-app", running: true, owner: { kind: "app", ...thread } },
      { sessionName: "same-thread-unknown", running: true, owner: { kind: "unknown", ...thread } },
      // Same thread, no owner recorded (host older than 1.2.67-dev). Kept.
      { sessionName: "same-thread-no-owner", running: true },
      // Same thread slug in another workspace. Kept.
      {
        sessionName: "other-workspace-same-thread",
        running: true,
        owner: { kind: "agent", workspaceSlug: "another-workspace", threadSlug: thread.threadSlug },
      },
      // The run's own, but already stopped. Nothing to stop.
      { sessionName: "same-thread-stopped", running: false, owner: { kind: "agent", ...thread } },
      // Even if the run's thread somehow owned signals-publish, it is never stopped.
      { sessionName: "signals-publish", running: true, owner: { kind: "agent", ...thread } },
    ]);
    const stopSpy = vi
      .spyOn(browserSessions, "stopRtxBrowserSession")
      .mockResolvedValue({ success: true });

    await expect(
      stopRunningRtxBrowserSessions({ ownedByThread: thread }, { RTX_APP_ID: "app-1" }),
    ).resolves.toEqual({ stopped: ["nurture-27-contact"], failed: [] });

    expect(stopSpy).toHaveBeenCalledOnce();
    expect(stopSpy).toHaveBeenCalledWith("nurture-27-contact", { RTX_APP_ID: "app-1" }, fetch);
  });

  it("stops nothing when the thread is blank", async () => {
    const listSpy = vi
      .spyOn(browserSessions, "listRtxBrowserSessions")
      .mockResolvedValue(liveSessionsAllRunning());
    const stopSpy = vi
      .spyOn(browserSessions, "stopRtxBrowserSession")
      .mockResolvedValue({ success: true });

    await expect(
      stopRunningRtxBrowserSessions(
        { ownedByThread: { workspaceSlug: thread.workspaceSlug, threadSlug: " " } },
        { RTX_APP_ID: "app-1" },
      ),
    ).resolves.toEqual({ stopped: [], failed: [] });

    expect(listSpy).not.toHaveBeenCalled();
    expect(stopSpy).not.toHaveBeenCalled();
  });
});

describe("releaseAgentLaneResources", () => {
  it("releases terminal and browser resources in parallel", async () => {
    const terminateSpy = vi
      .spyOn(runtimeSessions, "terminateTerminalRuntimeSession")
      .mockResolvedValue({ success: true, terminated: true });
    const browserSpy = vi
      .spyOn(browserSessions, "listRtxBrowserSessions")
      .mockResolvedValue([{ sessionName: "network-snowball", running: true }]);
    vi.spyOn(browserSessions, "stopRtxBrowserSession").mockResolvedValue({ success: true });

    const result = await releaseAgentLaneResources({
      terminalSessionId: "cli-agent:session-1",
      browserSessionNames: ["network-snowball"],
    });

    expect(terminateSpy).toHaveBeenCalledWith("cli-agent:session-1", process.env, fetch);
    expect(browserSpy).toHaveBeenCalled();
    expect(result.terminal).toEqual({ success: true, terminated: true });
    expect(result.browser.stopped).toEqual(["network-snowball"]);
  });
});

describe("formatAgentLaneTeardownNote", () => {
  it("summarizes terminal and browser teardown", () => {
    expect(
      formatAgentLaneTeardownNote({
        terminal: { success: true, terminated: true },
        browser: { stopped: ["network-snowball"], failed: [] },
      })
    ).toContain("Terminal session released.");
    expect(
      formatAgentLaneTeardownNote({
        terminal: { success: true, terminated: true },
        browser: { stopped: ["network-snowball"], failed: [] },
      })
    ).toContain("Browser sessions stopped: network-snowball.");
  });
});

describe("scheduleTerminalSessionRelease", () => {
  it("waits for idle before terminating on the next tick", async () => {
    vi.useFakeTimers();
    const waitSpy = vi
      .spyOn(runtimeSessions, "waitForTerminalSessionIdle")
      .mockResolvedValue({ idle: true });
    const terminateSpy = vi
      .spyOn(runtimeSessions, "terminateTerminalRuntimeSession")
      .mockResolvedValue({ success: true, terminated: true });

    const scheduled = scheduleTerminalSessionRelease("cli-agent:session-1");
    expect(scheduled).toEqual({ scheduled: true, sessionId: "cli-agent:session-1" });
    expect(terminateSpy).not.toHaveBeenCalled();

    await Promise.resolve();
    await vi.runAllTimersAsync();

    expect(waitSpy).toHaveBeenCalledWith("cli-agent:session-1", {
      env: process.env,
      fetchImpl: fetch,
      retryDelaysMs: expect.arrayContaining([250, 14_000]),
    });
    expect(terminateSpy).toHaveBeenCalledWith(
      "cli-agent:session-1",
      process.env,
      fetch,
      { reason: RESUMABLE_TERMINAL_RELEASE_REASON }
    );
    vi.useRealTimers();
  });

  it("skips terminate when the chat-linked turn is still busy", async () => {
    vi.useFakeTimers();
    vi.spyOn(runtimeSessions, "waitForTerminalSessionIdle").mockResolvedValue({
      idle: false,
      reason: "Chat-linked turn remained busy (capturing).",
    });
    const terminateSpy = vi
      .spyOn(runtimeSessions, "terminateTerminalRuntimeSession")
      .mockResolvedValue({ success: true, terminated: true });

    scheduleTerminalSessionRelease("cli-agent:session-1");
    await Promise.resolve();
    await vi.runAllTimersAsync();

    expect(terminateSpy).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("uses extended idle wait and workflow_completed_resumable for workflow completion", async () => {
    vi.useFakeTimers();
    const waitSpy = vi
      .spyOn(runtimeSessions, "waitForTerminalSessionIdle")
      .mockResolvedValue({ idle: true });
    const terminateSpy = vi
      .spyOn(runtimeSessions, "terminateTerminalRuntimeSession")
      .mockResolvedValue({ success: true, terminated: true });

    const scheduled = scheduleWorkflowTerminalSessionRelease("cli-agent:session-1");
    expect(scheduled).toEqual({ scheduled: true, sessionId: "cli-agent:session-1" });
    expect(scheduleWorkflowTerminalSessionRelease(null)).toEqual({
      scheduled: true,
      sessionId: null,
    });

    await Promise.resolve();
    await vi.runAllTimersAsync();

    expect(waitSpy).toHaveBeenCalledWith("cli-agent:session-1", {
      env: process.env,
      fetchImpl: fetch,
      retryDelaysMs: expect.arrayContaining([250, 14_000, 15_000, 90_000]),
    });
    expect(terminateSpy).toHaveBeenCalledWith(
      "cli-agent:session-1",
      process.env,
      fetch,
      { reason: WORKFLOW_COMPLETED_TERMINAL_RELEASE_REASON }
    );
    vi.useRealTimers();
  });
});

describe("finalizeChatLinkedTerminalSession", () => {
  it("schedules workflow terminal release, and neither lists nor stops a browser session", async () => {
    vi.useFakeTimers();
    const listSpy = vi.spyOn(browserSessions, "listRtxBrowserSessions").mockResolvedValue([]);
    listSpy.mockClear();
    const stopSpy = vi
      .spyOn(browserSessions, "stopRtxBrowserSession")
      .mockResolvedValue({ success: true });
    stopSpy.mockClear();
    const waitSpy = vi
      .spyOn(runtimeSessions, "waitForTerminalSessionIdle")
      .mockResolvedValue({ idle: true });
    const terminateSpy = vi
      .spyOn(runtimeSessions, "terminateTerminalRuntimeSession")
      .mockResolvedValue({
        success: true,
        terminated: true,
      });

    const result = await finalizeChatLinkedTerminalSession({
      terminalSessionId: "cli-agent:session-1",
    });

    expect(result.browserSessionTeardown).toEqual({ stopped: [], failed: [] });

    expect(result.terminalSessionTeardown).toEqual({
      scheduled: true,
      sessionId: "cli-agent:session-1",
    });

    await Promise.resolve();
    await vi.runAllTimersAsync();

    expect(waitSpy).toHaveBeenCalledWith("cli-agent:session-1", {
      env: process.env,
      fetchImpl: fetch,
      retryDelaysMs: expect.arrayContaining([250, 14_000, 15_000, 90_000]),
    });
    expect(terminateSpy).toHaveBeenCalledWith(
      "cli-agent:session-1",
      process.env,
      fetch,
      { reason: WORKFLOW_COMPLETED_TERMINAL_RELEASE_REASON }
    );
    // Also not later, from the scheduled release.
    expect(listSpy).not.toHaveBeenCalled();
    expect(stopSpy).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
