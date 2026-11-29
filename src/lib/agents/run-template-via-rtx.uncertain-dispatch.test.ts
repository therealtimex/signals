/**
 * #581: a Contact Web Research handoff that RealTimeX cannot confirm (409
 * `SEND_MESSAGE_OUTCOME_UNKNOWN`) is often received anyway: the terminal runs the turn and reports
 * back minutes later. The run must stay live under the dispatch-liveness watchdog (#572) instead of
 * failing at once, the caller must be told to poll rather than re-POST, and the shared thread must
 * not be replaced while that run is live.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";

const researchTargetMocks = vi.hoisted(() => ({
  prepareContactWebResearchTarget: vi.fn(),
  releaseContactWebResearchTarget: vi.fn(),
}));
vi.mock("@/lib/workflows/contact-web-research-target", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/workflows/contact-web-research-target")
  >();
  return { ...actual, ...researchTargetMocks };
});

import { GET, POST } from "@/app/api/contacts/[id]/web-research/route";
import { handleCompleteWorkflowRun } from "@/lib/agent-tools/handlers";
import {
  UNCERTAIN_DISPATCH_MESSAGE,
  runTemplateViaRtx,
} from "@/lib/agents/run-template-via-rtx";
import { getContactWebResearchState } from "@/lib/contacts/web-research-state";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import {
  claimTemplateThreadSlug,
  getSystemTemplateByName,
  getTemplate,
} from "@/lib/db/queries/workflow-templates";
import {
  getWorkflowRun,
  listWorkflowRunsPendingTerminalCleanup,
  listWorkflowSteps,
} from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import { CONTACT_WEB_RESEARCH_TEMPLATE_NAME, seedTemplates } from "@/lib/db/seed-templates";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import * as workflowCompletionThread from "@/lib/rtx/workflow-completion-thread";
import { releaseLostWorkflowDispatch } from "@/lib/rtx/workflow-run-terminal-watchdog";
import { readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";
import * as workflowEvents from "@/lib/webhooks/workflow-events";
import { resetCoreTables } from "@/test/db";

const SHARED = "contact-enrich-profile";

const UNKNOWN_OUTCOME_ERROR =
  "The receiving terminal did not confirm the message in time. It may still have received it: do not send it again; check the receiving thread first.";

/** A complete, clean research result: no contract gaps, nothing blocked, nothing unresolved. */
const CLEAN_RESEARCH_RESULT = {
  verifiedProfileUrls: [],
  profileSectionsInspected: [],
  emailsObserved: 0,
  experiencesUpserted: 0,
  fieldsUpdated: ["headline"],
};

type Mode = "accept" | "unknown409";

function statefulRtx() {
  const state = { mode: "accept" as Mode, created: 0, sends: [] as string[], unexpected: [] as string[] };
  const threads = new Set([SHARED]);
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
      const slug = decodeURIComponent(get[1]);
      return threads.has(slug)
        ? new Response(JSON.stringify({ thread: { slug, name: "Contact Enrich Profile" } }), { status: 200 })
        : new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }
    if (url.endsWith("/cli/create-thread/signals")) {
      const slug = `new-thread-${++state.created}`;
      threads.add(slug);
      return new Response(JSON.stringify({ thread: { slug } }), { status: 200 });
    }
    const send = url.match(/\/cli\/send-message\/signals\/([^/?]+)$/);
    if (send) {
      const slug = decodeURIComponent(send[1]);
      state.sends.push(slug);
      if (state.mode === "unknown409") {
        return new Response(
          JSON.stringify({
            success: false,
            status: "delivery_unknown",
            code: "SEND_MESSAGE_OUTCOME_UNKNOWN",
            error: UNKNOWN_OUTCOME_ERROR,
            dispatchTimedOut: true,
            terminalDispatchAccepted: false,
          }),
          { status: 409 },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          terminalDispatchAccepted: true,
          threadSlug: slug,
          descriptor: { id: `cli-agent:${slug}-session-${state.sends.length}` },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/cli/list-terminal-sessions")) {
      return new Response(JSON.stringify({ success: true, sessions: [] }), { status: 200 });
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
        if (typeof dispatch[key] === "number") dispatch[key] = (dispatch[key] as number) - shiftSec * 1000;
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
  db.run(`UPDATE workflow_steps SET created_at = created_at - ${shiftSec} WHERE workflow_run_id = '${runId}'`);
}

describe("an unconfirmed Contact Web Research handoff stays live (#581)", () => {
  let storageDir = "";
  let env: NodeJS.ProcessEnv;
  let templateId = "";
  let rtx: ReturnType<typeof statefulRtx>;

  beforeEach(() => {
    resetCoreTables();
    vi.restoreAllMocks();
    storageDir = mkdtempSync(join(tmpdir(), "signals-uncertain-dispatch-"));
    env = {
      ...process.env,
      RTX_APP_ID: "uncertain-app",
      RTX_API_BASE_URL: "http://127.0.0.1:3998",
      STORAGE_DIR: storageDir,
    };
    seedTemplates();
    templateId = getSystemTemplateByName(CONTACT_WEB_RESEARCH_TEMPLATE_NAME)!.id;
    claimTemplateThreadSlug(templateId, null, SHARED);
    rtx = statefulRtx();
    researchTargetMocks.prepareContactWebResearchTarget.mockReset().mockResolvedValue({
      ok: true,
      target: {
        targetId: "t", platform: "linkedin", source: "default", sessionName: "signals-publish",
        startUrl: "https://www.linkedin.com/in/x", expectedHandle: "/in/x", verifiedHandle: "/in/x",
        leaseId: "lease", leaseExpiresAt: 1_800_000_000, preparedAt: 1_799_999_400,
      },
    });
    researchTargetMocks.releaseContactWebResearchTarget.mockReset().mockReturnValue({
      leaseId: "lease", released: true, alreadyGone: false,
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

  async function dispatch(mode: Mode) {
    rtx.state.mode = mode;
    const contact = createContact({ name: `Research ${Math.random()}` });
    const result = await runTemplateViaRtx(
      { templateId, config: { contactId: contact.id }, signalsBaseUrl: "http://127.0.0.1:3099" },
      env,
      rtx.impl,
    );
    return { contact, result };
  }

  /** Point the route (process.env, global fetch) at the same RTX mock. */
  function routeUsesMock() {
    vi.stubEnv("RTX_APP_ID", env.RTX_APP_ID!);
    vi.stubEnv("RTX_API_BASE_URL", env.RTX_API_BASE_URL!);
    vi.stubEnv("STORAGE_DIR", storageDir);
    vi.stubGlobal("fetch", rtx.impl);
  }

  it("keeps the run running, its resources held and no failure recorded", async () => {
    const { result } = await dispatch("unknown409");

    expect(result).toMatchObject({
      success: true,
      threadSlug: SHARED,
      dispatchState: "uncertain",
      dispatchMessage: UNCERTAIN_DISPATCH_MESSAGE,
    });
    const run = getWorkflowRun(result.workflowRunId!)!;
    expect(run.status).toBe("running");
    expect(run.completedAt).toBeNull();
    expect(run.errorItems).toBe(0);
    expect(JSON.parse(run.errors ?? "[]")).toEqual([]);
    expect(JSON.parse(run.result ?? "{}")).not.toHaveProperty("errorCode");
    expect(readWorkflowTerminalLifecycle(run.config)).toMatchObject({
      dispatch: { state: "uncertain", routing: { threadSlug: SHARED } },
    });
    // Cleanup intent is recorded at dispatch, as for an accepted run; the reconciler only acts on
    // it once the run has settled, so the agent's terminal is not torn down under it.
    expect(readWorkflowTerminalLifecycle(run.config)?.cleanup.reason).toBe(
      "workflow_completed_resumable",
    );
    expect(listWorkflowRunsPendingTerminalCleanup().map((pending) => pending.id)).not.toContain(
      run.id,
    );
    // The agent may be using the research target: neither the lease nor the browser is released.
    expect(researchTargetMocks.releaseContactWebResearchTarget).not.toHaveBeenCalled();
    expect(resourceTeardown.stopRunningRtxBrowserSessions).not.toHaveBeenCalled();
    expect(listWorkflowSteps(run.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tool: "rtx_terminal_agent", status: "pending" }),
      ]),
    );
    expect(listWorkflowSteps(run.id).some((step) => step.stepType === "error")).toBe(false);
    expect(rtx.state.unexpected).toEqual([]);
  });

  it("completes cleanly when the agent reports back late, with no launch_failed left over", async () => {
    const { contact, result } = await dispatch("unknown409");
    const runId = result.workflowRunId!;
    backdate(runId, 5);

    const completion = await handleCompleteWorkflowRun({
      runId,
      status: "completed",
      summary: "Researched after all",
      result: CLEAN_RESEARCH_RESULT,
    });

    expect(completion.success).toBe(true);
    const run = getWorkflowRun(runId)!;
    expect(run.status).toBe("completed");
    expect(JSON.parse(run.result ?? "{}")).not.toHaveProperty("errorCode");
    expect(JSON.parse(run.errors ?? "[]")).toEqual([]);
    expect(getContactWebResearchState(contact.id)).toMatchObject({
      status: "succeeded",
      workflowRunId: runId,
      errorCode: null,
    });

    // The thread that delivered the late handoff stays the template's thread.
    const next = await dispatch("accept");
    expect(next.result).toMatchObject({ success: true, threadSlug: SHARED, threadResolution: "reused" });
    expect(getTemplate(templateId)?.rtxThreadSlug).toBe(SHARED);
  });

  it("does not replace the shared thread for the next contact while the run is live", async () => {
    const first = await dispatch("unknown409");
    const second = await dispatch("accept");

    expect(second.result).toMatchObject({ success: true, threadSlug: SHARED, threadResolution: "reused" });
    expect(rtx.state.sends).toEqual([SHARED, SHARED]);
    expect(getTemplate(templateId)?.rtxThreadSlug).toBe(SHARED);
    expect(getWorkflowRun(first.result.workflowRunId!)?.status).toBe("running");
  });

  it("ends as dispatch_lost after the liveness window when the agent never reports", async () => {
    const { contact, result } = await dispatch("unknown409");
    const runId = result.workflowRunId!;
    backdate(runId, 20);

    const outcome = await releaseLostWorkflowDispatch(runId, env, rtx.impl);

    expect(outcome).toMatchObject({ released: true, runId });
    const run = getWorkflowRun(runId)!;
    expect(run.status).toBe("failed");
    expect(JSON.parse(run.result ?? "{}")).toMatchObject({ errorCode: "dispatch_lost", dispatchLost: true });
    expect(getContactWebResearchState(contact.id)).toMatchObject({
      status: "failed",
      errorCode: "dispatch_lost",
    });
    expect(readWorkflowTerminalLifecycle(run.config)?.cleanup.requested).toBe(true);

    // Only now is the thread treated as lost, and the next dispatch moves off it.
    const next = await dispatch("accept");
    expect(next.result).toMatchObject({ success: true, threadResolution: "replaced" });
    expect(rtx.state.sends.at(-1)).not.toBe(SHARED);
  });

  it("answers the route with 202 and a poll instruction, and refuses a re-POST with the live run id", async () => {
    routeUsesMock();
    rtx.state.mode = "unknown409";
    const contact = createContact({ name: "Cold Thread" });
    const url = `http://127.0.0.1:3000/api/contacts/${contact.id}/web-research`;
    const ctx = () => ({ params: Promise.resolve({ id: contact.id }) });

    const first = await POST(new NextRequest(url, { method: "POST" }), ctx());
    const firstBody = await first.json();
    expect(first.status).toBe(202);
    expect(firstBody).toMatchObject({
      workflowRunId: expect.any(String),
      dispatchState: "uncertain",
      message: UNCERTAIN_DISPATCH_MESSAGE,
      pollPath: `/api/contacts/${contact.id}/web-research`,
    });
    const sendsAfterFirst = rtx.state.sends.length;

    // The caller re-POSTs anyway (and RTX would now accept): no second run, no second send.
    rtx.state.mode = "accept";
    const again = await POST(new NextRequest(url, { method: "POST" }), ctx());
    expect(again.status).toBe(409);
    await expect(again.json()).resolves.toMatchObject({
      code: "ENRICHMENT_IN_PROGRESS",
      details: { workflowRunId: firstBody.workflowRunId },
    });
    expect(rtx.state.sends).toHaveLength(sendsAfterFirst);
    expect(
      db.select().from(workflowRuns).where(eq(workflowRuns.templateId, templateId)).all(),
    ).toHaveLength(1);

    const polled = await GET(new NextRequest(url), ctx());
    await expect(polled.json()).resolves.toMatchObject({
      status: "pending",
      workflowRunId: firstBody.workflowRunId,
    });
    expect(rtx.state.unexpected).toEqual([]);
  });
});
