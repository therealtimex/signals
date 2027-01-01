import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { workflowRuns } from "@/lib/db/schema";
import { createContact } from "@/lib/db/queries/contacts";
import {
  createWorkflowRun,
  createWorkflowStep,
  failActiveWorkflowRunIfUnchanged,
  getWorkflowRun,
  listWorkflowSteps,
} from "@/lib/db/queries/workflows";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { CONTACT_WEB_RESEARCH_TEMPLATE_NAME, seedTemplates } from "@/lib/db/seed-templates";
import { getContactWebResearchState } from "@/lib/contacts/web-research-state";
import * as workflowCompletionThread from "@/lib/rtx/workflow-completion-thread";
import * as terminalReconciler from "@/lib/rtx/workflow-terminal-reconciler";
import {
  beginWorkflowTerminalDispatch,
  readWorkflowTerminalLifecycle,
  settleWorkflowTerminalDispatch,
  writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import {
  DEFAULT_WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS,
  WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_ENV,
  getWorkflowRunHeartbeatAtMs,
  isWorkflowRunDispatchLivenessExpired,
  releaseLostWorkflowDispatch,
  releaseLostWorkflowDispatches,
  releaseStaleWorkflowTerminalRuns,
  releaseTimedOutWorkflowTerminalRun,
  resolveWorkflowDispatchLivenessTimeoutMs,
} from "@/lib/rtx/workflow-run-terminal-watchdog";
import {
  initWorkflowTerminalCleanupReconciler,
  runWorkflowTerminalMaintenancePass,
  stopWorkflowTerminalCleanupReconciler,
} from "@/lib/rtx/workflow-terminal-reconciler-runner";
import { resetRtxBootstrapState } from "@/lib/rtx/bootstrap";
import { buildContactWebResearchTemplateConfig } from "@/lib/workflows/contact-web-research";
import * as researchTab from "@/lib/workflows/contact-web-research-tab";
import { buildNetworkSnowballTemplateConfig } from "@/lib/workflows/network-snowball";
import {
  ensureBrowserConnection,
  registerPlatformTarget,
} from "@/lib/db/queries/platform-targets";
import { acquireSessionLease, getSessionLeaseById } from "@/lib/leases/session-lease";
import { resetCoreTables } from "@/test/db";

// Run writes pass through, but one test can run code just before the next one: the barrier that
// lets a second release read a run before the first release writes it.
const barrier = vi.hoisted(() => ({ beforeRunWrite: null as null | (() => void) }));
vi.mock("@/lib/db/queries/workflows", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/queries/workflows")>();
  const hooked =
    <A extends unknown[], R>(write: (...args: A) => R) =>
    (...args: A): R => {
      const before = barrier.beforeRunWrite;
      barrier.beforeRunWrite = null;
      before?.();
      return write(...args);
    };
  return {
    ...actual,
    updateWorkflowRun: hooked(actual.updateWorkflowRun),
    failActiveWorkflowRunIfUnchanged: hooked(actual.failActiveWorkflowRunIfUnchanged),
  };
});

/**
 * #572: a Contact Web Research run that never calls `complete_workflow_run` and shows no heartbeat
 * must fail as `dispatch_lost`, so its contact can be researched again.
 */

const RTX_ENV = {
  RTX_APP_ID: "signals",
  RTX_API_BASE_URL: "http://127.0.0.1:3001",
};

const minutesAgoSec = (minutes: number) => Math.floor(Date.now() / 1000) - minutes * 60;

/** Force timestamps the query helpers would otherwise stamp with "now". */
function backdate(runId: string, fields: { createdAt?: number; updatedAt?: number }) {
  db.update(workflowRuns).set(fields).where(eq(workflowRuns.id, runId)).run();
}

function sessionsFetch(sessions: Array<Record<string, unknown>>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/cli/list-terminal-sessions")) {
      return new Response(JSON.stringify({ success: true, sessions }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: false }), { status: 500 });
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

function sentMessages(fetchImpl: ReturnType<typeof vi.fn>) {
  return fetchImpl.mock.calls.filter(([request]) =>
    String(request).includes("/cli/send-message/"),
  );
}

describe("Contact Web Research dispatch-liveness watchdog (#572)", () => {
  let templateId: string;

  beforeEach(() => {
    resetCoreTables();
    vi.restoreAllMocks();
    seedTemplates();
    templateId = getSystemTemplateByName(CONTACT_WEB_RESEARCH_TEMPLATE_NAME)!.id;
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
  });

  /** A research run accepted by RTX `minutes` ago that has not been heard from since. */
  function acceptedResearchRun(
    contactId: string,
    minutes: number,
    sessionId = `cli-agent:${contactId}`,
    extraConfig: Record<string, unknown> = {},
  ) {
    const at = minutesAgoSec(minutes);
    const baseConfig = {
      ...buildContactWebResearchTemplateConfig(),
      contactId,
      rtxWorkspaceSlug: "signals",
      rtxThreadSlug: "contact-enrich-profile",
      rtxRuntimeSessionId: sessionId,
      ...extraConfig,
    };
    const lifecycle = settleWorkflowTerminalDispatch(
      beginWorkflowTerminalDispatch(
        "{}",
        {
          runId: "pending-id",
          workspaceSlug: "signals",
          threadSlug: "contact-enrich-profile",
          briefPath: "/tmp/brief.md",
          message: "Run",
        },
        at * 1000,
      ),
      { state: "accepted", descriptor: { id: sessionId } },
      at * 1000,
    );
    const run = createWorkflowRun({
      templateId,
      workflowType: "enrich",
      status: "running",
      trigger: "template",
      startedAt: at,
      config: writeWorkflowTerminalLifecycle(JSON.stringify(baseConfig), lifecycle),
    });
    backdate(run.id, { createdAt: at, updatedAt: at });
    return getWorkflowRun(run.id)!;
  }

  it("uses a 15-minute default and honours the env override", () => {
    expect(DEFAULT_WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS).toBe(15 * 60 * 1000);
    expect(WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_ENV).toBe("WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS");
    expect(resolveWorkflowDispatchLivenessTimeoutMs({})).toBe(15 * 60 * 1000);
    expect(
      resolveWorkflowDispatchLivenessTimeoutMs({ WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS: "" }),
    ).toBe(15 * 60 * 1000);
    expect(
      resolveWorkflowDispatchLivenessTimeoutMs({ WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS: "nope" }),
    ).toBe(15 * 60 * 1000);
    expect(
      resolveWorkflowDispatchLivenessTimeoutMs({ WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS: "0" }),
    ).toBe(15 * 60 * 1000);
    expect(
      resolveWorkflowDispatchLivenessTimeoutMs({ WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS: "60000" }),
    ).toBe(60_000);
  });

  it("takes the newest of row, step and dispatch timestamps as the heartbeat", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const run = {
      config: "{}",
      createdAt: nowSec - 3600,
      startedAt: nowSec - 3600,
      updatedAt: nowSec - 1800,
    };
    expect(getWorkflowRunHeartbeatAtMs(run)).toBe((nowSec - 1800) * 1000);
    expect(getWorkflowRunHeartbeatAtMs(run, nowSec - 60)).toBe((nowSec - 60) * 1000);
    expect(
      isWorkflowRunDispatchLivenessExpired({ ...run, status: "running" }, nowSec - 60),
    ).toBe(false);
    expect(isWorkflowRunDispatchLivenessExpired({ ...run, status: "running" }, null)).toBe(true);
    expect(isWorkflowRunDispatchLivenessExpired({ ...run, status: "completed" }, null)).toBe(
      false,
    );
  });

  it("fails a timed-out running run as dispatch_lost and clears the contact's pending state", async () => {
    const contact = createContact({ name: "Stuck Running" });
    const run = acceptedResearchRun(contact.id, 20);
    expect(getContactWebResearchState(contact.id).status).toBe("pending");
    // The thread shows `idle, activeSessionCount: 0`.
    const fetchImpl = sessionsFetch([]);

    const sweep = await releaseLostWorkflowDispatches(RTX_ENV, fetchImpl);

    expect(sweep.released).toEqual([run.id]);
    const failed = getWorkflowRun(run.id);
    expect(failed).toMatchObject({ status: "failed", completedAt: expect.any(Number) });
    expect(JSON.parse(failed?.result ?? "{}")).toMatchObject({
      errorCode: "dispatch_lost",
      dispatchLost: true,
      livenessTimeoutMs: 15 * 60 * 1000,
    });
    expect(JSON.parse(failed?.errors ?? "[]")[0]).toMatch(/^dispatch_lost:/);
    expect(listWorkflowSteps(run.id)).toEqual([
      expect.objectContaining({
        tool: "workflow_dispatch_watchdog",
        status: "failed",
        output: expect.stringContaining('"code":"dispatch_lost"'),
      }),
    ]);
    expect(readWorkflowTerminalLifecycle(failed?.config)?.cleanup).toMatchObject({
      requested: true,
      reason: "workflow_dispatch_lost_resumable",
    });
    expect(getContactWebResearchState(contact.id)).toMatchObject({
      status: "failed",
      errorCode: "dispatch_lost",
      workflowRunId: run.id,
    });
    // Liveness is read with one GET; the watchdog never sends anything to a terminal.
    expect(sentMessages(fetchImpl)).toHaveLength(0);
  });

  it("fails a timed-out pending run that never reached a terminal, without asking RTX", async () => {
    const contact = createContact({ name: "Stuck Pending" });
    const at = minutesAgoSec(30);
    const run = createWorkflowRun({
      templateId,
      workflowType: "enrich",
      status: "pending",
      trigger: "template",
      config: JSON.stringify({ ...buildContactWebResearchTemplateConfig(), contactId: contact.id }),
    });
    backdate(run.id, { createdAt: at, updatedAt: at });
    expect(getContactWebResearchState(contact.id).status).toBe("pending");
    const fetchImpl = sessionsFetch([]);

    const sweep = await releaseLostWorkflowDispatches(RTX_ENV, fetchImpl);

    expect(sweep.released).toEqual([run.id]);
    expect(getWorkflowRun(run.id)?.status).toBe("failed");
    expect(getContactWebResearchState(contact.id)).toMatchObject({
      status: "failed",
      errorCode: "dispatch_lost",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("leaves runs inside the window alone and uses the configured timeout", async () => {
    const contact = createContact({ name: "Healthy Run" });
    const run = acceptedResearchRun(contact.id, 5);
    const fetchImpl = sessionsFetch([]);

    const withDefault = await releaseLostWorkflowDispatches(RTX_ENV, fetchImpl);
    expect(withDefault).toMatchObject({
      released: [],
      skipped: [{ runId: run.id, reason: "heartbeat_recent" }],
    });
    expect(getWorkflowRun(run.id)?.status).toBe("running");

    const withShortTimeout = await releaseLostWorkflowDispatches(
      { ...RTX_ENV, WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS: String(2 * 60 * 1000) },
      fetchImpl,
    );
    expect(withShortTimeout.released).toEqual([run.id]);
    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")).toMatchObject({
      errorCode: "dispatch_lost",
      livenessTimeoutMs: 2 * 60 * 1000,
    });
  });

  it("counts a recent workflow step as a heartbeat", async () => {
    const contact = createContact({ name: "Reporting Progress" });
    const run = acceptedResearchRun(contact.id, 40);
    createWorkflowStep({
      workflowRunId: run.id,
      stepIndex: 0,
      stepType: "tool_call",
      status: "completed",
      tool: "enrich_contact",
      durationMs: 0,
    });

    const sweep = await releaseLostWorkflowDispatches(RTX_ENV, sessionsFetch([]));

    expect(sweep.released).toEqual([]);
    expect(getWorkflowRun(run.id)?.status).toBe("running");
  });

  it("keeps a quiet run whose own terminal session is still busy on it", async () => {
    const contact = createContact({ name: "Slow But Alive" });
    const run = acceptedResearchRun(contact.id, 20, "cli-agent:busy");
    const fetchImpl = sessionsFetch([
      {
        id: "cli-agent:busy",
        status: "running",
        workspaceSlug: "signals",
        threadSlug: "contact-enrich-profile",
        chatLinkedTurnStateKnown: true,
        chatLinkedPendingTurn: { id: "turn-1", state: "capturing" },
      },
    ]);

    const sweep = await releaseLostWorkflowDispatches(RTX_ENV, fetchImpl);

    expect(sweep.skipped).toEqual([{ runId: run.id, reason: "terminal_busy" }]);
    expect(getWorkflowRun(run.id)?.status).toBe("running");
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("threadSlug=contact-enrich-profile");
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: "GET" });
  });

  describe("two runs in one terminal session (#556)", () => {
    // RealTimeX hands the newer run to the agent at once and then names only its turn, whether the
    // older run is over or the agent has both in hand.
    const session = (pendingTurn: Record<string, unknown> | null) => ({
      id: "cli-agent:shared",
      status: "running",
      chatLinkedTurnStateKnown: true,
      chatLinkedPendingTurn: pendingTurn,
      chatLinkedQueuedTurns: [],
    });
    const newerTurn = { id: "turn-newer", state: "dispatched" };

    it("keeps the older run while the agent works, and asks once for both", async () => {
      const older = acceptedResearchRun(createContact({ name: "Older" }).id, 30, "cli-agent:shared");
      const newer = acceptedResearchRun(createContact({ name: "Newer" }).id, 18, "cli-agent:shared");
      const fetchImpl = sessionsFetch([session(newerTurn)]);

      const sweep = await releaseLostWorkflowDispatches(RTX_ENV, fetchImpl);

      expect(sweep.released).toEqual([]);
      expect(sweep.skipped).toEqual([
        { runId: older.id, reason: "terminal_busy" },
        { runId: newer.id, reason: "terminal_busy" },
      ]);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("ends the older run once the session is idle, although the newer one is still open", async () => {
      const older = acceptedResearchRun(createContact({ name: "Older" }).id, 30, "cli-agent:shared");
      const newer = acceptedResearchRun(createContact({ name: "Newer" }).id, 5, "cli-agent:shared");

      const sweep = await releaseLostWorkflowDispatches(RTX_ENV, sessionsFetch([session(null)]));

      expect(sweep.released).toEqual([older.id]);
      expect(sweep.skipped).toEqual([{ runId: newer.id, reason: "heartbeat_recent" }]);
    });

    it("ends the older run at the terminal-run timeout, however busy the session is", async () => {
      const older = acceptedResearchRun(createContact({ name: "Older" }).id, 241, "cli-agent:shared");
      acceptedResearchRun(createContact({ name: "Newer" }).id, 18, "cli-agent:shared");

      await expect(
        releaseTimedOutWorkflowTerminalRun(older.id, RTX_ENV, sessionsFetch([session(newerTurn)])),
      ).resolves.toMatchObject({ released: true });
    });
  });

  it("ignores non-research workflows; the 4-hour cap still owns them", async () => {
    const at = minutesAgoSec(60);
    const snowball = createWorkflowRun({
      workflowType: "search",
      status: "running",
      trigger: "template",
      startedAt: at,
      config: JSON.stringify({
        ...buildNetworkSnowballTemplateConfig(),
        rtxRuntimeSessionId: "cli-agent:snowball",
      }),
    });
    backdate(snowball.id, { createdAt: at, updatedAt: at });

    const sweep = await releaseLostWorkflowDispatches(RTX_ENV, sessionsFetch([]));

    expect(sweep).toMatchObject({ scanned: 0, released: [] });
    expect(getWorkflowRun(snowball.id)?.status).toBe("running");
  });

  describe("when RTX cannot list the thread's sessions (PR #574 review)", () => {
    const failingListings: Array<[string, () => typeof fetch]> = [
      [
        "an HTTP 503",
        () =>
          vi.fn(async () =>
            new Response(JSON.stringify({ success: false, error: "unavailable" }), { status: 503 }),
          ) as unknown as typeof fetch,
      ],
      [
        "a relay error",
        () =>
          vi.fn(async () =>
            new Response(JSON.stringify({ success: true, runtimeRelayError: true }), { status: 200 }),
          ) as unknown as typeof fetch,
      ],
      [
        "a network error",
        () =>
          vi.fn(async () => {
            throw new TypeError("fetch failed");
          }) as unknown as typeof fetch,
      ],
    ];

    it.each(failingListings)(
      "holds an expired run on %s instead of failing it as dispatch_lost",
      async (_label, makeFetch) => {
        const contact = createContact({ name: "RTX Briefly Down" });
        const run = acceptedResearchRun(contact.id, 20);

        const sweep = await releaseLostWorkflowDispatches(RTX_ENV, makeFetch());
        const single = await releaseLostWorkflowDispatch(run.id, RTX_ENV, makeFetch());

        expect(sweep.released).toEqual([]);
        expect(sweep.skipped).toEqual([
          { runId: run.id, reason: "terminal_inspection_unavailable" },
        ]);
        expect(single).toMatchObject({
          released: false,
          reason: "terminal_inspection_unavailable",
        });
        expect(getWorkflowRun(run.id)?.status).toBe("running");
        expect(listWorkflowSteps(run.id)).toEqual([]);
        expect(getContactWebResearchState(contact.id).status).toBe("pending");
      },
    );

    it("still releases the run once the overall terminal-run timeout has passed", async () => {
      const contact = createContact({ name: "RTX Down For Hours" });
      const run = acceptedResearchRun(contact.id, 4 * 60 + 5);

      const sweep = await releaseLostWorkflowDispatches(RTX_ENV, failingListings[0][1]());

      expect(sweep.released).toEqual([run.id]);
      expect(getContactWebResearchState(contact.id)).toMatchObject({
        status: "failed",
        errorCode: "dispatch_lost",
      });
    });

    it("still releases the run when Signals has no RTX API to ask", async () => {
      const contact = createContact({ name: "Not Embedded" });
      const run = acceptedResearchRun(contact.id, 20);
      const fetchImpl = sessionsFetch([]);

      const sweep = await releaseLostWorkflowDispatches({}, fetchImpl);

      expect(sweep.released).toEqual([run.id]);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("gives up on a hung listing at the deadline, so cleanup replay still runs", async () => {
      const contact = createContact({ name: "RTX Hangs" });
      const run = acceptedResearchRun(contact.id, 20);
      const signals: AbortSignal[] = [];
      // Never settles, and ignores the abort signal, like a wedged relay.
      const hung = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>(() => {});
      }) as unknown as typeof fetch;
      const env = { ...RTX_ENV, WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_MS: "25" };
      const order: string[] = [];

      await runWorkflowTerminalMaintenancePass({
        releaseLostDispatches: async () => {
          const sweep = await releaseLostWorkflowDispatches(env, hung);
          order.push(`dispatch-liveness:${sweep.skipped.map((entry) => entry.reason).join(",")}`);
        },
        reconcileCleanups: async () => {
          order.push("cleanup");
        },
      });

      expect(order).toEqual(["dispatch-liveness:terminal_inspection_unavailable", "cleanup"]);
      expect(signals).toHaveLength(1);
      expect(signals[0].aborted).toBe(true);
      expect(getWorkflowRun(run.id)?.status).toBe("running");
    });

    it("still reaches cleanup when every RTX call hangs past the hold, including the release post", async () => {
      // The real completion post, not the suite's stub: it is the call that used to hang the pass.
      vi.mocked(workflowCompletionThread.postWorkflowCompletionThreadMessage).mockRestore();
      const contact = createContact({ name: "RTX Hangs For Hours" });
      const run = acceptedResearchRun(contact.id, 4 * 60 + 5);
      const calls: Array<{ path: string; signal?: AbortSignal | null }> = [];
      const hung = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ path: new URL(String(input)).pathname, signal: init?.signal });
        return new Promise<Response>(() => {});
      }) as unknown as typeof fetch;
      const env = { ...RTX_ENV, WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_MS: "25" };
      const order: string[] = [];

      const pass = runWorkflowTerminalMaintenancePass({
        releaseLostDispatches: async () => {
          const sweep = await releaseLostWorkflowDispatches(env, hung);
          order.push(`dispatch-liveness:${sweep.released.length}`);
        },
        // This test is about the liveness sweep alone; the run is also past the terminal-run
        // timeout, and the next test covers both sweeps picking it.
        releaseStaleRuns: async () => undefined,
        reconcileCleanups: async () => {
          order.push("cleanup");
        },
      });
      const outcome = await Promise.race([
        pass.then(() => "settled"),
        new Promise((resolve) => setTimeout(() => resolve("still-hung-after-3s"), 3_000)),
      ]);

      expect(outcome).toBe("settled");
      expect(order).toEqual(["dispatch-liveness:1", "cleanup"]);
      expect(getContactWebResearchState(contact.id)).toMatchObject({
        status: "failed",
        errorCode: "dispatch_lost",
      });
      expect(calls.map((call) => call.path)).toEqual([
        "/cli/list-terminal-sessions",
        "/cli/send-message/signals/contact-enrich-profile",
      ]);
      expect(calls.every((call) => call.signal?.aborted === true)).toBe(true);
    });

    it("fails a run both sweeps pick once, as timed out, while RTX hangs", async () => {
      vi.mocked(workflowCompletionThread.postWorkflowCompletionThreadMessage).mockRestore();
      const contact = createContact({ name: "Lost And Timed Out" });
      const run = acceptedResearchRun(contact.id, 4 * 60 + 5);
      const paths: string[] = [];
      const hung = vi.fn((input: RequestInfo | URL) => {
        paths.push(new URL(String(input)).pathname);
        return new Promise<Response>(() => {});
      }) as unknown as typeof fetch;
      const env = { ...RTX_ENV, WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_MS: "25" };
      const sweeps: Record<string, unknown> = {};

      await runWorkflowTerminalMaintenancePass({
        releaseLostDispatches: async () => {
          sweeps.liveness = await releaseLostWorkflowDispatches(env, hung);
        },
        releaseStaleRuns: async () => {
          sweeps.timeout = await releaseStaleWorkflowTerminalRuns(env, hung);
        },
        reconcileCleanups: async () => undefined,
      });

      // The timeout sweep needs no answer from RTX, so it fails the run while the liveness sweep
      // is still waiting on its listing; the liveness write then finds the run changed.
      expect(sweeps.timeout).toMatchObject({ released: [run.id] });
      expect(sweeps.liveness).toMatchObject({
        released: [],
        skipped: [{ runId: run.id, reason: "changed_concurrently" }],
      });
      const failed = getWorkflowRun(run.id)!;
      expect(failed.status).toBe("failed");
      expect(JSON.parse(failed.result ?? "{}")).toMatchObject({ timedOut: true });
      expect(JSON.parse(failed.result ?? "{}").errorCode).toBeUndefined();
      expect(paths.filter((path) => path.startsWith("/cli/send-message/"))).toHaveLength(1);
    });

    it("answers the web-research route path when the release post hangs", async () => {
      vi.mocked(workflowCompletionThread.postWorkflowCompletionThreadMessage).mockRestore();
      const contact = createContact({ name: "Route While RTX Hangs" });
      const run = acceptedResearchRun(contact.id, 4 * 60 + 5);
      const hung = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
      const env = { ...RTX_ENV, WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_MS: "25" };

      const outcome = await Promise.race([
        releaseLostWorkflowDispatch(run.id, env, hung),
        new Promise((resolve) => setTimeout(() => resolve("still-hung-after-3s"), 3_000)),
      ]);

      expect(outcome).toMatchObject({ released: true, runId: run.id });
      expect((outcome as { message?: string }).message).not.toContain("posted to thread");
    });
  });

  // W2: a run whose terminal stays busy is never `dispatch_lost`, and the 4 h terminal-run timeout
  // used to run only from the scheduler, which installed apps disable. The always-on maintenance
  // pass now enforces it.
  describe("busy terminal, scheduler off (installed app)", () => {
    function busyFetch(sessionId: string) {
      return sessionsFetch([
        {
          id: sessionId,
          status: "running",
          workspaceSlug: "signals",
          threadSlug: "contact-enrich-profile",
          chatLinkedTurnStateKnown: true,
          chatLinkedPendingTurn: { id: "turn-1", state: "capturing" },
        },
      ]);
    }

    /**
     * Boot as an installed app does: the real instrumentation hook, with the scheduler off. Waits
     * for `until`, then drains the startup maintenance pass and stops everything it started.
     */
    async function bootInstalledApp(fetchImpl: typeof fetch, until: () => void) {
      const { getBootMaintenanceState, resetBootMaintenanceForTests, scheduleBootMaintenance } = await import("@/lib/instance/boot-maintenance-state");
      resetBootMaintenanceForTests();
      vi.stubEnv("NEXT_RUNTIME", "nodejs");
      vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
      vi.stubEnv("RTX_APP_ID", RTX_ENV.RTX_APP_ID);
      vi.stubEnv("RTX_API_BASE_URL", RTX_ENV.RTX_API_BASE_URL);
      vi.stubGlobal("fetch", fetchImpl);
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      stopWorkflowTerminalCleanupReconciler();
      try {
        const { register } = await import("@/instrumentation");
        await register();
        // A health probe starts the runner after register has returned.
        scheduleBootMaintenance();
        await vi.waitFor(until, { timeout: 10_000, interval: 20 });
        await vi.waitFor(() => expect(getBootMaintenanceState().currentStep).toBeNull(), { timeout: 10_000, interval: 20 });
        expect(log).toHaveBeenCalledWith(expect.stringContaining("[scheduler] Disabled"));
      } finally {
        // Already started by the hook, so this returns its startup pass instead of starting one.
        await initWorkflowTerminalCleanupReconciler();
        stopWorkflowTerminalCleanupReconciler();
        resetRtxBootstrapState();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    }

    it("releases a run still busy past the 4 h terminal-run timeout, from installed-app startup", async () => {
      const contact = createContact({ name: "Busy For Hours" });
      const run = acceptedResearchRun(contact.id, 4 * 60 + 5, "cli-agent:busy-long");

      await bootInstalledApp(busyFetch("cli-agent:busy-long"), () =>
        expect(getWorkflowRun(run.id)?.status).toBe("failed"),
      );

      const released = getWorkflowRun(run.id)!;
      expect(JSON.parse(released.result ?? "{}")).toMatchObject({ timedOut: true });
      // The terminal was busy, so this is the timeout, not the dispatch-liveness release.
      expect(JSON.parse(released.result ?? "{}").errorCode).toBeUndefined();
      expect(readWorkflowTerminalLifecycle(released.config)?.cleanup).toMatchObject({ requested: true });
      expect(getContactWebResearchState(contact.id).status).toBe("failed");
    });

    it("keeps a busy run inside the bound, from installed-app startup", async () => {
      const contact = createContact({ name: "Busy, Not Yet Long" });
      const run = acceptedResearchRun(contact.id, 4 * 60 - 5, "cli-agent:busy-short");
      const fetchImpl = busyFetch("cli-agent:busy-short");

      // The startup pass has inspected the busy terminal by the time it lists sessions.
      await bootInstalledApp(fetchImpl, () =>
        expect(fetchImpl).toHaveBeenCalledWith(
          expect.stringContaining("/cli/list-terminal-sessions"),
          expect.anything(),
        ),
      );

      expect(getWorkflowRun(run.id)?.status).toBe("running");
    });

    it("is no longer driven by the scheduler", async () => {
      const { readFileSync } = await import("node:fs");
      const scheduler = readFileSync("src/lib/scheduler/runner.ts", "utf8");
      expect(scheduler).not.toContain("releaseStaleWorkflowTerminalRuns");
    });

    it("releases a run once when two releases read the same running snapshot", async () => {
      const contact = createContact({ name: "Swept Twice" });
      const run = acceptedResearchRun(contact.id, 4 * 60 + 5, "cli-agent:twice");
      const post = vi.mocked(workflowCompletionThread.postWorkflowCompletionThreadMessage);
      post.mockClear();
      // Two processes on one database: the first release has read the run as running and is about
      // to write it when the second release reads it (still running) and writes first. Order: read 1,
      // read 2, write 2, write 1. Only a guarded write 1 notices.
      let second: ReturnType<typeof releaseTimedOutWorkflowTerminalRun> | undefined;
      barrier.beforeRunWrite = () => {
        expect(getWorkflowRun(run.id)?.status).toBe("running");
        second = releaseTimedOutWorkflowTerminalRun(run.id, RTX_ENV, busyFetch("cli-agent:twice"));
      };

      const first = await releaseTimedOutWorkflowTerminalRun(run.id, RTX_ENV, busyFetch("cli-agent:twice"));
      barrier.beforeRunWrite = null;
      expect(second).toBeDefined();
      const outcomes = [first, await second!];

      expect(outcomes.map((outcome) => outcome.released)).toEqual([false, true]);
      expect(first.reason).toBe("changed_concurrently");
      expect(post).toHaveBeenCalledTimes(1);
      expect(getWorkflowRun(run.id)?.status).toBe("failed");
    });

    // Each RTX call of the timeout release has its own deadline, so one hung call never reports
    // the other as failed (PR #595 review).
    it("reports the completion post as posted when only the browser teardown hangs", async () => {
      const contact = createContact({ name: "Teardown Hangs" });
      const run = acceptedResearchRun(contact.id, 4 * 60 + 5, "cli-agent:teardown-hangs");
      const fetchImpl = vi.fn((input: RequestInfo | URL) =>
        String(input).includes("/cli/list-browser-sessions")
          ? new Promise<Response>(() => {})
          : Promise.resolve(new Response(JSON.stringify({ success: false }), { status: 500 })),
      ) as unknown as typeof fetch;
      const env = { ...RTX_ENV, WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_MS: "25" };

      const outcome = await releaseTimedOutWorkflowTerminalRun(run.id, env, fetchImpl);

      expect(outcome.released).toBe(true);
      expect(outcome.message).toContain("Browser session teardown issues: * (RTX did not answer within 25 ms).");
      expect(outcome.message).toContain("Report posted to the run's thread.");
    });

    it("reports the browser teardown as clean when only the completion post hangs", async () => {
      vi.mocked(workflowCompletionThread.postWorkflowCompletionThreadMessage).mockRestore();
      const contact = createContact({ name: "Post Hangs" });
      const run = acceptedResearchRun(contact.id, 4 * 60 + 5, "cli-agent:post-hangs");
      const fetchImpl = vi.fn((input: RequestInfo | URL) =>
        String(input).includes("/cli/list-browser-sessions")
          ? Promise.resolve(new Response(JSON.stringify({ success: true, sessions: [] }), { status: 200 }))
          : new Promise<Response>(() => {}),
      ) as unknown as typeof fetch;
      const env = { ...RTX_ENV, WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_MS: "25" };

      const outcome = await releaseTimedOutWorkflowTerminalRun(run.id, env, fetchImpl);

      expect(outcome.released).toBe(true);
      expect(outcome.message).not.toContain("Browser session teardown issues");
      expect(outcome.message).not.toContain("posted to thread");
    });

    it("still reaches cleanup when RTX hangs during the timeout release", async () => {
      vi.mocked(workflowCompletionThread.postWorkflowCompletionThreadMessage).mockRestore();
      const contact = createContact({ name: "Busy While RTX Hangs" });
      const run = acceptedResearchRun(contact.id, 4 * 60 + 5, "cli-agent:hung");
      const signals: AbortSignal[] = [];
      const hung = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>(() => {});
      }) as unknown as typeof fetch;
      const env = { ...RTX_ENV, WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_MS: "25" };
      const order: string[] = [];

      const pass = runWorkflowTerminalMaintenancePass({
        releaseLostDispatches: async () => undefined,
        releaseStaleRuns: async () => {
          const sweep = await releaseStaleWorkflowTerminalRuns(env, hung);
          order.push(`stale:${sweep.released.length}`);
        },
        reconcileCleanups: async () => {
          order.push("cleanup");
        },
      });
      const outcome = await Promise.race([
        pass.then(() => "settled"),
        new Promise((resolve) => setTimeout(() => resolve("still-hung-after-3s"), 3_000)),
      ]);

      expect(outcome).toBe("settled");
      expect(order).toEqual(["stale:1", "cleanup"]);
      expect(getWorkflowRun(run.id)?.status).toBe("failed");
      expect(signals.length).toBeGreaterThan(0);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    });
  });

  it("runs the timeout sweep without waiting for a slow dispatch-liveness sweep", async () => {
    const order: string[] = [];
    let finishLiveness = () => {};
    const pass = runWorkflowTerminalMaintenancePass({
      // RTX down: the liveness sweep spends up to 15 s per thread, one thread after another.
      releaseLostDispatches: () =>
        new Promise<void>((resolve) => {
          finishLiveness = () => {
            order.push("dispatch-liveness");
            resolve();
          };
        }),
      releaseStaleRuns: async () => {
        order.push("timeout");
      },
      reconcileCleanups: async () => {
        order.push("cleanup");
      },
    });
    try {
      await vi.waitFor(() => expect(order).toEqual(["timeout"]), { timeout: 500 });
    } finally {
      finishLiveness();
      await pass;
    }
    expect(order).toEqual(["timeout", "dispatch-liveness", "cleanup"]);
  });

  it("logs each failed sweep and still replays cleanup", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const order: string[] = [];
    await runWorkflowTerminalMaintenancePass({
      releaseLostDispatches: () => {
        throw new Error("liveness broke");
      },
      releaseStaleRuns: async () => {
        throw new Error("timeout broke");
      },
      sweepRunbooks: async () => {
        throw new Error("runbooks broke");
      },
      reconcileCleanups: async () => {
        order.push("cleanup");
      },
    });
    expect(order).toEqual(["cleanup"]);
    expect(warn).toHaveBeenCalledWith(
      "[workflow-terminal-cleanup] Dispatch-liveness sweep failed:",
      expect.objectContaining({ message: "liveness broke" }),
    );
    expect(warn).toHaveBeenCalledWith(
      "[workflow-terminal-cleanup] Stale terminal-run sweep failed:",
      expect.objectContaining({ message: "timeout broke" }),
    );
    expect(warn).toHaveBeenCalledWith(
      "[workflow-terminal-cleanup] Runbook job sweep failed:",
      expect.objectContaining({ message: "runbooks broke" }),
    );
  });

  it("runs in the always-on maintenance pass, before cleanup replay, even when it throws", async () => {
    const order: string[] = [];
    await runWorkflowTerminalMaintenancePass({
      releaseLostDispatches: async () => {
        order.push("dispatch-liveness");
        throw new Error("sweep failed");
      },
      reconcileCleanups: async () => {
        order.push("cleanup");
      },
    });
    expect(order).toEqual(["dispatch-liveness", "cleanup"]);
  });

  // The pass is started from instrumentation independently of the scheduler; that wiring is pinned
  // by src/instrumentation-entry.test.ts. This test covers the pass's own default sweep, offline:
  // the default reads process.env and the global fetch, so both point at a local stub.
  it("fails lost dispatches from the default maintenance pass", async () => {
    const contact = createContact({ name: "Swept" });
    const run = acceptedResearchRun(contact.id, 20);
    const fetchImpl = sessionsFetch([]);
    vi.stubEnv("RTX_APP_ID", RTX_ENV.RTX_APP_ID);
    vi.stubEnv("RTX_API_BASE_URL", RTX_ENV.RTX_API_BASE_URL);
    vi.stubGlobal("fetch", fetchImpl);
    try {
      await runWorkflowTerminalMaintenancePass({ reconcileCleanups: async () => undefined });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining(`${RTX_ENV.RTX_API_BASE_URL}/cli/list-terminal-sessions`),
      expect.anything(),
    );
    expect(getWorkflowRun(run.id)?.status).toBe("failed");
    expect(getContactWebResearchState(contact.id).errorCode).toBe("dispatch_lost");
  });

  it("never overwrites a completion that landed after the watchdog read the run", () => {
    const contact = createContact({ name: "Completed In Time" });
    const run = acceptedResearchRun(contact.id, 20);
    db.update(workflowRuns)
      .set({ status: "completed", updatedAt: Math.floor(Date.now() / 1000) })
      .where(eq(workflowRuns.id, run.id))
      .run();

    expect(
      failActiveWorkflowRunIfUnchanged(run.id, run.updatedAt, {
        completedAt: 1,
        errors: "[]",
        result: "{}",
      }),
    ).toBeUndefined();
    expect(getWorkflowRun(run.id)?.status).toBe("completed");
  });

  it("releases the run's research lease", async () => {
    const connection = ensureBrowserConnection({ sessionName: "signals-publish" });
    const target = registerPlatformTarget({
      connectionId: connection.id,
      platform: "linkedin",
      kind: "profile",
      name: "/in/current",
      handle: "/in/current",
      capabilities: ["browse", "publish"],
      source: "test",
    });
    const lease = acquireSessionLease(connection.id, {
      holder: "contact-web-research:lost",
      targetId: target.id,
      intent: "browse",
      ttlSeconds: 1800,
    });
    const contact = createContact({ name: "Holding A Lease" });
    const run = acceptedResearchRun(contact.id, 20, "cli-agent:lease", {
      researchTarget: {
        targetId: target.id,
        platform: "linkedin",
        source: "default",
        sessionName: "signals-publish",
        startUrl: "https://www.linkedin.com/in/current",
        expectedHandle: "/in/current",
        verifiedHandle: "/in/current",
        leaseId: lease.leaseId,
        leaseExpiresAt: lease.expiresAt,
        preparedAt: minutesAgoSec(20),
      },
    });
    const giveBackTab = vi.spyOn(researchTab, "giveBackResearchTab").mockImplementation(async () => {
      expect(getSessionLeaseById(lease.leaseId)).toBeDefined();
    });
    // The clean-up sends the next waiting run, which needs the browser.
    const cleanUp = vi.spyOn(terminalReconciler, "requestWorkflowTerminalCleanup").mockImplementation(() => {
      expect(getSessionLeaseById(lease.leaseId)).toBeUndefined();
      return { scheduled: false, sessionId: null };
    });

    await expect(releaseLostWorkflowDispatch(run.id, RTX_ENV, sessionsFetch([]))).resolves
      .toMatchObject({ released: true });
    expect(giveBackTab.mock.calls[0]?.[0]).toBe(run.id);
    expect(cleanUp).toHaveBeenCalledOnce();
    expect(getSessionLeaseById(lease.leaseId)).toBeUndefined();
  });

  it("reports why a single run was not released", async () => {
    const contact = createContact({ name: "Recent" });
    const recent = acceptedResearchRun(contact.id, 1);
    await expect(releaseLostWorkflowDispatch(recent.id, RTX_ENV, sessionsFetch([]))).resolves
      .toMatchObject({ released: false, reason: "heartbeat_recent" });
    await expect(releaseLostWorkflowDispatch("missing", RTX_ENV)).resolves.toMatchObject({
      released: false,
      reason: "not_found",
    });
  });
});
