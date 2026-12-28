import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleUpdateOrg } from "@/lib/agent-tools/graph-handlers";
import { handleCompleteWorkflowRun } from "@/lib/agent-tools/handlers";
import { db } from "@/lib/db/client";
import { createOrg } from "@/lib/db/queries/orgs";
import { createTemplate, getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, createWorkflowStep, getWorkflowRun } from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import { COMPANY_PROFILE_ENRICHMENT_TEMPLATE_NAME } from "@/lib/db/seed-templates";
import { getOrgEnrichmentState } from "@/lib/orgs/enrichment";
import {
  runWorkflowTerminalMaintenancePass,
  stopWorkflowTerminalCleanupReconciler,
} from "@/lib/rtx/workflow-terminal-reconciler-runner";
import { resetCoreTables } from "@/test/db";

const WORKSPACE = "f3a8c2e1-0000-4000-8000-000000000001";
const THREAD = "enrichment-thread";
const OWN = "cli-agent:own";
const MINUTE_MS = 60_000;

type Row = Record<string, unknown>;

/** A terminal as RealTimeX lists it while it is open: idle, unless `over` says otherwise. */
const open = (over: Row = {}): Row => ({
  id: OWN,
  source: "live",
  status: "running",
  chatLinkedTurnStateKnown: true,
  turnEvidence: { untrackedInput: false },
  ...over,
});
const closed = (status: string, over: Row = {}): Row => ({ id: OWN, source: "history", status, ...over });

/** A fake RealTimeX. The open terminals are what each question in turn gets; the last answer stays. */
let openTerminals: Array<Row[] | Response>;
let closedTerminals: Row[];
let asked: number;
let onAsked: (question: number) => void;
let onAskedClosed: () => void;
let stopped: string[];

const list = (sessions: Row[]) =>
  Response.json({
    success: true,
    workspaces: [{ workspaceSlug: WORKSPACE, threads: [{ threadSlug: THREAD, sessions }] }],
  });

const browser = (sessionName: string) => {
  const at = new Date(Date.now() - 5 * MINUTE_MS).toISOString();
  return {
    sessionName,
    status: "running",
    running: true,
    owner: { kind: "agent", workspaceSlug: WORKSPACE, threadSlug: THREAD, at, live: "active" },
    control: { mode: "agent", agent: { clients: 1, lastCommandAt: at, active: false }, person: { since: null }, startedBy: null },
    createdAt: at,
    lastUsedAt: at,
  };
};

function createQuietRun(minutes: number, config: Row = { companyEnrichment: { version: 1 }, orgId: "org-1" }) {
  const at = Math.floor((Date.now() - minutes * MINUTE_MS) / 1000);
  const template = getSystemTemplateByName(COMPANY_PROFILE_ENRICHMENT_TEMPLATE_NAME) ?? createTemplate({
    name: COMPANY_PROFILE_ENRICHMENT_TEMPLATE_NAME,
    templateType: "enrichment",
    status: "active",
    isSystem: 1,
  });
  const run = createWorkflowRun({
    templateId: template.id,
    workflowType: "enrich",
    status: "running",
    trigger: "template",
    startedAt: at,
    config: JSON.stringify({ rtxRuntimeSessionId: OWN, rtxWorkspaceSlug: WORKSPACE, rtxThreadSlug: THREAD, ...config }),
  });
  db.update(workflowRuns).set({ createdAt: at, updatedAt: at }).where(eq(workflowRuns.id, run.id)).run();
  return run.id;
}

const step = (runId: string) =>
  createWorkflowStep({ workflowRunId: runId, stepIndex: 0, stepType: "tool_call", status: "completed", tool: "query_orgs" });
/** A terminal that is idle since its last turn ended. */
const turnEnded = (minutesAgo: number, over: Row = {}) =>
  open({ turnEvidence: { untrackedInput: false, lastTurnCompleteAtMs: Date.now() - minutesAgo * MINUTE_MS }, ...over });

const statusOf = (runId: string) => getWorkflowRun(runId)!.status;

describe("an enrichment that its agent has left (#388)", () => {
  beforeEach(() => {
    resetCoreTables();
    stopWorkflowTerminalCleanupReconciler();
    vi.stubEnv("RTX_APP_ID", "synthetic-signals");
    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:3001");
    openTerminals = [[open()]];
    closedTerminals = [];
    asked = 0;
    onAsked = () => {};
    onAskedClosed = () => {};
    stopped = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/cli/list-terminal-sessions") {
        if (url.searchParams.get("includeClosed") !== "false") {
          onAskedClosed();
          return list([...closedTerminals]);
        }
        const answer = openTerminals[Math.min(asked, openTerminals.length - 1)]!;
        asked += 1;
        onAsked(asked);
        return answer instanceof Response ? answer.clone() : list(answer);
      }
      if (url.pathname === "/cli/list-browser-sessions") {
        return Response.json({ success: true, sessions: [browser("agent-made"), browser("signals-publish")] });
      }
      if (url.pathname.startsWith("/cli/stop-browser-session/")) {
        stopped.push(decodeURIComponent(url.pathname.split("/").at(-1)!));
      }
      return Response.json({ success: true });
    }));
  });

  afterEach(() => {
    stopWorkflowTerminalCleanupReconciler();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    ["is idle", [open()], []],
    ["was closed", [], [closed("stopped")]],
    ["was closed moments ago", [], [closed("exited", { source: "live" })]],
    ["was quit by the agent, next to another idle one", [open({ id: "cli-agent:other" })], [closed("completed")]],
    ["had its last turn 46 minutes ago", [turnEnded(46)], []],
  ] as Array<[string, Row[], Row[]]>)("ends after 45 minutes when its terminal %s", async (_name, now, past) => {
    openTerminals = [now];
    closedTerminals = past;
    const runId = createQuietRun(46);
    await runWorkflowTerminalMaintenancePass();

    expect(statusOf(runId)).toBe("failed");
    expect(stopped).toEqual(["agent-made"]);
    const state = getOrgEnrichmentState("org-1");
    expect(state).toMatchObject({ status: "failed", workflowRunId: runId });
    expect(state.message).toContain("no sign from its agent for 45 minutes");
    expect(state.message).toContain("If the agent still reports, its report counts.");
    expect(state.message).toContain("You can start the enrichment again.");
  });

  it.each([
    ["it works", [open({ chatLinkedPendingTurn: { id: "t", state: "dispatched" } })], []],
    ["a turn waits for it", [open({ chatLinkedQueuedTurns: [{ id: "t", state: "queued" }] })], []],
    ["it works in the background", [open({ chatLinkedBackgroundActivity: { status: "running" } })], []],
    ["somebody typed into it", [open({ turnEvidence: { untrackedInput: true } })], []],
    ["its state isn't known", [open({ chatLinkedTurnStateKnown: undefined })], []],
    ["it isn't listed at all", [], []],
    ["its past has no end", [], [closed("started")]],
    ["its past has an error", [], [closed("failed")]],
    ["only one of its two records has an end", [], [closed("stopped"), closed("failed", { id: "resumed", aliases: [OWN] })]],
    ["its last turn ended 5 minutes ago", [turnEnded(5)], []],
    ["its last turn ended 44 minutes ago", [turnEnded(44)], []],
    ["it was closed and the last turn of another one ended 44 minutes ago",
      [turnEnded(44, { id: "cli-agent:other" })], [closed("stopped")]],
    ["only another one was closed", [], [closed("stopped", { id: "cli-agent:other" })]],
    ["it was closed and another one works in the thread",
      [open({ id: "cli-agent:other", chatLinkedPendingTurn: { id: "t", state: "dispatched" } })], [closed("stopped")]],
    ["RealTimeX gives no answer", Response.json({ success: false }, { status: 503 }), [closed("stopped")]],
  ] as Array<[string, Row[] | Response, Row[]]>)("goes on after 45 minutes when %s", async (_name, now, past) => {
    openTerminals = [now];
    closedTerminals = past;
    const runId = createQuietRun(200);
    await runWorkflowTerminalMaintenancePass();
    expect(statusOf(runId)).toBe("running");
    expect(stopped).toEqual([]);
  });

  it("goes on before 45 minutes, and when the last step is younger than that", async () => {
    const young = createQuietRun(44);
    const active = createQuietRun(200);
    step(active);
    await runWorkflowTerminalMaintenancePass();
    expect([statusOf(young), statusOf(active)]).toEqual(["running", "running"]);
  });

  it("takes a value that the run saved on its company for a sign, and no other value", async () => {
    const org = createOrg({ name: "Synthetic Works", source: "manual" });
    const silent = createQuietRun(200, { companyEnrichment: { version: 1 }, orgId: org.id });
    const saving = createQuietRun(200, { companyEnrichment: { version: 1 }, orgId: org.id });
    await handleUpdateOrg({ orgId: org.id, location: "Test City" });
    await handleUpdateOrg({ orgId: org.id, industry: "Testing", workflowRunId: saving });
    await runWorkflowTerminalMaintenancePass();
    expect([statusOf(silent), statusOf(saving)]).toEqual(["failed", "running"]);
  });

  it("leaves a run of another kind to the time limit", async () => {
    const runId = createQuietRun(200, {});
    await runWorkflowTerminalMaintenancePass();
    expect(statusOf(runId)).toBe("running");
  });

  it("lets a time limit that somebody has set decide alone", async () => {
    const runId = createQuietRun(200);
    vi.stubEnv("WORKFLOW_TERMINAL_RUN_TIMEOUT_MS", String(5 * 60 * MINUTE_MS));
    await runWorkflowTerminalMaintenancePass();
    expect(statusOf(runId)).toBe("running");
  });

  it.each(["0", "", "abc"])("keeps the 45 minutes when the limit is no positive number (%j)", async (limit) => {
    const runId = createQuietRun(46);
    vi.stubEnv("WORKFLOW_TERMINAL_RUN_TIMEOUT_MS", limit);
    await runWorkflowTerminalMaintenancePass();
    expect(statusOf(runId)).toBe("failed");
  });

  it("goes on when a new turn began before the second look", async () => {
    openTerminals = [[open()], [open({ chatLinkedPendingTurn: { id: "t", state: "dispatched" } })]];
    const runId = createQuietRun(200);
    await runWorkflowTerminalMaintenancePass();
    expect(asked).toBe(2);
    expect(statusOf(runId)).toBe("running");
    expect(stopped).toEqual([]);
  });

  it.each([1, 2])("goes on when a sign came in during look %i", async (look) => {
    const runId = createQuietRun(200);
    onAsked = (question) => {
      if (question !== look) return;
      step(runId);
    };
    await runWorkflowTerminalMaintenancePass();
    expect(asked).toBeGreaterThanOrEqual(look);
    expect(statusOf(runId)).toBe("running");
  });

  it("keeps a report that came in during the last look", async () => {
    const reported = createQuietRun(200);
    onAsked = (question) => {
      if (question !== 2) return;
      db.update(workflowRuns)
        .set({ status: "completed", result: JSON.stringify({ message: "Done" }) })
        .where(eq(workflowRuns.id, reported))
        .run();
    };
    await runWorkflowTerminalMaintenancePass();
    expect(statusOf(reported)).toBe("completed");
    expect(getOrgEnrichmentState("org-1").message).toBe("Done");
  });

  it.each([
    ["with a message", { fieldsUpdated: ["website"], message: "Found the website" }],
    ["without one", { fieldsUpdated: ["website"] }],
  ] as Array<[string, { fieldsUpdated: string[]; message?: string }]>)("shows a report that comes after the end like one in time, %s", async (_name, result) => {
    const report = async (minutes: number, orgId: string) => {
      const runId = createQuietRun(minutes, { companyEnrichment: { version: 1 }, orgId });
      await runWorkflowTerminalMaintenancePass();
      const before = statusOf(runId);
      await handleCompleteWorkflowRun({ runId, status: "completed", result });
      const { workflowRunId: _id, lastRunAt: _at, ...shown } = getOrgEnrichmentState(orgId);
      return { before, errors: JSON.parse(getWorkflowRun(runId)!.errors ?? "[]"), shown };
    };
    const inTime = await report(1, "org-1");
    const late = await report(200, "org-2");
    expect([inTime.before, late.before]).toEqual(["running", "failed"]);
    expect(late.errors).toEqual([]);
    expect(late.shown).toEqual(inTime.shown);
    expect(late.shown.message).toBe(result.message ?? null);
  });

  it.each([
    ["is idle", [open()], [], ["agent-made"]],
    ["was closed", [], [closed("stopped")], ["agent-made"]],
    ["isn't listed at all", [], [], []],
    ["has an unknown state", [open({ chatLinkedTurnStateKnown: undefined })], [], []],
  ] as Array<[string, Row[], Row[], string[]]>)(
    "a lost web research ends after 15 minutes; its agent's browser stops with it if the terminal %s",
    async (_name, now, past, expected) => {
      openTerminals = [now];
      closedTerminals = past;
      const runId = createQuietRun(16, { contactWebResearch: { version: 1 } });
      await runWorkflowTerminalMaintenancePass();
      expect(statusOf(runId)).toBe("failed");
      expect(stopped).toEqual(expected);
    },
  );

  it.each(["open", "closed"])("a web research goes on when a step came in while its %s terminal was read", async (which) => {
    const runId = createQuietRun(16, { contactWebResearch: { version: 1 } });
    if (which === "open") {
      onAsked = () => void step(runId);
    } else {
      openTerminals = [[]];
      closedTerminals = [closed("stopped")];
      onAskedClosed = () => void step(runId);
    }
    await runWorkflowTerminalMaintenancePass();
    expect(statusOf(runId)).toBe("running");
    expect(stopped).toEqual([]);
  });
});
