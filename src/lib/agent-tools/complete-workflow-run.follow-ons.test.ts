/** A run whose end is reported more than once (#812): follow-on runs, webhook and orchestrator's brief. */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { POST as postWorkflowCompleted } from "@/app/api/webhooks/workflow-completed/route";
import * as templateRunner from "@/lib/agents/run-template-via-rtx";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { acquireSessionLease, getSessionLeaseById } from "@/lib/leases/session-lease";
import * as orchestratorBrief from "@/lib/rtx/orchestrator-brief";
import * as orchestratorThread from "@/lib/rtx/orchestrator-thread";
import * as browserTeardown from "@/lib/rtx/run-browser-teardown";
import * as rtxEnv from "@/lib/rtx/env";
import * as runtimeSessions from "@/lib/rtx/runtime-sessions";
import * as workflowCompletionThread from "@/lib/rtx/workflow-completion-thread";
import { runWorkflowTerminalMaintenancePass } from "@/lib/rtx/workflow-terminal-reconciler-runner";
import { TERMINAL_RUN_TIMEOUT_SUMMARY } from "@/lib/rtx/workflow-run-watchdog-markers";
import {
  beginWorkflowTerminalDispatch, settleWorkflowTerminalDispatch, writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import * as workflowEvents from "@/lib/webhooks/workflow-events";
import { buildWorkflowCascadeConfig, type FollowOnActionType } from "@/lib/workflows/cascade-types";
import { resetCoreTables } from "@/test/db";
import { withProfilePipeline } from "@/test/follow-on-pipeline";

type Answer = {
  success: boolean;
  status: string;
  message: string;
  cascadeResult?: {
    triggered: boolean;
    childRunId?: string;
    childRunIds?: string[];
    existingChildRunIds?: string[];
    childRuns?: Array<{ runId: string; status: string; startedNow: boolean }>;
    reason?: string;
    contactsNotPassedOn?: Array<{ followOnAction: string; childRunId: string; contactIds: string[] }>;
  };
};
type Hook = { headers: Record<string, string>; body: Record<string, unknown> };

const HOOK_URL = "http://hooks.example/signals";
let hooks: Hook[];
let answerHook: () => Response | Promise<Response>;

beforeEach(() => {
  resetCoreTables();
  vi.restoreAllMocks();
  hooks = [];
  answerHook = () => new Response("{}", { status: 200 });
  vi.stubEnv("SIGNALS_WEBHOOK_URL", HOOK_URL);
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === HOOK_URL) {
      hooks.push({ headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
      return answerHook();
    }
    return new Response("{}", { status: 404 });
  }));
  vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({ posted: false });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const PATROL = "Social Intent Patrol";
const NURTURE = "Contact Relationship Nurture";
const template = (name: string, config: Record<string, unknown> = {}) =>
  createTemplate({ name, templateType: "engagement", status: "active", config: JSON.stringify(config) });

function parentRun(followOnActions: FollowOnActionType[] = ["social_patrol"], config: Record<string, unknown> = {}) {
  return createWorkflowRun({
    workflowType: "agent",
    status: "running",
    startedAt: 1_800_000_000,
    config: JSON.stringify({
      cascadeConfig: buildWorkflowCascadeConfig({ followOnActions, cascadePolicy: "immediate" }),
      ...config,
    }),
  });
}

const contact = (name = "Ada Probe") => createContact({ name }).id;
const report = (runId: string, status: "completed" | "failed", createdContactIds: string[] = [], more: Record<string, unknown> = {}) =>
  invokeAgentTool("complete_workflow_run", { runId, status, createdContactIds, ...more }) as Promise<Answer>;
const postRoute = async (runId: string, createdContactIds: string[] = []) =>
  (await postWorkflowCompleted(new Request("http://localhost/api/webhooks/workflow-completed", {
    method: "POST", body: JSON.stringify({ runId, createdContactIds }),
  }) as never)).json() as Promise<Answer & { outboundDelivered: boolean }>;
const childrenOf = (runId: string) =>
  db.select().from(workflowRuns).where(eq(workflowRuns.parentWorkflowId, runId)).all();
const contactsOf = (childRunId: string) =>
  (JSON.parse(getWorkflowRun(childRunId)!.config!) as { targetContactIds: string[] }).targetContactIds;

/** RealTimeX is there, and the launch of a child does what `launch` says. */
function withRealTimeX(launch: (childRunId: string) => void | Promise<void> = () => {}) {
  vi.spyOn(rtxEnv, "isRtxEmbedded").mockReturnValue(true);
  return vi.spyOn(templateRunner, "runTemplateViaRtx").mockImplementation(async (input) => {
    await launch(input.existingRunId!);
    updateWorkflowRun(input.existingRunId!, { status: "running", startedAt: 1_800_000_100 });
    return { success: true, workflowRunId: input.existingRunId! } as never;
  });
}

describe("follow-on runs of a run whose end is reported again", () => {
  it("starts one run for two reports, and the second answer names it", async () => {
    template(PATROL);
    const run = parentRun();
    const ada = contact();
    const first = await report(run.id, "completed", [ada]);
    const second = await report(run.id, "completed", [ada]);

    expect(childrenOf(run.id)).toHaveLength(1);
    const [child] = childrenOf(run.id);
    expect(first.cascadeResult).toMatchObject({ triggered: true, childRunIds: [child!.id] });
    expect(first.cascadeResult!.existingChildRunIds).toBeUndefined();
    expect(second).toMatchObject({ success: true, status: "completed" });
    expect(second.cascadeResult).toMatchObject({
      triggered: true, childRunIds: [child!.id], existingChildRunIds: [child!.id],
    });
    expect(second.message).toContain(child!.id);
    expect(hooks).toHaveLength(1);
  });

  it("starts and launches one run for reports that arrive together", async () => {
    template(PATROL);
    const launch = withRealTimeX(() => new Promise((resolve) => setTimeout(resolve, 20)));
    const run = parentRun();
    const ada = contact();
    const answers = await Promise.all([1, 2, 3].map(() => report(run.id, "completed", [ada])));

    const [child, ...others] = childrenOf(run.id);
    expect(others).toHaveLength(0);
    expect(launch).toHaveBeenCalledTimes(1);
    for (const answer of answers) expect(answer.cascadeResult!.childRunIds).toEqual([child!.id]);
    expect(hooks).toHaveLength(1);
  });

  it("goes on after a stop between the end of the run and the start of its follow-on", async () => {
    template(PATROL);
    const launch = withRealTimeX();
    const run = parentRun();
    const ada = contact();
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockRejectedValueOnce(new Error("Signals was stopped"));
    await expect(report(run.id, "completed", [ada])).rejects.toThrow();
    expect(getWorkflowRun(run.id)!.status).toBe("completed");
    expect(childrenOf(run.id).map((child) => child.status)).toEqual(["pending"]);
    expect(launch).not.toHaveBeenCalled();

    const next = await report(run.id, "completed", [ada]);
    const [child] = childrenOf(run.id);
    expect(next.cascadeResult!.childRuns).toEqual([{ runId: child!.id, status: "running", startedNow: true }]);
    expect(next.message).toContain(`${child!.id} (running, started now)`);
    const last = await report(run.id, "completed", [ada]);
    expect(last.cascadeResult!.childRuns).toEqual([{ runId: child!.id, status: "running", startedNow: false }]);
    expect(last.message).toContain(`${child!.id} (running, there already, not started again)`);
    expect(childrenOf(run.id).map((entry) => entry.status)).toEqual(["running"]);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(hooks).toHaveLength(1);
  });

  describe("the maintenance pass", () => {
    const MINUTE = 60_000;
    /** The end of a run is stored with its follow-on, and Signals stops before it starts that one. */
    async function stopBeforeTheStart() {
      template(PATROL);
      const run = parentRun();
      vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockRejectedValueOnce(new Error("Signals was stopped"));
      await expect(report(run.id, "completed", [contact()])).rejects.toThrow();
      return childrenOf(run.id)[0]!.id;
    }
    const later = (ms: number) => {
      const now = Date.now() + ms;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
    };
    const pass = () => runWorkflowTerminalMaintenancePass({
      releaseLostDispatches: async () => {}, releaseStaleRuns: async () => {}, sweepRunbooks: async () => {},
      reconcileCleanups: async () => {}, sendWaiting: async () => {},
      stopLateBrowsers: async () => ({ stopped: [], failed: [], skipped: [] }) as never,
    });

    it("starts it once, also with a report at the same time", async () => {
      const launch = withRealTimeX(() => new Promise((resolve) => setTimeout(resolve, 20)));
      const childRunId = await stopBeforeTheStart();
      await pass();
      expect(launch).not.toHaveBeenCalled();

      later(3 * MINUTE);
      await pass();
      await Promise.all([pass(), workflowEvents.launchFollowOnOnce(childRunId)]);
      await pass();
      expect(getWorkflowRun(childRunId)!.status).toBe("running");
      expect(launch).toHaveBeenCalledTimes(1);
    });

    it("leaves it alone after a day, and without RealTimeX", async () => {
      const childRunId = await stopBeforeTheStart();
      later(3 * MINUTE);
      await pass();
      const launch = withRealTimeX();
      later(24 * 60 * MINUTE);
      await pass();
      expect(launch).not.toHaveBeenCalled();
      expect(getWorkflowRun(childRunId)!.status).toBe("pending");
    });

    it("starts no other pending run", async () => {
      const launch = withRealTimeX();
      const { id: templateId } = template(PATROL);
      const cascadeConfig = { followOnActions: [], startedBy: "run_end" };
      const waiting = { since: Date.now(), behindRunId: null, start: {} };
      for (const config of [{}, { cascadeConfig: { ...cascadeConfig, startedBy: "dispatch" } }, { cascadeConfig, _waiting: waiting }]) {
        createWorkflowRun({ templateId, workflowType: "agent", status: "pending", config: JSON.stringify(config) });
      }
      later(3 * MINUTE);
      await pass();
      expect(launch).not.toHaveBeenCalled();
    });
  });

  it("starts the follow-on of an end that an older version stored without one", async () => {
    template(PATROL);
    const run = parentRun();
    updateWorkflowRun(run.id, { status: "completed", completedAt: 1_800_000_050 });
    await report(run.id, "completed", [contact()]);
    expect(childrenOf(run.id)).toHaveLength(1);
  });

  it("knows a follow-on that an older version started", async () => {
    const patrol = template(PATROL);
    const run = parentRun();
    const ada = contact();
    const old = createWorkflowRun({
      templateId: patrol.id, workflowType: "agent", status: "completed", parentWorkflowId: run.id,
      config: JSON.stringify({
        targetContactIds: [ada], cascadeConfig: buildWorkflowCascadeConfig({ followOnActions: [], targetContactIds: [ada] }),
      }),
    });
    const answer = await report(run.id, "completed", [ada]);
    expect(childrenOf(run.id)).toHaveLength(1);
    expect(answer.cascadeResult!.existingChildRunIds).toEqual([old.id]);
  });

  it("starts only those of several follow-ons that aren't there yet", async () => {
    template(PATROL);
    const run = parentRun(["social_patrol", "contact_nurture"]);
    const ada = contact();
    const first = await report(run.id, "completed", [ada]);
    expect(first.cascadeResult!.childRunIds).toHaveLength(1);

    template(NURTURE);
    const second = await report(run.id, "completed", [ada]);
    expect(childrenOf(run.id)).toHaveLength(2);
    expect(second.cascadeResult!.childRunIds).toHaveLength(2);
    expect(second.cascadeResult!.existingChildRunIds).toEqual(first.cascadeResult!.childRunIds);
  });

  it("launches again neither a follow-on that failed nor one that has ended", async () => {
    template(PATROL);
    const launch = withRealTimeX(() => { throw new Error("RealTimeX refused"); });
    const run = parentRun();
    const ada = contact();
    const { cascadeResult } = await report(run.id, "completed", [ada]);
    const second = await report(run.id, "completed", [ada]);
    expect(launch).toHaveBeenCalledTimes(1);
    const childRunId = cascadeResult!.childRunIds![0]!;
    expect(getWorkflowRun(childRunId)!.status).toBe("failed");
    expect(cascadeResult!.childRuns).toEqual([{ runId: childRunId, status: "failed", startedNow: true }]);
    expect(second.cascadeResult!.childRuns).toEqual([{ runId: childRunId, status: "failed", startedNow: false }]);
    expect(second.message).toContain(`${childRunId} (failed, there already, not started again)`);
  });

  it("leaves dispatch_follow_on_workflow as it is: each call starts one", async () => {
    template(PATROL);
    const run = parentRun();
    const ada = contact();
    const dispatch = () => invokeAgentTool("dispatch_follow_on_workflow", {
      parentWorkflowRunId: run.id, followOnAction: "social_patrol", contactIds: [ada],
    });
    await dispatch();
    await dispatch();
    expect(childrenOf(run.id)).toHaveLength(2);
    await report(run.id, "completed", [ada]);
    await report(run.id, "completed", [ada]);
    expect(childrenOf(run.id)).toHaveLength(3);
  });
});

describe("the profile pipeline as a follow-on, with its real runner", () => {
  it("reaches contacts of a later report with the tool that the answer names", async () => {
    const { reached } = withProfilePipeline();
    const run = parentRun(["profile_pipeline"]);
    const [ada, bo] = [contact(), contact("Bo Probe")];
    await report(run.id, "failed", [ada]);
    await vi.waitFor(() => expect(reached).toEqual([ada]));

    const answer = await report(run.id, "completed", [ada, bo]);
    const [missing] = answer.cascadeResult!.contactsNotPassedOn!;
    expect(missing!.contactIds).toEqual([bo]);
    expect(answer.message).toContain("dispatch_follow_on_workflow");
    const dispatched = await invokeAgentTool("dispatch_follow_on_workflow", {
      parentWorkflowRunId: run.id, followOnAction: missing!.followOnAction, contactIds: missing!.contactIds,
    }) as { success: boolean };
    expect(dispatched.success).toBe(true);
    await vi.waitFor(() => expect(reached).toEqual([ada, bo]));

    // The answer got lost, and the agent asks again: nobody is left to name.
    const again = await report(run.id, "completed", [ada, bo]);
    expect(again.cascadeResult!.contactsNotPassedOn).toBeUndefined();
    expect(templateRunner.runTemplateViaRtx).not.toHaveBeenCalled();
  });

  it.each([51, 60])("takes 50 of %i contacts, and the rest with the tool that the answer names", async (count) => {
    const { reached } = withProfilePipeline();
    const run = parentRun(["profile_pipeline"]);
    const everybody = Array.from({ length: count }, (_, index) => contact(`Probe ${index}`));
    const rest = everybody.slice(50);
    const answer = await report(run.id, "completed", everybody);
    const childRunId = answer.cascadeResult!.childRunId!;
    await vi.waitFor(() => expect(getWorkflowRun(childRunId)!.status).toBe("completed"));
    expect(reached).toEqual(everybody.slice(0, 50));
    expect(contactsOf(childRunId)).toEqual(everybody.slice(0, 50));
    const named = [{ followOnAction: "profile_pipeline", childRunId, contactIds: rest }];
    expect(answer.cascadeResult!.contactsNotPassedOn).toEqual(named);
    expect(answer.message).toContain("dispatch_follow_on_workflow");
    expect((await report(run.id, "completed", everybody)).cascadeResult!.contactsNotPassedOn).toEqual(named);

    await invokeAgentTool("dispatch_follow_on_workflow", {
      parentWorkflowRunId: run.id, followOnAction: "profile_pipeline", contactIds: rest,
    });
    await vi.waitFor(() => expect(reached).toEqual(everybody));
    expect((await report(run.id, "completed", everybody)).cascadeResult!.contactsNotPassedOn).toBeUndefined();
  });

  it("doesn't name those of the rest that an agent started a run for before the end", async () => {
    withProfilePipeline();
    const run = parentRun(["profile_pipeline"]);
    const everybody = Array.from({ length: 52 }, (_, index) => contact(`Probe ${index}`));
    await invokeAgentTool("dispatch_follow_on_workflow", {
      parentWorkflowRunId: run.id, followOnAction: "profile_pipeline", contactIds: [everybody[50]],
    });
    const [missing] = (await report(run.id, "completed", everybody)).cascadeResult!.contactsNotPassedOn!;
    expect(missing!.contactIds).toEqual([everybody[51]]);
  });

  it("isn't used up by a report without contacts", async () => {
    const { reached } = withProfilePipeline();
    const run = parentRun(["profile_pipeline"]);
    const empty = await report(run.id, "completed");
    expect(childrenOf(run.id)).toHaveLength(0);
    expect(empty.cascadeResult).toMatchObject({ triggered: false, reason: expect.stringContaining("profile_pipeline") });

    const ada = contact();
    await report(run.id, "completed", [ada]);
    await report(run.id, "completed", [ada]);
    await vi.waitFor(() => expect(reached).toEqual([ada]));
    expect(childrenOf(run.id)).toHaveLength(1);
  });

  it("isn't used up by a run of an older version that failed for want of contacts", async () => {
    const { reached } = withProfilePipeline();
    const run = parentRun(["profile_pipeline"]);
    const ada = contact();
    const { cascadeResult } = await report(run.id, "completed", [ada]);
    const child = getWorkflowRun(cascadeResult!.childRunId!)!;
    db.delete(workflowRuns).where(eq(workflowRuns.id, child.id)).run();
    createWorkflowRun({
      templateId: child.templateId, workflowType: "enrich", status: "failed", parentWorkflowId: run.id,
      errors: JSON.stringify(["Pipeline cascade has no target contacts"]),
      config: JSON.stringify({ targetContactIds: [], cascadeConfig: buildWorkflowCascadeConfig({ followOnActions: [], targetContactIds: [] }) }),
    });
    reached.length = 0;
    await report(run.id, "completed", [ada]);
    await vi.waitFor(() => expect(reached).toEqual([ada]));
    expect(childrenOf(run.id)).toHaveLength(2);
  });
});

describe("the contacts of a follow-on that failed", () => {
  /** What the next report says about a contact whose follow-on run `launch` started. */
  async function namedAfter(launch: (childRunId: string) => unknown) {
    template(PATROL);
    vi.spyOn(rtxEnv, "isRtxEmbedded").mockReturnValue(true);
    vi.spyOn(templateRunner, "runTemplateViaRtx").mockImplementation(async (input) => await launch(input.existingRunId!) as never);
    const run = parentRun();
    const ada = contact();
    const { cascadeResult } = await report(run.id, "completed", [ada]);
    const childRunId = cascadeResult!.childRunId!;
    const next = async () => (await report(run.id, "completed", [ada])).cascadeResult!.contactsNotPassedOn;
    const named = [{ followOnAction: "social_patrol", childRunId, contactIds: [ada] }];
    return { run, ada, childRunId, next, named };
  }
  const refused = { success: false, error: "No terminal" };
  /** RealTimeX was asked to start an agent, and this came of it. */
  const handOver = (childRunId: string, state: "failed" | "uncertain") => {
    const routing = { runId: childRunId, workspaceSlug: "signals", threadSlug: "patrol", briefPath: "brief.md", message: "Go" };
    const { config } = getWorkflowRun(childRunId)!;
    updateWorkflowRun(childRunId, {
      status: "failed",
      config: writeWorkflowTerminalLifecycle(
        config, settleWorkflowTerminalDispatch(beginWorkflowTerminalDispatch(config, routing), { state, error: "No terminal" }),
      ),
    });
    return refused;
  };

  it("are all named by the same report, also those over the limit of one run", async () => {
    withProfilePipeline();
    const run = parentRun(["profile_pipeline"]);
    const everybody = ["deleted-contact", ...Array.from({ length: 59 }, (_, index) => contact(`Probe ${index}`))];
    const { cascadeResult } = await report(run.id, "completed", everybody);
    expect(cascadeResult!.childRuns).toMatchObject([{ status: "failed" }]);
    expect(cascadeResult!.contactsNotPassedOn).toEqual([
      { followOnAction: "profile_pipeline", childRunId: cascadeResult!.childRunId, contactIds: everybody },
    ]);
  });

  it("are named by the next report when it failed at its start, until a run has them", async () => {
    const { run, ada, next, named } = await namedAfter(() => refused);
    expect(await next()).toEqual(named);
    const dispatch = () => invokeAgentTool("dispatch_follow_on_workflow", {
      parentWorkflowRunId: run.id, followOnAction: "social_patrol", contactIds: [ada],
    });
    expect(await dispatch()).toMatchObject({ success: false });
    expect(await next()).toEqual(named);

    withRealTimeX();
    await dispatch();
    expect(await next()).toBeUndefined();
  });

  it("are named when RealTimeX refused its agent, and not when nobody knows whether one started", async () => {
    const certain = await namedAfter((childRunId) => handOver(childRunId, "failed"));
    expect(await certain.next()).toEqual(certain.named);
    const unknown = await namedAfter((childRunId) => handOver(childRunId, "uncertain"));
    expect(await unknown.next()).toBeUndefined();
  });

  it("aren't named when it failed later", async () => {
    const { childRunId, next } = await namedAfter((childRunId) => {
      updateWorkflowRun(childRunId, { status: "running" });
      return { success: true, workflowRunId: childRunId };
    });
    updateWorkflowRun(childRunId, { status: "failed" });
    expect(await next()).toBeUndefined();
  });
});

describe("follow-on runs of a run that is reported as failed first", () => {
  it("starts them when a run that Signals had given up is completed after all", async () => {
    template(PATROL);
    const run = parentRun();
    updateWorkflowRun(run.id, {
      status: "failed", completedAt: 1_800_000_050,
      errors: JSON.stringify([TERMINAL_RUN_TIMEOUT_SUMMARY]), result: JSON.stringify({ timedOut: true }),
    });
    expect(childrenOf(run.id)).toHaveLength(0);
    const ada = contact();
    await report(run.id, "completed", [ada]);
    await report(run.id, "completed", [ada]);
    expect(childrenOf(run.id)).toHaveLength(1);
    expect(hooks).toHaveLength(1);
    expect(hooks[0]!.body.corrects).toBeUndefined();
  });

  it("starts none for a failed run without contacts, and one when it is completed", async () => {
    template(PATROL);
    const run = parentRun();
    const failed = await report(run.id, "failed");
    expect(childrenOf(run.id)).toHaveLength(0);
    expect(failed.cascadeResult).toMatchObject({ triggered: false });

    const ada = contact();
    await report(run.id, "completed", [ada]);
    await report(run.id, "completed", [ada]);
    const children = childrenOf(run.id);
    expect(children).toHaveLength(1);
    expect(contactsOf(children[0]!.id)).toEqual([ada]);
  });

  it("starts one for a completed run without contacts, as before", async () => {
    template(PATROL);
    const run = parentRun();
    await report(run.id, "completed");
    expect(childrenOf(run.id)).toHaveLength(1);
  });

  it("keeps the follow-on of a failed run with contacts, and names the contacts it doesn't know", async () => {
    template(PATROL);
    const run = parentRun();
    const [ada, bo] = [contact(), contact("Bo Probe")];
    await report(run.id, "failed", [ada]);
    const [child] = childrenOf(run.id);
    expect(contactsOf(child!.id)).toEqual([ada]);

    const answer = await report(run.id, "completed", [ada, bo]);
    expect(childrenOf(run.id)).toHaveLength(1);
    expect(answer.cascadeResult!.contactsNotPassedOn).toEqual([
      { followOnAction: "social_patrol", childRunId: child!.id, contactIds: [bo] },
    ]);
    expect(answer.message).toContain("contactsNotPassedOn");
    expect(contactsOf(child!.id)).toEqual([ada]);
  });

  it("starts one for a Snowball run that Signals itself calls failed", async () => {
    template(PATROL);
    const run = parentRun(["social_patrol"], { networkSnowball: { version: 1 } });
    const ada = createContact({ name: "Ada Probe" }, { tag: "agent:create_contact", workflowRunId: run.id }).id;
    createIdentity({
      contactId: ada, platform: "linkedin", platformUserId: "ada-probe", platformHandle: "ada-probe",
      platformUrl: "https://www.linkedin.com/in/ada-probe/",
    });
    const answer = await report(run.id, "completed", [ada]);
    expect(answer.status).toBe("failed");
    expect(childrenOf(run.id)).toHaveLength(1);
    await report(run.id, "completed", [ada]);
    expect(childrenOf(run.id)).toHaveLength(1);
  });

  it("starts none for a contact research that met a blocked page, until it is completed", async () => {
    createTemplate({ name: "Contact profile pipeline", templateType: "enrichment", status: "active" });
    const { run, leaseId } = researchRun(contact());
    const blocked = await report(run.id, "completed", [], {
      result: { identityLinked: true, blockedUrls: ["https://www.linkedin.com/authwall?trk=probe"] },
    });
    expect(blocked.status).toBe("failed");
    expect(childrenOf(run.id)).toHaveLength(0);
    expect(getSessionLeaseById(leaseId)).toBeUndefined();

    await report(run.id, "completed", [], { result: { identityLinked: true, blockedUrls: [] } });
    await report(run.id, "completed", [], { result: { identityLinked: true, blockedUrls: [] } });
    expect(childrenOf(run.id)).toHaveLength(1);
  });

  it("launches the follow-on of a contact research after its lease is given back", async () => {
    createTemplate({ name: "Contact profile pipeline", templateType: "enrichment", status: "active" });
    const { run, leaseId } = researchRun(contact());
    let leaseAtLaunch: unknown = "not launched";
    withRealTimeX(() => { leaseAtLaunch = getSessionLeaseById(leaseId); });
    await report(run.id, "completed", [], { result: { identityLinked: true } });
    expect(leaseAtLaunch).toBeUndefined();
  });
});

function researchRun(contactId: string) {
  const connection = ensureBrowserConnection({ sessionName: "signals-publish" });
  const target = registerPlatformTarget({
    connectionId: connection.id, platform: "linkedin", kind: "profile", name: "/in/current",
    handle: "/in/current", capabilities: ["browse", "publish"], source: "test",
  });
  const lease = acquireSessionLease(connection.id, {
    holder: "contact-web-research:run", targetId: target.id, intent: "browse", ttlSeconds: 600,
  });
  const run = createWorkflowRun({
    workflowType: "enrich", status: "running", trigger: "template",
    config: JSON.stringify({
      contactWebResearch: { version: 1 }, contactId,
      researchTarget: {
        targetId: target.id, platform: "linkedin", source: "default", sessionName: "signals-publish",
        startUrl: "https://www.linkedin.com/in/current", expectedHandle: target.handle, verifiedHandle: target.handle,
        leaseId: lease.leaseId, leaseExpiresAt: lease.expiresAt, preparedAt: Math.floor(Date.now() / 1000),
      },
    }),
  });
  return { run, leaseId: lease.leaseId };
}

describe("the webhook", () => {
  it("tells a corrected end from a repetition, and keeps every field that an older receiver reads", async () => {
    const run = parentRun([]);
    await report(run.id, "failed", [], { summary: "Stopped." });
    await report(run.id, "failed", [], { summary: "Stopped again." });
    expect(hooks).toHaveLength(1);
    await report(run.id, "completed", [], { summary: "Done." });
    await report(run.id, "completed", [], { summary: "Done, once more." });
    expect(hooks).toHaveLength(2);

    const [failed, completed] = hooks.map((hook) => hook.body);
    expect(failed).toMatchObject({ event: "workflow.completed", runId: run.id, status: "failed", summary: "Stopped." });
    expect(failed!.corrects).toBeUndefined();
    expect(completed).toMatchObject({
      event: "workflow.completed", runId: run.id, status: "completed", summary: "Done.",
      corrects: { eventId: failed!.eventId, status: "failed" },
    });
    expect(completed!.eventId).not.toBe(failed!.eventId);
    for (const field of ["templateName", "templateType", "createdContactIds", "totalProcessed", "timestamp", "cascadeConfig", "targetThread"]) {
      expect(completed).toHaveProperty(field);
    }
  });

  it("goes out again only after a clear refusal, with the same event and a new delivery", async () => {
    const run = parentRun([]);
    answerHook = () => new Response("busy", { status: 503 });
    await report(run.id, "completed");
    answerHook = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
    await report(run.id, "completed");
    answerHook = () => new Response("{}", { status: 200 });
    await report(run.id, "completed");
    await report(run.id, "completed");

    expect(hooks).toHaveLength(3);
    expect(new Set(hooks.map((hook) => hook.body.eventId)).size).toBe(1);
    // RealTimeX drops a delivery id that it has seen, also when it refused that delivery.
    expect(new Set(hooks.map((hook) => hook.headers["X-Webhook-Id"])).size).toBe(3);
  });

  it("doesn't go out again when nobody knows whether it arrived", async () => {
    const run = parentRun([]);
    answerHook = () => { throw new TypeError("fetch failed"); };
    await report(run.id, "completed");
    await report(run.id, "completed");
    expect(hooks).toHaveLength(1);
  });

  it("doesn't tell of a failure after the run was completed", async () => {
    template(PATROL);
    const run = parentRun();
    const ada = contact();
    let launched = () => {};
    withRealTimeX(() => new Promise<void>((resolve) => { launched = resolve; }));
    const failed = report(run.id, "failed", [ada]);
    await vi.waitFor(() => expect(templateRunner.runTemplateViaRtx).toHaveBeenCalled());
    const completed = report(run.id, "completed", [ada]);
    await vi.waitFor(() => expect(getWorkflowRun(run.id)!.status).toBe("completed"));
    launched();
    await Promise.all([failed, completed]);
    expect(hooks.map((hook) => hook.body.status)).toEqual(["completed"]);
  });

  it("sends the text of the report that counts when it overtakes another one", async () => {
    const run = parentRun([], { contactWebResearch: { version: 1 }, contactId: contact() });
    const cleanUps: Array<() => void> = [];
    vi.spyOn(browserTeardown, "stopReportedRunBrowserSessions").mockImplementation(
      () => new Promise((resolve) => { cleanUps.push(() => resolve({ stopped: [], failed: [] })); }),
    );
    const failed = report(run.id, "failed", [], { summary: "The browser was signed out." });
    await vi.waitFor(() => expect(cleanUps).toHaveLength(1));
    const completed = report(run.id, "completed", [], { summary: "The profile was found." });
    await vi.waitFor(() => expect(cleanUps).toHaveLength(2));
    // The report that was overtaken goes on first, while the run is completed already.
    cleanUps[0]!();
    await failed;
    expect(hooks).toHaveLength(0);
    cleanUps[1]!();
    await completed;
    expect(hooks.map(({ body }) => [body.status, body.summary])).toEqual([["completed", "The profile was found."]]);
  });

  it("never sends the text of a failure that Signals refused to store", async () => {
    const run = parentRun([], { contactWebResearch: { version: 1 }, contactId: contact() });
    let cleanedUp = () => {};
    const none = { stopped: [], failed: [] };
    vi.spyOn(browserTeardown, "stopReportedRunBrowserSessions")
      .mockImplementationOnce(() => new Promise((resolve) => { cleanedUp = () => resolve(none); }))
      .mockResolvedValue(none);
    const completed = report(run.id, "completed", [], { summary: "The profile was found." });
    await vi.waitFor(() => expect(getWorkflowRun(run.id)!.status).toBe("completed"));
    await report(run.id, "failed", [], { summary: "The browser was signed out." });
    expect(hooks).toHaveLength(0);
    cleanedUp();
    await completed;
    expect(hooks.map(({ body }) => [body.status, body.summary])).toEqual([["completed", "The profile was found."]]);
  });

  it.each(["completed", "failed"] as const)("isn't sent for a report \"%s\" on a run that somebody cancelled", async (status) => {
    template(PATROL);
    const run = parentRun();
    updateWorkflowRun(run.id, { status: "cancelled", completedAt: 1_800_000_050 });
    const before = getWorkflowRun(run.id);
    const answer = await report(run.id, status, [contact()], { processedItems: 7, result: { found: 7 } });
    expect(answer).toMatchObject({ success: true, status: "cancelled" });
    expect(getWorkflowRun(run.id)).toEqual(before);
    expect(answer.message).toContain("was cancelled before this report, so nothing was changed and no follow-on run was started");
    expect(await postRoute(run.id)).toMatchObject({
      success: true, outboundDelivered: false, noMessageReason: expect.stringContaining("The run was cancelled"),
    });
    expect(childrenOf(run.id)).toEqual([]);
    expect(hooks).toHaveLength(0);
  });

  it("has another body for each try, also within one second", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_100_000 });
    const run = parentRun([]);
    answerHook = () => new Response("busy", { status: 503 });
    await report(run.id, "completed");
    await report(run.id, "completed");
    await report(run.id, "completed");
    expect(hooks.map(({ body }) => body.attempt)).toEqual([1, 2, 3]);
    expect(new Set(hooks.map(({ body }) => body.timestamp)).size).toBe(1);
  });

  it("corrects nothing that its receiver refused", async () => {
    const run = parentRun([]);
    answerHook = () => new Response("busy", { status: 503 });
    await report(run.id, "failed");
    answerHook = () => new Response("{}", { status: 200 });
    await report(run.id, "completed");
    expect(hooks[1]!.body.corrects).toBeUndefined();
  });

  it("follows the same rule when the end comes in over the route for finished workflows", async () => {
    template(PATROL);
    const run = parentRun();
    const ada = contact();
    updateWorkflowRun(run.id, { status: "completed", completedAt: 1_800_000_050 });
    const [first, second] = [await postRoute(run.id, [ada]), await postRoute(run.id, [ada])];
    await report(run.id, "completed", [ada]);
    expect(childrenOf(run.id)).toHaveLength(1);
    expect(hooks).toHaveLength(1);
    expect(first).toMatchObject({ success: true, outboundDelivered: true });
    expect(second).toMatchObject({
      success: true, outboundDelivered: false, cascadeResult: { existingChildRunIds: first.cascadeResult!.childRunIds },
    });
  });
});

describe("the route for finished workflows", () => {
  it("leaves the end of a run alone while the run is still at work", async () => {
    template(PATROL);
    const run = parentRun();
    const ada = contact();
    await postRoute(run.id);
    await postRoute(run.id);
    // As before: each call starts a run and sends a message. None of them is the end.
    expect(childrenOf(run.id)).toHaveLength(2);
    expect(hooks).toHaveLength(2);
    for (const { body } of hooks) {
      expect(body).not.toHaveProperty("eventId");
      expect(body).not.toHaveProperty("attempt");
    }

    const end = await report(run.id, "completed", [ada]);
    expect(end.cascadeResult!.existingChildRunIds).toBeUndefined();
    expect(contactsOf(end.cascadeResult!.childRunId!)).toEqual([ada]);
    expect(hooks).toHaveLength(3);
    expect(hooks[2]!.body).toMatchObject({ status: "completed", eventId: expect.any(String), attempt: 1 });
    await report(run.id, "completed", [ada]);
    expect(childrenOf(run.id)).toHaveLength(3);
    expect(hooks).toHaveLength(3);
  });

  it("says that a refused message didn't arrive", async () => {
    const run = parentRun([]);
    updateWorkflowRun(run.id, { status: "completed", completedAt: 1_800_000_050 });
    answerHook = () => new Response("busy", { status: 503 });
    expect((await postRoute(run.id)).outboundDelivered).toBe(false);
  });
});

describe("the orchestrator's brief", () => {
  const accepted = { success: true, descriptor: { id: "cli-agent:orchestrator" } } as never;
  function routedRun() {
    vi.spyOn(orchestratorThread, "getOrCreateOrchestratorThread").mockResolvedValue({
      workspaceSlug: "signals", threadSlug: "signals-orchestrator", threadName: "Signals Orchestrator", resolution: "reused",
    });
    return parentRun(["agentic_router"]);
  }

  it("is one message for each end, and a corrected end says so", async () => {
    const run = routedRun();
    const send = vi.spyOn(runtimeSessions, "dispatchTerminalAgentViaSendMessage").mockResolvedValue(accepted);
    const write = vi.spyOn(orchestratorBrief, "writeOrchestratorBriefFile");
    await report(run.id, "failed");
    await Promise.all([report(run.id, "failed"), report(run.id, "failed")]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].message).not.toContain("Correction");
    await report(run.id, "completed");
    await report(run.id, "completed");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0].message).toContain("Correction: this run was reported as failed before");
    expect(write.mock.calls.map(([, , brief]) => brief.includes("**Correction:**"))).toEqual([false, true]);
  });

  it("is sent again after a refusal, and not after an unknown outcome", async () => {
    const run = routedRun();
    const send = vi.spyOn(runtimeSessions, "dispatchTerminalAgentViaSendMessage")
      .mockResolvedValueOnce({ success: false, error: "No agent", errorCode: "terminal_dispatch_required", httpStatus: 409 })
      .mockResolvedValueOnce({ success: false, error: "timeout", errorCode: "rtx_unavailable", dispatchState: "uncertain" })
      .mockResolvedValue(accepted);
    await report(run.id, "completed");
    await report(run.id, "completed");
    await report(run.id, "completed");
    expect(send).toHaveBeenCalledTimes(2);
  });
});
