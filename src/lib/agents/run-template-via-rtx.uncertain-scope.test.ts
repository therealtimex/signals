/**
 * #581: an unconfirmed (uncertain) handoff of a run that holds a scope token — a composed writing
 * run such as Contact Relationship Nurture, or Network Snowball — stays live under the
 * dispatch-liveness watchdog instead of failing at once and revoking its scope. The token stays
 * valid only until the watchdog settles the run: 15 minutes without a heartbeat while the terminal
 * is idle, or up to the 4-hour terminal-run timeout while RealTimeX stays unreachable or a
 * terminal in the run's thread stays busy. When the watchdog fails the run, both scopes are revoked. A
 * dispatch RealTimeX refuses outright still fails and revokes at once.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";

const snowballTargetMocks = vi.hoisted(() => ({
  prepareNetworkSnowballTarget: vi.fn(),
  releaseNetworkSnowballTargetForRun: vi.fn(),
}));
// #645: every nurture dispatch checks the signed-in browser session first. These tests are about
// other parts of the dispatch, so the check passes as if signals-publish were signed in.
vi.mock("@/lib/workflows/contact-nurture-browser-preflight", () => ({
  verifyContactNurtureBrowserTarget: async () => ({
    ok: true,
    target: {
      sessionName: "signals-publish",
      platform: "linkedin",
      targetId: "target-nurture-signed-in",
      verifiedHandle: "/in/session-owner",
      verifiedAt: 1_800_000_000,
    },
  }),
}));
vi.mock("@/lib/workflows/network-snowball-target", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/workflows/network-snowball-target")
  >();
  return { ...actual, ...snowballTargetMocks };
});

import { POST as runTemplateRoute } from "@/app/api/workflows/templates/[id]/run/route";
import { handleCompleteWorkflowRun } from "@/lib/agent-tools/handlers";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import {
  UNCERTAIN_DISPATCH_MESSAGE,
  runTemplateViaRtx,
} from "@/lib/agents/run-template-via-rtx";
import { db } from "@/lib/db/client";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import * as workflowCompletionThread from "@/lib/rtx/workflow-completion-thread";
import {
  releaseLostWorkflowDispatches,
  releaseTimedOutWorkflowTerminalRun,
} from "@/lib/rtx/workflow-run-terminal-watchdog";
import {
  readWorkflowTerminalLifecycle,
  settleWorkflowTerminalDispatch,
  writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import * as workflowEvents from "@/lib/webhooks/workflow-events";
import { buildContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { buildNetworkSnowballTemplateConfig } from "@/lib/workflows/network-snowball";
import {
  SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY,
  resolveSnowballIdentityScope,
} from "@/lib/workflows/snowball-identity-evidence";
import { resolveComposedRunAuthorityByToken } from "@/lib/writing/writing-intent-authority";
import { WRITING_SCOPE_TOKEN_CONFIG_KEY } from "@/lib/writing/writing-scope-token";
import { resetCoreTables } from "@/test/db";

const preparedSnowballTarget = {
  targetId: "target-snowball-linkedin",
  platform: "linkedin" as const,
  source: "session" as const,
  sessionName: "signals-publish",
  startUrl: "https://www.linkedin.com/in/session-owner",
  expectedHandle: "/in/session-owner",
  verifiedHandle: "/in/session-owner",
  leaseId: "lease-snowball",
  leaseExpiresAt: 1_800_000_000,
  preparedAt: 1_799_999_400,
};

type Mode = "accept" | "unknown409" | "refused403" | "relay502";

type SessionsMode = "idle" | "busy" | "down";

function rtxStub() {
  const state = {
    mode: "accept" as Mode,
    sessions: "idle" as SessionsMode,
    threads: 0,
    sends: 0,
    unexpected: [] as string[],
  };
  const impl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/health")) {
      return new Response(JSON.stringify({ app: "signals", status: "ok" }), { status: 200 });
    }
    if (url.endsWith("/cli/get-workspace/signals")) {
      return new Response(JSON.stringify({ workspace: { slug: "signals" } }), { status: 200 });
    }
    const get = url.match(/\/cli\/get-thread\/signals\/([^/?]+)$/);
    if (get) {
      return new Response(JSON.stringify({ thread: { slug: decodeURIComponent(get[1]) } }), {
        status: 200,
      });
    }
    if (url.endsWith("/cli/create-thread/signals")) {
      return new Response(JSON.stringify({ thread: { slug: `thread-${++state.threads}` } }), {
        status: 200,
      });
    }
    if (/\/cli\/send-message\/signals\/[^/?]+$/.test(url)) {
      state.sends += 1;
      if (state.mode === "unknown409") {
        return new Response(
          JSON.stringify({
            success: false,
            status: "delivery_unknown",
            code: "SEND_MESSAGE_OUTCOME_UNKNOWN",
            error: "The receiving terminal did not confirm the message in time.",
          }),
          { status: 409 },
        );
      }
      if (state.mode === "relay502") {
        return new Response(
          JSON.stringify({ code: "DESKTOP_RUNTIME_SESSION_RELAY_ERROR", error: "relay failed" }),
          { status: 502 },
        );
      }
      if (state.mode === "refused403") {
        return new Response(
          JSON.stringify({ code: "PERMISSION_DENIED", error: "Permission denied" }),
          { status: 403 },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          terminalDispatchAccepted: true,
          descriptor: { id: `cli-agent:session-${state.sends}` },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/cli/list-terminal-sessions")) {
      if (state.sessions === "down") {
        return new Response(
          JSON.stringify({ code: "DESKTOP_RUNTIME_SESSION_RELAY_ERROR", error: "relay failed" }),
          { status: 502 },
        );
      }
      const sessions =
        state.sessions === "busy"
          ? [
              {
                id: "cli-agent:unconfirmed",
                status: "running",
                chatLinkedTurnStateKnown: true,
                chatLinkedPendingTurn: { id: "turn-1", state: "capturing" },
              },
            ]
          : [];
      return new Response(JSON.stringify({ success: true, sessions }), { status: 200 });
    }
    if (url.endsWith("/sdk/desktop/runtime-sessions/open-launcher")) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url.includes("/cli/list-browser-sessions")) {
      return new Response(JSON.stringify({ success: true, sessions: [] }), { status: 200 });
    }
    state.unexpected.push(url);
    return new Response(JSON.stringify({ error: `Unexpected request: ${url}` }), { status: 500 });
  }) as unknown as typeof fetch;
  return { state, impl };
}

/** Move a run, and its dispatch record, `minutes` into the past. */
function backdate(runId: string, minutes: number) {
  const shiftSec = minutes * 60;
  const run = getWorkflowRun(runId)!;
  const config = JSON.parse(run.config ?? "{}") as Record<string, unknown>;
  for (const value of Object.values(config)) {
    if (value && typeof value === "object" && "dispatch" in (value as object)) {
      const dispatch = (value as { dispatch: Record<string, unknown> }).dispatch;
      for (const key of ["startedAt", "settledAt"]) {
        if (typeof dispatch[key] === "number") {
          dispatch[key] = (dispatch[key] as number) - shiftSec * 1000;
        }
      }
    }
  }
  db.update(workflowRuns)
    .set({
      config: JSON.stringify(config),
      createdAt: run.createdAt - shiftSec,
      startedAt: (run.startedAt ?? run.createdAt) - shiftSec,
      updatedAt: run.updatedAt - shiftSec,
    })
    .where(eq(workflowRuns.id, runId))
    .run();
  db.run(
    `UPDATE workflow_steps SET created_at = created_at - ${shiftSec} WHERE workflow_run_id = '${runId}'`,
  );
}

function storedConfig(runId: string): Record<string, unknown> {
  return JSON.parse(getWorkflowRun(runId)?.config ?? "{}") as Record<string, unknown>;
}

describe("an uncertain handoff of a scoped run keeps its scope until the watchdog settles it (#581)", () => {
  let storageDir = "";
  let env: NodeJS.ProcessEnv;
  let rtx: ReturnType<typeof rtxStub>;
  let nurtureTemplateId = "";
  let snowballTemplateId = "";
  let plainTemplateId = "";

  beforeEach(() => {
    resetCoreTables();
    vi.restoreAllMocks();
    storageDir = mkdtempSync(join(tmpdir(), "signals-uncertain-scope-"));
    env = {
      ...process.env,
      RTX_APP_ID: "uncertain-scope-app",
      RTX_API_BASE_URL: "http://127.0.0.1:3997",
      STORAGE_DIR: storageDir,
    };
    rtx = rtxStub();
    nurtureTemplateId = createTemplate({
      name: "Contact Relationship Nurture",
      templateType: "nurture",
      status: "active",
      config: JSON.stringify(buildContactNurtureTemplateConfig()),
      isSystem: 1,
    }).id;
    snowballTemplateId = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify({
        ...buildNetworkSnowballTemplateConfig(),
        seedType: "topic_search",
        seedValue: "database infrastructure founders",
      }),
      isSystem: 1,
    }).id;
    plainTemplateId = createTemplate({
      name: "Plain Agent",
      templateType: "prospecting",
      status: "active",
      config: "{}",
      isSystem: 1,
    }).id;
    snowballTargetMocks.prepareNetworkSnowballTarget.mockReset().mockResolvedValue({
      ok: true,
      target: preparedSnowballTarget,
    });
    snowballTargetMocks.releaseNetworkSnowballTargetForRun.mockReset().mockReturnValue({
      leaseId: "lease-snowball",
      released: true,
      alreadyGone: false,
    });
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue({
      emitted: false,
    } as Awaited<ReturnType<typeof workflowEvents.emitWorkflowCompletedEvent>>);
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: false,
    });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(storageDir, { recursive: true, force: true });
  });

  async function dispatch(templateId: string, mode: Mode) {
    rtx.state.mode = mode;
    // These tests compare hand-offs, so none of them waits for the one before it.
    return runTemplateViaRtx(
      { templateId, signalsBaseUrl: "http://127.0.0.1:3099", cannotWait: true },
      env,
      rtx.impl,
    );
  }

  function briefToken(runId: string, name: "writingScopeToken" | "snowballScopeToken"): string {
    const brief = readFileSync(
      join(storageDir, "working-data/signals/workflow-runs", runId, "brief.md"),
      "utf8",
    );
    const token = new RegExp(`${name}: "([^"]+)"`).exec(brief)?.[1];
    if (!token) throw new Error(`no ${name} in the brief`);
    return token;
  }

  it("keeps an uncertain nurture run running with its writing scope valid", async () => {
    const result = await dispatch(nurtureTemplateId, "unknown409");

    expect(result).toMatchObject({
      success: true,
      dispatchState: "uncertain",
      dispatchMessage: UNCERTAIN_DISPATCH_MESSAGE,
    });
    const runId = result.workflowRunId!;
    const run = getWorkflowRun(runId)!;
    expect(run.status).toBe("running");
    expect(readWorkflowTerminalLifecycle(run.config)?.dispatch.state).toBe("uncertain");
    expect(storedConfig(runId)[WRITING_SCOPE_TOKEN_CONFIG_KEY]).toMatch(/^[a-f0-9]{64}$/);
    expect(resolveComposedRunAuthorityByToken(db, briefToken(runId, "writingScopeToken"))).not.toBeNull();
    expect(rtx.state.unexpected).toEqual([]);
  });

  it("keeps an uncertain Network Snowball run running with its identity scope and lease", async () => {
    const result = await dispatch(snowballTemplateId, "relay502");

    expect(result).toMatchObject({ success: true, dispatchState: "uncertain" });
    const runId = result.workflowRunId!;
    expect(getWorkflowRun(runId)?.status).toBe("running");
    expect(storedConfig(runId)[SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY]).toMatch(/^[a-f0-9]{64}$/);
    expect(resolveSnowballIdentityScope(briefToken(runId, "snowballScopeToken")).id).toBe(runId);
    expect(snowballTargetMocks.releaseNetworkSnowballTargetForRun).not.toHaveBeenCalled();
    expect(resourceTeardown.stopRunningRtxBrowserSessions).not.toHaveBeenCalled();
  });

  it("fails an unheard nurture run as dispatch_lost after the liveness window and revokes its scope", async () => {
    const result = await dispatch(nurtureTemplateId, "unknown409");
    const runId = result.workflowRunId!;
    const token = briefToken(runId, "writingScopeToken");
    backdate(runId, 20);

    const sweep = await releaseLostWorkflowDispatches(env, rtx.impl);

    expect(sweep.released).toContain(runId);
    const run = getWorkflowRun(runId)!;
    expect(run.status).toBe("failed");
    expect(JSON.parse(run.result ?? "{}")).toMatchObject({ errorCode: "dispatch_lost" });
    expect(storedConfig(runId)).not.toHaveProperty(WRITING_SCOPE_TOKEN_CONFIG_KEY);
    expect(resolveComposedRunAuthorityByToken(db, token)).toBeNull();
  });

  it("does not fail an uncertain nurture run inside the liveness window", async () => {
    const result = await dispatch(nurtureTemplateId, "unknown409");
    const runId = result.workflowRunId!;
    backdate(runId, 5);

    const sweep = await releaseLostWorkflowDispatches(env, rtx.impl);

    expect(sweep.released).not.toContain(runId);
    expect(getWorkflowRun(runId)?.status).toBe("running");
    expect(storedConfig(runId)[WRITING_SCOPE_TOKEN_CONFIG_KEY]).toMatch(/^[a-f0-9]{64}$/);
  });

  it("holds an uncertain run past the liveness window while RealTimeX cannot list its thread, up to the 4-hour bound", async () => {
    const result = await dispatch(nurtureTemplateId, "unknown409");
    const runId = result.workflowRunId!;
    const token = briefToken(runId, "writingScopeToken");
    rtx.state.sessions = "down";
    backdate(runId, 20);

    const held = await releaseLostWorkflowDispatches(env, rtx.impl);

    expect(held.released).not.toContain(runId);
    expect(held.skipped).toContainEqual({ runId, reason: "terminal_inspection_unavailable" });
    expect(getWorkflowRun(runId)?.status).toBe("running");
    expect(resolveComposedRunAuthorityByToken(db, token)).not.toBeNull();

    // The hold is bounded: past 4 hours the run fails and its scope is revoked.
    backdate(runId, 4 * 60);
    const lost = await releaseLostWorkflowDispatches(env, rtx.impl);

    expect(lost.released).toContain(runId);
    expect(JSON.parse(getWorkflowRun(runId)?.result ?? "{}")).toMatchObject({ errorCode: "dispatch_lost" });
    expect(resolveComposedRunAuthorityByToken(db, token)).toBeNull();
  });

  it("holds an uncertain run past the liveness window while a terminal in its thread is busy", async () => {
    const result = await dispatch(snowballTemplateId, "unknown409");
    const runId = result.workflowRunId!;
    rtx.state.sessions = "busy";
    backdate(runId, 20);

    const sweep = await releaseLostWorkflowDispatches(env, rtx.impl);

    expect(sweep.skipped).toContainEqual({ runId, reason: "terminal_busy" });
    expect(getWorkflowRun(runId)?.status).toBe("running");
    expect(storedConfig(runId)[SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY]).toMatch(/^[a-f0-9]{64}$/);
    expect(snowballTargetMocks.releaseNetworkSnowballTargetForRun).not.toHaveBeenCalled();
  });

  it("leaves a kept-live run later recorded as accepted to the 4-hour timeout, like any accepted run", async () => {
    const result = await dispatch(snowballTemplateId, "unknown409");
    const runId = result.workflowRunId!;
    const config = getWorkflowRun(runId)!.config;
    updateConfig(
      runId,
      writeWorkflowTerminalLifecycle(
        config,
        settleWorkflowTerminalDispatch(readWorkflowTerminalLifecycle(config)!, {
          state: "accepted",
          descriptor: { id: "cli-agent:late" } as never,
        }),
      ),
    );
    backdate(runId, 20);

    const sweep = await releaseLostWorkflowDispatches(env, rtx.impl);

    expect(sweep.released).not.toContain(runId);
    expect(getWorkflowRun(runId)?.status).toBe("running");
    expect(storedConfig(runId)[SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY]).toMatch(/^[a-f0-9]{64}$/);
    expect(snowballTargetMocks.releaseNetworkSnowballTargetForRun).not.toHaveBeenCalled();
  });

  it("fails an unheard Snowball run as dispatch_lost, revoking its identity scope and releasing its lease", async () => {
    const result = await dispatch(snowballTemplateId, "unknown409");
    const runId = result.workflowRunId!;
    backdate(runId, 20);

    const sweep = await releaseLostWorkflowDispatches(env, rtx.impl);

    expect(sweep.released).toContain(runId);
    expect(getWorkflowRun(runId)?.status).toBe("failed");
    expect(storedConfig(runId)).not.toHaveProperty(SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY);
    expect(snowballTargetMocks.releaseNetworkSnowballTargetForRun).toHaveBeenCalledWith(runId);
  });

  it("revokes the scope of an uncertain run the 4-hour timeout fails", async () => {
    const result = await dispatch(nurtureTemplateId, "unknown409");
    const runId = result.workflowRunId!;
    const token = briefToken(runId, "writingScopeToken");
    backdate(runId, 5 * 60);

    const outcome = await releaseTimedOutWorkflowTerminalRun(runId, env, rtx.impl);

    expect(outcome.released).toBe(true);
    expect(getWorkflowRun(runId)?.status).toBe("failed");
    expect(storedConfig(runId)).not.toHaveProperty(WRITING_SCOPE_TOKEN_CONFIG_KEY);
    expect(resolveComposedRunAuthorityByToken(db, token)).toBeNull();
  });

  it("keeps today's accepted-run behaviour at the 4-hour timeout once an uncertain run records an accepted dispatch", async () => {
    // Baseline: an accepted nurture run keeps its hash when the timeout fails it.
    const accepted = await dispatch(nurtureTemplateId, "accept");
    const acceptedId = accepted.workflowRunId!;
    backdate(acceptedId, 5 * 60);
    expect((await releaseTimedOutWorkflowTerminalRun(acceptedId, env, rtx.impl)).released).toBe(true);
    const acceptedHashKept = Boolean(storedConfig(acceptedId)[WRITING_SCOPE_TOKEN_CONFIG_KEY]);

    const uncertain = await dispatch(nurtureTemplateId, "unknown409");
    const runId = uncertain.workflowRunId!;
    // The dispatch is later recorded as accepted.
    const config = getWorkflowRun(runId)!.config;
    updateConfig(
      runId,
      writeWorkflowTerminalLifecycle(
        config,
        settleWorkflowTerminalDispatch(readWorkflowTerminalLifecycle(config)!, {
          state: "accepted",
          descriptor: { id: "cli-agent:late" } as never,
        }),
      ),
    );
    backdate(runId, 5 * 60);

    expect((await releaseTimedOutWorkflowTerminalRun(runId, env, rtx.impl)).released).toBe(true);
    expect(Boolean(storedConfig(runId)[WRITING_SCOPE_TOKEN_CONFIG_KEY])).toBe(acceptedHashKept);
    expect(acceptedHashKept).toBe(true);
  });

  it("ends a kept-live run the agent completes exactly as an accepted run does", async () => {
    const accepted = await dispatch(nurtureTemplateId, "accept");
    const uncertain = await dispatch(nurtureTemplateId, "unknown409");
    for (const result of [accepted, uncertain]) {
      const completion = await handleCompleteWorkflowRun({
        runId: result.workflowRunId!,
        status: "completed",
        summary: "Nurture done",
      });
      expect(completion.success).toBe(true);
    }
    const a = getWorkflowRun(accepted.workflowRunId!)!;
    const u = getWorkflowRun(uncertain.workflowRunId!)!;
    expect(u.status).toBe(a.status);
    expect(u.status).toBe("completed");
    expect(Boolean(storedConfig(u.id)[WRITING_SCOPE_TOKEN_CONFIG_KEY])).toBe(
      Boolean(storedConfig(a.id)[WRITING_SCOPE_TOKEN_CONFIG_KEY]),
    );
    expect(JSON.parse(u.errors ?? "[]")).toEqual(JSON.parse(a.errors ?? "[]"));

    // A completed run is out of the watchdog's reach.
    backdate(u.id, 5 * 60);
    const sweep = await releaseLostWorkflowDispatches(env, rtx.impl);
    expect(sweep.released).not.toContain(u.id);
    expect(getWorkflowRun(u.id)?.status).toBe("completed");
  });

  it("still fails a refused (403) nurture dispatch at once and revokes its scope", async () => {
    const result = await dispatch(nurtureTemplateId, "refused403");

    expect(result).toMatchObject({ success: false, errorCode: "permission_required", httpStatus: 403 });
    const runId = result.workflowRunId!;
    expect(getWorkflowRun(runId)?.status).toBe("failed");
    expect(storedConfig(runId)).not.toHaveProperty(WRITING_SCOPE_TOKEN_CONFIG_KEY);
    expect(resolveComposedRunAuthorityByToken(db, briefToken(runId, "writingScopeToken"))).toBeNull();
  });

  it("still fails an uncertain dispatch of a template that holds no scope", async () => {
    const result = await dispatch(plainTemplateId, "unknown409");

    expect(result).toMatchObject({
      success: false,
      errorCode: "launch_failed",
      details: { dispatchState: "uncertain" },
    });
    expect(getWorkflowRun(result.workflowRunId!)?.status).toBe("failed");
  });

  it("tells run-route and start_workflow callers the dispatch is uncertain", async () => {
    vi.stubEnv("RTX_APP_ID", env.RTX_APP_ID!);
    vi.stubEnv("RTX_API_BASE_URL", env.RTX_API_BASE_URL!);
    vi.stubEnv("STORAGE_DIR", storageDir);
    vi.stubGlobal("fetch", rtx.impl);
    rtx.state.mode = "unknown409";

    const response = await runTemplateRoute(
      new NextRequest(`http://127.0.0.1:3000/api/workflows/templates/${nurtureTemplateId}/run`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: nurtureTemplateId }) },
    );
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      dispatchState: "uncertain",
      dispatchMessage: UNCERTAIN_DISPATCH_MESSAGE,
    });

    // Contact Relationship Nurture is retired from start_workflow (#593); Network Snowball holds a scope.
    const started = await invokeAgentTool("start_workflow", { templateId: snowballTemplateId });
    expect(started).toMatchObject({
      status: "running",
      dispatchState: "uncertain",
      dispatchMessage: UNCERTAIN_DISPATCH_MESSAGE,
    });

    // An accepted dispatch carries neither field.
    rtx.state.mode = "accept";
    const acceptedStart = await invokeAgentTool("start_workflow", { templateId: plainTemplateId });
    expect(acceptedStart).not.toHaveProperty("dispatchState");
    expect(acceptedStart).not.toHaveProperty("dispatchMessage");
  });
});

function updateConfig(runId: string, config: string) {
  db.update(workflowRuns).set({ config }).where(eq(workflowRuns.id, runId)).run();
}
