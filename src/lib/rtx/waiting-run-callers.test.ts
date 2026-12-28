import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as startResearch } from "@/app/api/contacts/[id]/web-research/route";
import { POST as startScan } from "@/app/api/orgs/[id]/signal-scan/route";
import { GET as readProgress } from "@/app/api/workflows/[id]/progress/route";
import { GET as readRun } from "@/app/api/workflows/[id]/route";
import { GET as listRuns } from "@/app/api/workflows/route";
import { POST as activate } from "@/app/api/workflows/templates/[id]/activate/route";
import { POST as startRun } from "@/app/api/workflows/templates/[id]/run/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { getContactWebResearchState } from "@/lib/contacts/web-research-state";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { createTemplate, getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { orgActivities, workflowRuns, workflowTemplates } from "@/lib/db/schema";
import {
  COMPANY_SIGNAL_SCAN_TEMPLATE_NAME,
  CONTACT_WEB_RESEARCH_TEMPLATE_NAME,
  seedTemplates,
} from "@/lib/db/seed-templates";
import { getOrgSignalScanState } from "@/lib/orgs/signal-scan-state";
import { RUN_THREAD_CONFIG_KEY } from "@/lib/rtx/run-thread-record";
import { readWaitingRunRecord } from "@/lib/rtx/waiting-run-record";
import { sendWaitingRuns } from "@/lib/rtx/waiting-runs";
import { runWorkflowTerminalMaintenancePass } from "@/lib/rtx/workflow-terminal-reconciler-runner";
import { createRunEndFollowOns } from "@/lib/webhooks/workflow-events";
import { buildWorkflowCascadeConfig } from "@/lib/workflows/cascade-types";
import { NETWORK_SNOWBALL_TEMPLATE_NAME } from "@/lib/workflows/network-snowball";
import { resetCoreTables } from "@/test/db";
import { createRunThreadHost, type RunThreadHost } from "@/test/run-thread-host";

const source = vi.hoisted(() => ({
  read: [] as Array<{ eventReportKeyHash?: string }>,
}));
vi.mock("@/lib/workflows/snowball-sources/service", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  prepareNetworkSnowballSource: async (input: { eventReportKeyHash?: string }) => {
    source.read.push(input);
    throw new Error("The source was read. The rest of the start isn't part of this test.");
  },
}));

// The start checks that the address of an event is a public one. Nothing is read from it here.
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: async () => [{ address: "8.8.8.8", family: 4 }],
}));

/** What each place that starts a run says when the run has to wait (#556). */
describe("callers of a run that waits", () => {
  let storageDir = "";
  let host: RunThreadHost;

  beforeEach(() => {
    resetCoreTables();
    source.read = [];
    storageDir = mkdtempSync(join(tmpdir(), "signals-waiting-callers-"));
    const values = {
      RTX_APP_ID: "test-app-id",
      RTX_API_BASE_URL: "http://127.0.0.1:3001",
      STORAGE_DIR: storageDir,
      PORT: "3099",
    };
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
    host = createRunThreadHost();
    vi.stubGlobal("fetch", host.fetchImpl);
    seedTemplates();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(storageDir, { recursive: true, force: true });
  });

  /** Another run of the template is about to be sent. */
  function occupy(templateId: string): string {
    db.update(workflowTemplates).set({ rtxThreadSlug: "thread-in-use" }).where(eq(workflowTemplates.id, templateId)).run();
    return createWorkflowRun({
      templateId,
      workflowType: "agent",
      status: "running",
      config: JSON.stringify({
        rtxWorkspaceSlug: "signals",
        rtxThreadSlug: "thread-in-use",
        [RUN_THREAD_CONFIG_KEY]: { number: 1, claimedAt: Date.now() },
      }),
    }).id;
  }
  const post = (body: unknown = {}) =>
    new NextRequest("http://127.0.0.1:3099/api/start", { method: "POST", body: JSON.stringify(body) });
  const at = (id: string) => ({ params: Promise.resolve({ id }) });
  const nextRequest = (path: string) => new NextRequest(`http://127.0.0.1:3099${path}`);

  it("research of a contact: the answer and the state say it", async () => {
    const ahead = occupy(getSystemTemplateByName(CONTACT_WEB_RESEARCH_TEMPLATE_NAME)!.id);
    const contact = createContact({ name: "Ada Behind" });
    const response = await startResearch(post(), at(contact.id));
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ threadPath: null, waiting: { behindRunId: ahead } });
    const state = getContactWebResearchState(contact.id);
    expect(state).toMatchObject({ status: "pending", waiting: true });

    updateWorkflowRun(state.workflowRunId!, { status: "running" });
    expect(getContactWebResearchState(contact.id)).not.toHaveProperty("waiting");
  });

  it("signal scan of a company: the answer, the state and the history say it", async () => {
    const ahead = occupy(getSystemTemplateByName(COMPANY_SIGNAL_SCAN_TEMPLATE_NAME)!.id);
    const org = createOrg({ name: "Acme" });
    const response = await startScan(post(), at(org.id));
    const answer = await response.json();
    expect([response.status, answer]).toMatchObject([202, { waiting: { behindRunId: ahead } }]);
    expect(getOrgSignalScanState(org.id, null)).toMatchObject({
      status: "pending", waitingRunId: answer.workflowRunId,
    });
    expect(JSON.stringify(db.select().from(orgActivities).where(eq(orgActivities.orgId, org.id)).all())).toContain("Company signal scan requested");
  });

  it("activation of a template: the answer says it", async () => {
    const { id } = createTemplate({
      name: "Prospect Finder", templateType: "prospecting", status: "active", config: "{}", isSystem: 0,
    });
    const ahead = occupy(id);
    const response = await activate(post({ config: {} }), at(id));
    expect(await response.json()).toMatchObject({ waiting: { behindRunId: ahead } });
  });

  it("no route shows what a waiting run was started with", async () => {
    const { id } = createTemplate({
      name: "Prospect Finder", templateType: "prospecting", status: "active", config: "{}", isSystem: 0,
    });
    occupy(id);
    const { workflowRunId } = await (await startRun(post({ systemPrompt: "Look for bakers." }), at(id))).json();
    expect(getWorkflowRun(workflowRunId)!.config).toContain("bakers");
    const answers = await Promise.all([
      listRuns(nextRequest("/api/workflows")),
      readRun(nextRequest(`/api/workflows/${workflowRunId}`), at(workflowRunId)),
      readProgress(nextRequest(`/api/workflows/${workflowRunId}/progress`), at(workflowRunId)),
    ]);
    for (const answer of answers) {
      const text = await answer.text();
      expect(text).toContain("behindRunId");
      expect(text).not.toContain("bakers");
    }
  });

  describe("follow-on runs of a run that ends", () => {
    /** The patrol's agent works on another run, and a run ends that starts a patrol. */
    function endOfParent() {
      const patrol = getSystemTemplateByName("Social Intent Patrol")!;
      const ahead = occupy(patrol.id);
      const parent = createWorkflowRun({
        workflowType: "search", status: "running",
        config: JSON.stringify({
          cascadeConfig: buildWorkflowCascadeConfig({ followOnActions: ["social_patrol"], cascadePolicy: "immediate" }),
        }),
      }).id;
      const ada = createContact({ name: "Ada Example" }).id;
      const report = () => invokeAgentTool("complete_workflow_run", {
        runId: parent, status: "completed", createdContactIds: [ada],
      }) as Promise<{ message: string; cascadeResult: { childRuns: Array<{ runId: string }>; contactsNotPassedOn?: unknown } }>;
      const free = () => updateWorkflowRun(ahead, { status: "failed", config: "{}" });
      return { ahead, parent, ada, report, free };
    }

    it("say that they wait, and a second report doesn't start them", async () => {
      const { ahead, report, free } = endOfParent();
      const first = await report();
      const [{ runId }] = first.cascadeResult.childRuns;
      const waits = [{ runId, status: "pending", startedNow: false, waiting: { behindRunId: ahead } }];
      expect(first.cascadeResult.childRuns).toEqual(waits);
      expect(first.message).toContain(`${runId} (pending, waits for its turn`);

      free();
      expect((await report()).cascadeResult.childRuns).toEqual(waits);
      expect(host.state.sent).toHaveLength(0);
      expect((await sendWaitingRuns()).sent).toEqual([runId]);
      expect((await report()).cascadeResult.childRuns).toEqual([{ runId, status: "running", startedNow: false }]);
      expect(host.state.sent).toHaveLength(1);
    });

    it("name their contacts again when RealTimeX refuses them later", async () => {
      const { ada, report, free } = endOfParent();
      const [{ runId }] = (await report()).cascadeResult.childRuns;
      free();
      const answer = vi.mocked(host.fetchImpl).getMockImplementation()!;
      vi.mocked(host.fetchImpl).mockImplementation(async (input, init) =>
        String(input).includes("/cli/get-workspace/") ? new Response("{}", { status: 403 }) : answer(input, init));
      expect((await sendWaitingRuns()).failed).toEqual([runId]);
      expect((await report()).cascadeResult.contactsNotPassedOn).toEqual([
        { followOnAction: "social_patrol", childRunId: runId, contactIds: [ada] },
      ]);
    });

    it("don't name their contacts when an agent may have them", async () => {
      const { report, free } = endOfParent();
      const [{ runId }] = (await report()).cascadeResult.childRuns;
      free();
      const answer = vi.mocked(host.fetchImpl).getMockImplementation()!;
      vi.mocked(host.fetchImpl).mockImplementation(async (input, init) => {
        const taken = await answer(input, init);
        return String(input).includes("/cli/send-message/") ? new Response("{}", { status: 503 }) : taken;
      });
      await sendWaitingRuns();
      // The run itself, once, and then the report of its end.
      const isReport = () => host.state.sent.map(({ body }) => body.skipTerminalDispatch === true);
      expect(isReport()).toEqual([false, true]);
      expect(getWorkflowRun(runId)!.status).toBe("failed");
      expect((await report()).cascadeResult.contactsNotPassedOn).toBeUndefined();
      expect(isReport()).toEqual([false, true]);
    });

    it("one that a stop of Signals left behind goes out once, also when it has to wait first", async () => {
      const { parent, ada, free } = endOfParent();
      updateWorkflowRun(parent, { status: "completed" });
      const runId = createRunEndFollowOns(parent, [ada])!.childRunId!;
      const pass = () => runWorkflowTerminalMaintenancePass({
        releaseLostDispatches: async () => {}, releaseStaleRuns: async () => {}, sweepRunbooks: async () => {},
        reconcileCleanups: async () => {}, stopLateBrowsers: async () => ({ stopped: [], failed: [], skipped: [] }) as never,
      });
      await pass();
      expect(readWaitingRunRecord(getWorkflowRun(runId)!.config)).toBeNull();

      const madeAt = Math.floor(Date.now() / 1000) - 5 * 60;
      db.update(workflowRuns).set({ createdAt: madeAt }).where(eq(workflowRuns.id, runId)).run();
      await pass();
      await vi.waitFor(() => expect(readWaitingRunRecord(getWorkflowRun(runId)!.config)).not.toBeNull());
      await pass();
      expect(host.state.sent).toHaveLength(0);

      free();
      for (let count = 0; count < 3; count += 1) await pass();
      expect(getWorkflowRun(runId)!.status).toBe("running");
      expect(host.state.sent).toHaveLength(1);
    });

    it("dispatch_follow_on_workflow says it, too", async () => {
      const { ahead, parent, ada } = endOfParent();
      const answer = await invokeAgentTool("dispatch_follow_on_workflow", {
        parentWorkflowRunId: parent, followOnAction: "social_patrol", contactIds: [ada],
      });
      expect(answer).toMatchObject({
        success: true, childRunStatus: "pending", waiting: { behindRunId: ahead },
        message: expect.stringContaining("Don't start it again"),
      });
    });
  });

  describe("the guest report of an event", () => {
    const startSnowball = async (participantAccess: object, seedValue = "https://luma.com/demo") => {
      const template = getSystemTemplateByName(NETWORK_SNOWBALL_TEMPLATE_NAME)!;
      const ahead = occupy(template.id);
      const response = await startRun(
        post({ config: { seedType: "source_url", seedValue, participantAccess } }), at(template.id),
      );
      return { ahead, answer: await response.json() };
    };
    const signedIn = { enabled: true, browserSessionName: "registered-luma" };

    it("gives its key with the answer to the start, and stores the report under it later", async () => {
      const { ahead, answer } = await startSnowball(signedIn);
      expect(answer.waiting).toEqual({ behindRunId: ahead, message: expect.any(String) });
      const { token } = answer.eventReportCapability;
      const { config } = getWorkflowRun(answer.workflowRunId)!;
      expect(config).not.toContain(token);
      const keyHash = createHash("sha256").update(token).digest("hex");
      expect(readWaitingRunRecord(config)?.start.eventReportKeyHash).toBe(keyHash);

      updateWorkflowRun(ahead, { status: "failed", config: "{}" });
      await sendWaitingRuns();
      expect(source.read.map(({ eventReportKeyHash }) => eventReportKeyHash)).toEqual([keyHash]);
    });

    it("keeps the key when another run gets in before it", async () => {
      const { ahead, answer } = await startSnowball(signedIn);
      const { id: templateId } = getSystemTemplateByName(NETWORK_SNOWBALL_TEMPLATE_NAME)!;
      const { start } = readWaitingRunRecord(getWorkflowRun(answer.workflowRunId)!.config)!;
      updateWorkflowRun(ahead, { status: "failed", config: "{}" });
      let between = "";
      host.state.whileSending = () => (between = occupy(templateId));
      expect(await sendWaitingRuns()).toEqual({ sent: [], failed: [], cancelled: [] });
      expect(source.read).toEqual([]);
      const record = readWaitingRunRecord(getWorkflowRun(answer.workflowRunId)!.config);
      expect(record).toMatchObject({ behindRunId: between, start });
      expect(start.eventReportKeyHash).toEqual(expect.any(String));

      updateWorkflowRun(between, { status: "failed", config: "{}" });
      await sendWaitingRuns();
      expect(source.read).toMatchObject([{ eventReportKeyHash: start.eventReportKeyHash }]);
    });

    it.each([
      ["without the permission to sign in", { enabled: false, browserSessionName: "registered-luma" }, undefined],
      ["for a source without a guest list", signedIn, "https://luma.com/calendar/demo"],
    ])("gives no key %s", async (_case, access, seed) => {
      const { answer } = await startSnowball(access, seed);
      expect(answer).toMatchObject({ waiting: { message: expect.any(String) } });
      expect(answer).not.toHaveProperty("eventReportCapability");
    });
  });
});
