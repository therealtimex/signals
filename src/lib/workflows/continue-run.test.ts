/** A run that ended early is continued from its page (#850). */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as researchRoute } from "@/app/api/contacts/[id]/web-research/route";
import { POST as enrichRoute } from "@/app/api/orgs/[id]/enrich/route";
import { POST as scanRoute } from "@/app/api/orgs/[id]/signal-scan/route";
import { POST as continueRoute } from "@/app/api/workflows/[id]/continue/route";
import { GET as progressRoute } from "@/app/api/workflows/[id]/progress/route";
import { GET as runRoute } from "@/app/api/workflows/[id]/route";
import { GET as listRoute } from "@/app/api/workflows/route";
import { PATCH as templateRoute } from "@/app/api/workflows/templates/[id]/route";
import { POST as triggerRoute } from "@/app/api/webhooks/trigger/route";
import { startAgentWorkflow } from "@/lib/agents/run-agent-workflow";
import { runTemplateViaRtx, type RunTemplateViaRtxInput } from "@/lib/agents/run-template-via-rtx";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { archiveContact, createContact, deleteContact, updateContact } from "@/lib/db/queries/contacts";
import { logOrgActivity } from "@/lib/db/queries/org-activities";
import { createOrg } from "@/lib/db/queries/orgs";
import { THIS_START, returnInterruptedSends } from "@/lib/db/queries/waiting-runs";
import { createTemplate, getSystemTemplateByName, updateTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import { SEED_TEMPLATES, seedTemplates } from "@/lib/db/seed-templates";
import { dispatchSnowballCalendarTask, snowballCalendarWorkflowRunId } from "@/lib/rtx/snowball-calendar-dispatch";
import { isWaitingRun } from "@/lib/rtx/waiting-run-record";
import { cancelWaitingRun, sendWaitingRuns } from "@/lib/rtx/waiting-runs";
import { runWorkflowTerminalMaintenancePass } from "@/lib/rtx/workflow-terminal-reconciler-runner";
import { dispatchWorkflowCascade } from "@/lib/workflows/chaining";
import { createContinuation, readContinuation } from "@/lib/workflows/continuation";
import { buildContinuedRunSection } from "@/lib/workflows/continued-run-brief";
import { resetCoreTables } from "@/test/db";
import { createRunThreadHost, type RunThreadHost } from "@/test/run-thread-host";

const LEFT_OUT = "This kind of run can't be continued. You can start it again.";
const CONTINUABLE = [
  "Company Profile Enrichment", "Company Signal Scan", "Contact Web Research", "Deduplicate & Merge Companies",
  "Deduplicate & Merge Contacts", "Developer Advocates", "Enrich Low-Score Contacts", "Fill Email Gaps",
  "Fintech Leaders", "Prune Inactive Contacts", "Prune by Company", "Top AI Influencers",
];

describe("continuing a run", () => {
  let storageDir = "";
  let host: RunThreadHost;

  beforeEach(() => {
    resetCoreTables();
    seedTemplates();
    storageDir = mkdtempSync(join(tmpdir(), "signals-continue-run-"));
    const env = {
      RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: storageDir, PORT: "3099",
    };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    host = createRunThreadHost();
    vi.stubGlobal("fetch", host.fetchImpl);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(storageDir, { recursive: true, force: true });
  });

  const template = (name = "Top AI Influencers") => getSystemTemplateByName(name)!;
  const read = (id: string) => getWorkflowRun(id)!;
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  const idle = (threadSlug: string) => void host.state.sessions.set(threadSlug, { pending: null });
  /** A run that was just sent counts as being at work, also when its agent is idle. */
  const fiveMinutesLater = () => minutesLater(5);
  const minutesLater = (minutes: number) => {
    const now = Date.now() + minutes * 60_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  };
  async function start(input: Partial<RunTemplateViaRtxInput> = {}) {
    const result = await runTemplateViaRtx({ templateId: template().id, ...input });
    if (!result.success) throw new Error(result.error);
    return { id: result.workflowRunId, threadSlug: result.threadSlug ?? "", result };
  }
  /** Started, and ended early with an idle agent. */
  async function ended(status: "failed" | "cancelled" = "cancelled", input: Partial<RunTemplateViaRtxInput> = {}) {
    const run = await start(input);
    updateWorkflowRun(run.id, { status });
    idle(run.threadSlug);
    return run;
  }
  async function press(id: string) {
    const response = await continueRoute(
      new NextRequest(`http://localhost:3010/api/workflows/${id}/continue`, { method: "POST" }), params(id),
    );
    return { status: response.status, body: await response.json() };
  }
  /** A row as an ended run of this template leaves it, without going through a start. */
  const row = (name: string, config: object = {}, more: object = {}) => createWorkflowRun({
    templateId: template(name).id, workflowType: "enrich", status: "failed", trigger: "template",
    config: JSON.stringify({ _runThread: { number: 1, claimedAt: 1 }, _start: { config }, ...config }), ...more,
  });
  const briefOf = (message: number) =>
    readFileSync(String(host.state.sent.at(message)!.body.message).match(/^File: @(.+)$/m)![1], "utf8");
  /** The brief's section for a run of this workflow that continues the given one. */
  const sectionOf = (name: string, earlierId: string, config: object = {}) =>
    buildContinuedRunSection(name, JSON.stringify({ ...config, _continues: { runId: earlierId } }))!;
  const made = (count: number, workflowRunId: string) => Array.from({ length: count }, (_, n) =>
    createContact({ name: `Private Name ${n}` }, { tag: "agent:create_contact", workflowRunId }).id);
  /** Continued while another run of the workflow is at work, so that the new run waits. */
  async function waitingBehindAnother(oldId: string) {
    const other = await start({ templateId: read(oldId).templateId! });
    const id = (await press(oldId)).body.workflowRunId as string;
    expect(isWaitingRun(read(id))).toBe(true);
    return { id, free: () => {
      updateWorkflowRun(other.id, { status: "completed" });
      idle(other.threadSlug);
    } };
  }
  const agentsTold = () => host.state.sent.filter(({ body }) => !body.skipTerminalDispatch).length;
  const reportsComplete = (runId: string) =>
    invokeAgentTool("complete_workflow_run", { runId, status: "completed", summary: "Done." });
  const countRuns = () => db.select().from(workflowRuns).all().length;

  it.each(["failed", "cancelled"] as const)("goes on after a run that %s, with its input and conversation", async (status) => {
    const old = await ended(status, { config: { maxResults: 8, targetDomains: ["example.com"] } });
    const { status: code, body } = await press(old.id);
    expect(code).toBe(200);
    expect(read(body.workflowRunId)).toMatchObject({ status: "running", templateId: template().id });
    expect(JSON.parse(read(body.workflowRunId).config!)).toMatchObject({ maxResults: 8, targetDomains: ["example.com"] });
    expect(read(body.workflowRunId).parentWorkflowId).toBeNull();
    expect(host.state.sent.at(-1)!.threadSlug).toBe(old.threadSlug);
    expect(readContinuation(read(old.id))).toMatchObject({ next: { id: body.workflowRunId, end: "is under way" }, offer: null });
    expect(readContinuation(read(body.workflowRunId)).earlier).toMatchObject({ id: old.id });
  });

  it("offers it after an incomplete end, and not while a run is open or when it is complete", async () => {
    const old = await start();
    expect(readContinuation(read(old.id)).offer).toBeNull();
    updateWorkflowRun(old.id, { status: "completed", result: JSON.stringify({ partial: true }) });
    expect(readContinuation(read(old.id)).offer).toEqual({ canContinue: true });
    updateWorkflowRun(old.id, { result: "{}" });
    expect(readContinuation(read(old.id)).offer).toBeNull();
    expect((await press(old.id)).status).toBe(409);
    expect((await press("nobody")).status).toBe(404);
    expect(countRuns()).toBe(1);
  });

  it("offers it for the listed workflows alone", () => {
    const offered = SEED_TEMPLATES.map(({ name }) => name)
      .filter((name) => readContinuation(row(name)).offer?.canContinue).sort();
    expect(offered).toEqual(CONTINUABLE);
    expect(readContinuation(row("Network Snowball")).offer).toEqual({ canContinue: false, reason: LEFT_OUT });
    const neverSent = createWorkflowRun({ templateId: template().id, workflowType: "agent", status: "failed", config: "{}" });
    expect(readContinuation(neverSent).offer).toBeNull();
  });

  it.each([
    ["own instructions", () => ({ systemPrompt: "Look for bakers." })],
    ["its own conversation", () => ({ freshThread: true })],
    ["follow-on runs", () => ({ config: { cascadeConfig: { followOnActions: ["contact_nurture"] } } })],
    ["a workflow of one's own", () => ({ templateId: createTemplate({
      name: "Top AI Influencers", templateType: "prospecting", status: "active", config: "{}", isSystem: 0,
      systemPrompt: template().systemPrompt,
    }).id })],
    ["changed instructions", () => {
      updateTemplate(template().id, { systemPrompt: "Look for bakers." });
      return {};
    }],
  ])("leaves out a run with %s", async (_what, input) => {
    const old = await ended("failed", input());
    expect(read(old.id).config).not.toContain('"_start"');
    expect((await press(old.id)).body.error).toBe(LEFT_OUT);
    expect(countRuns()).toBe(1);
  });

  it("refuses when the contact is gone or another run works on it, and names that run", async () => {
    const contactId = createContact({ name: "Example Contact" }).id;
    const old = row("Contact Web Research", { contactId });
    const other = row("Contact Web Research", { contactId }, { status: "pending" });
    expect(await press(old.id)).toMatchObject({ status: 409, body: { underWayRunId: other.id } });
    db.run(sql`UPDATE workflow_runs SET status = 'paused' WHERE id = ${other.id}`);
    expect((await press(old.id)).body.underWayRunId).toBe(other.id);
    db.run(sql`UPDATE workflow_runs SET status = 'failed' WHERE id = ${other.id}`);
    expect(readContinuation(read(old.id)).offer).toEqual({ canContinue: true });
    updateContact(contactId, { isSelf: true });
    expect((await press(old.id)).body.error).toContain("This contact is you");
    updateContact(contactId, { isSelf: false });
    archiveContact(contactId, "test");
    expect((await press(old.id)).body.error).toContain("archived");
    expect(readContinuation(row("Company Signal Scan", { orgId: "gone" })).offer).toMatchObject({ canContinue: false });
    expect(countRuns()).toBe(3);
  });

  it("refuses when the company was merged or another run works on it", async () => {
    const orgId = createOrg({ name: "Example Company" }).id;
    const old = row("Company Signal Scan", { orgId });
    const other = row("Company Signal Scan", { orgId }, { status: "running" });
    expect(await press(old.id)).toMatchObject({ status: 409, body: { underWayRunId: other.id } });
    updateWorkflowRun(other.id, { status: "failed" });
    expect(readContinuation(read(old.id)).offer).toEqual({ canContinue: true });
    db.run(sql`UPDATE orgs SET metadata = '{"mergedIntoOrgId":"kept"}' WHERE id = ${orgId}`);
    expect((await press(old.id)).body.error).toContain("merged");
  });

  it("refuses when a setting that the run used was changed, also while the new run waits", async () => {
    const prune = template("Prune by Company");
    const set = (config: object) => void updateTemplate(prune.id, { config: JSON.stringify(config) });
    set({ companyName: "Example One", maxContacts: 50 });
    const old = await ended("failed", { templateId: prune.id });
    const own = row("Prune by Company", { companyName: "Example Three" });
    for (const changed of [{ companyName: "Example Two", maxContacts: 50 }, { maxContacts: 50 }]) {
      set(changed);
      expect((await press(old.id)).body.error).toBe(LEFT_OUT);
      expect(readContinuation(own).offer).toEqual({ canContinue: true });
    }
    set({ companyName: "Example One", maxContacts: 50, _seedVersion: 1 });
    expect(readContinuation(read(old.id)).offer).toEqual({ canContinue: true });
    const { id, free } = await waitingBehindAnother(old.id);
    set({ companyName: "Example Two", maxContacts: 50 });
    free();
    expect((await sendWaitingRuns()).cancelled).toEqual([id]);
    expect(read(id).errors).toContain("The workflow was changed");
    expect(readContinuation(read(id)).offer).toEqual({ canContinue: false, reason: LEFT_OUT });
  });

  it("refuses when a setting that the run didn't have was added, or one of its own was taken out", async () => {
    const prune = template("Prune Inactive Contacts");
    const set = (config: object) => void updateTemplate(prune.id, { config: JSON.stringify(config) });
    set({ maxContacts: 50, companyName: "Example One" });
    const old = await ended("failed", { templateId: prune.id });
    expect(readContinuation(read(old.id)).offer).toEqual({ canContinue: true });
    set({ maxContacts: 50 });
    expect((await press(old.id)).body.error).toBe(LEFT_OUT);
    set({ maxContacts: 50, companyName: "Example One", inactivityDays: 1 });
    expect((await press(old.id)).body.error).toBe(LEFT_OUT);
    const dedupe = template("Deduplicate & Merge Contacts");
    const merged = row(dedupe.name, {}, { config: JSON.stringify({ ...JSON.parse(dedupe.config!), _start: { config: {} } }) });
    expect(readContinuation(merged).offer).toEqual({ canContinue: true });
    updateTemplate(dedupe.id, { config: "{}" });
    expect(readContinuation(merged).offer).toEqual({ canContinue: false, reason: LEFT_OUT });
  });

  it("answers a second press, also one at the same time, with the same run", async () => {
    const old = await ended();
    const [first, second] = await Promise.all([press(old.id), press(old.id)]);
    expect(second.body.workflowRunId).toBe(first.body.workflowRunId);
    expect((await press(old.id)).body.workflowRunId).toBe(first.body.workflowRunId);
    expect(countRuns()).toBe(2);
    expect(host.state.sent).toHaveLength(2);
  });

  it("waits when RealTimeX can't be reached, and is sent once when it answers", async () => {
    const old = await ended();
    host.state.workspace = "unreachable";
    const { body } = await press(old.id);
    expect(isWaitingRun(read(body.workflowRunId))).toBe(true);
    host.state.workspace = "ok";
    expect((await press(old.id)).body.workflowRunId).toBe(body.workflowRunId);
    expect((await sendWaitingRuns()).sent).toEqual([body.workflowRunId]);
    expect((await sendWaitingRuns()).sent).toEqual([]);
    expect(host.state.sent.map(({ threadSlug }) => threadSlug)).toEqual([old.threadSlug, old.threadSlug]);
  });

  it("answers with the new run also when it can't be sent now", async () => {
    const old = await ended();
    db.run(sql`CREATE TEMP TRIGGER no_send BEFORE UPDATE ON workflow_runs WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, 'locked'); END`);
    try {
      const { status, body } = await press(old.id);
      expect(status).toBe(200);
      expect(isWaitingRun(read(body.workflowRunId))).toBe(true);
    } finally {
      db.run(sql`DROP TRIGGER no_send`);
    }
  });

  it("starts nothing without RealTimeX", async () => {
    const old = await ended();
    vi.stubEnv("RTX_APP_ID", "");
    expect((await press(old.id)).status).toBe(400);
    expect(countRuns()).toBe(1);
  });

  describe("when Signals stops before the new run is handed over", () => {
    it("sends it once after the next start, for a stop right after the row", async () => {
      const old = await ended("failed", { config: { maxResults: 5 } });
      const made = createContinuation(old.id) as { runId: string };
      expect(host.state.sent).toHaveLength(1);
      expect(returnInterruptedSends()).toEqual([]);
      expect((await sendWaitingRuns()).sent).toEqual([made.runId]);
      expect((await sendWaitingRuns()).sent).toEqual([]);
      expect(host.state.sent.at(-1)!.threadSlug).toBe(old.threadSlug);
      expect(briefOf(-1)).toContain("so 5 are left");
    });

    it("sends it once after the next start, for a stop while RealTimeX is asked", async () => {
      const old = await ended();
      host.state.workspace = "hang";
      void press(old.id);
      const claimed = () => db.select().from(workflowRuns).all().find((run) => run.id !== old.id && run.status === "running");
      const { id } = await vi.waitFor(() => claimed() ?? Promise.reject(new Error("not claimed yet")));
      db.run(sql`UPDATE workflow_runs SET config = json_set(config, '$._waiting.claimedBy', 'an earlier start') WHERE id = ${id}`);
      host.state.workspace = "ok";
      expect(returnInterruptedSends()).toEqual([id]);
      expect((await sendWaitingRuns()).sent).toEqual([id]);
      expect(host.state.sent).toHaveLength(2);
      expect(briefOf(-1)).toContain("continues an earlier one");
    });

    it.each([
      ["Contact Web Research", researchRoute], ["Company Profile Enrichment", enrichRoute], ["Company Signal Scan", scanRoute],
    ] as const)("keeps back an ordinary start of %s no longer than a waiting run does", async (name, route) => {
      const isContact = name === "Contact Web Research";
      const id = isContact ? createContact({ name: "Example Contact" }).id : createOrg({ name: "Example Company" }).id;
      const anHourAgo = Math.floor(Date.now() / 1000) - 3600;
      const old = row(name, isContact ? { contactId: id } : { orgId: id }, { createdAt: anHourAgo });
      const again = async () => (await (await route(new NextRequest("http://localhost", { method: "POST" }), params(id))).json()).code;
      const made = createContinuation(old.id) as { runId: string };
      expect(await again()).toMatch(/_IN_PROGRESS$/);
      host.state.workspace = "unreachable";
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 3_600_000 });
      await sendWaitingRuns();
      expect(read(made.runId).status).toBe("cancelled");
      host.state.workspace = "ok";
      expect(String(await again())).not.toMatch(/_IN_PROGRESS$/);
    });
  });

  describe("from several processes, with a database that is locked at that moment", () => {
    /** Each process has begun its press before `change` is stored and the lock is gone. */
    async function pressWhileLocked(runId: string, count: number, change: () => void) {
      const children = Array.from({ length: count }, () => {
        const child = spawn(process.execPath, [
          "node_modules/vite-node/vite-node.mjs", "--config", "vitest.config.ts", "src/test/continue-run-child.ts", runId,
        ], { env: process.env });
        let output = "";
        const says = (text: string) => vi.waitFor(() => expect(output).toContain(text), { timeout: 60_000, interval: 20 });
        for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
        return { child, says, result: () => JSON.parse(output.match(/^RESULT (.+)$/m)![1]) };
      });
      try {
        await Promise.all(children.map(({ says }) => says("READY")));
        db.run(sql`BEGIN IMMEDIATE`);
        try {
          for (const { child } of children) child.stdin.write("go\n");
          await new Promise((resolve) => setTimeout(resolve, 700));
          change();
        } finally {
          db.run(sql`COMMIT`);
        }
        await Promise.all(children.map(({ says }) => says("RESULT")));
        return children.map(({ result }) => result());
      } finally {
        for (const { child } of children) child.kill();
      }
    }

    it("makes one run of three presses", async () => {
      const old = row("Top AI Influencers");
      const answers = await pressWhileLocked(old.id, 3, () => {});
      expect(new Set(answers.map(({ runId }) => runId)).size).toBe(1);
      expect(answers.filter(({ isNew }) => isNew)).toHaveLength(1);
      expect(countRuns()).toBe(2);
    }, 90_000);

    it("makes none when the late report of the earlier run is stored first", async () => {
      const old = row("Top AI Influencers");
      const [answer] = await pressWhileLocked(old.id, 1, () => void updateWorkflowRun(old.id, { status: "completed" }));
      expect(answer).toMatchObject({ reason: expect.any(String) });
      expect(countRuns()).toBe(1);
    }, 90_000);
  });

  it("cancels the new run when the earlier one reports its end while that still waits", async () => {
    const old = await ended("failed");
    const { id, free } = await waitingBehindAnother(old.id);
    await reportsComplete(old.id);
    free();
    await sendWaitingRuns();
    expect(read(id)).toMatchObject({ status: "cancelled", errors: expect.stringContaining("finished after all") });
    expect(agentsTold()).toBe(2);
    expect(readContinuation(read(id)).offer).toMatchObject({ canContinue: false, reason: expect.stringContaining("nothing left to continue") });
    expect((await press(id)).status).toBe(409);
  });

  it("does so for the first run of a chain, too", async () => {
    const old = await ended("failed");
    const second = await waitingBehindAnother(old.id);
    cancelWaitingRun(second.id);
    const third = (await press(second.id)).body.workflowRunId;
    await reportsComplete(old.id);
    second.free();
    expect((await sendWaitingRuns()).cancelled).toEqual([third]);
    expect(read(third).errors).toContain("An earlier run has finished after all, so Signals cancelled this one.");
    expect(agentsTold()).toBe(2);
    expect(readContinuation(read(third)).offer).toMatchObject({ canContinue: false });
  });

  it("sends the new run when the late report is an incomplete one", async () => {
    const old = await ended("failed");
    const { id, free } = await waitingBehindAnother(old.id);
    updateWorkflowRun(old.id, { status: "completed", result: JSON.stringify({ partial: true }) });
    free();
    expect(await sendWaitingRuns()).toMatchObject({ sent: [id], cancelled: [] });
  });

  it.each<[string, "contactId" | "orgId", (id: string) => void, string]>([
    ["contact that is you now", "contactId", (id) => void updateContact(id, { isSelf: true }), "This contact is you, so Signals cancelled"],
    ["archived contact", "contactId", (id) => void archiveContact(id, "left"), "This contact was deleted, merged or archived, so"],
    ["deleted contact", "contactId", (id) => void deleteContact(id), "This contact was deleted, merged or archived, so"],
    ["merged company", "orgId", (id) => void db.run(sql`UPDATE orgs SET metadata = '{"mergedIntoOrgId":"kept"}' WHERE id = ${id}`),
      "This company was deleted, merged or archived, so"],
  ])("cancels a new run that waits for a %s", async (_what, key, lose, reason) => {
    const id = key === "contactId" ? createContact({ name: "Example Contact" }).id : createOrg({ name: "Example Company" }).id;
    const old = row(key === "contactId" ? "Top AI Influencers" : "Company Signal Scan", { [key]: id });
    host.state.workspace = "unreachable";
    const next = (await press(old.id)).body.workflowRunId;
    expect(await sendWaitingRuns()).toMatchObject({ cancelled: [] });
    lose(id);
    host.state.workspace = "ok";
    expect(await sendWaitingRuns()).toEqual({ sent: [], failed: [], cancelled: [next] });
    expect(read(next).errors).toContain(reason);
    expect(host.state.sent).toEqual([]);
  });

  it("leaves a waiting run that continues none as it is when its company is merged", async () => {
    const templateId = template("Company Signal Scan").id;
    const [one, two] = ["One", "Two"].map((name) => createOrg({ name: `Example ${name}` }).id);
    const ahead = await start({ templateId, config: { orgId: one } });
    const next = await start({ templateId, config: { orgId: two } });
    expect(isWaitingRun(read(next.id))).toBe(true);
    db.run(sql`UPDATE orgs SET metadata = '{"mergedIntoOrgId":"kept"}' WHERE id = ${two}`);
    updateWorkflowRun(ahead.id, { status: "completed" });
    idle(ahead.threadSlug);
    expect(await sendWaitingRuns()).toMatchObject({ sent: [next.id], cancelled: [] });
  });

  it.each([
    ["an earlier run has finished", (id: string) => void updateWorkflowRun(id, { status: "completed" })],
    ["the workflow was changed", () => void updateTemplate(template().id, { config: JSON.stringify({ maxResults: 999 }) })],
  ])("looks again after RealTimeX has answered, before it sends: %s", async (_what, change) => {
    const old = await ended("failed");
    host.state.whileListing = () => change(old.id);
    const id = (await press(old.id)).body.workflowRunId;
    expect(isWaitingRun(read(id))).toBe(true);
    host.state.whileListing = null;
    expect((await sendWaitingRuns()).cancelled).toEqual([id]);
    expect(agentsTold()).toBe(1);
  });

  it("sends the other waiting runs when it can't cancel this one", async () => {
    const old = await ended("failed");
    const { id } = await waitingBehindAnother(old.id);
    const ahead = await start({ templateId: template("Fintech Leaders").id });
    const next = await start({ templateId: template("Fintech Leaders").id });
    updateWorkflowRun(ahead.id, { status: "completed" });
    idle(ahead.threadSlug);
    updateWorkflowRun(old.id, { status: "completed" });
    db.run(sql`CREATE TEMP TRIGGER no_cancel BEFORE UPDATE ON workflow_runs WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'locked'); END`);
    try {
      expect((await sendWaitingRuns()).sent).toEqual([next.id]);
    } finally {
      db.run(sql`DROP TRIGGER no_cancel`);
    }
    expect((await sendWaitingRuns()).cancelled).toEqual([id]);
  });

  it("cancels nothing when the new run is at work already, and shows both ends", async () => {
    const old = await ended("failed");
    const { body } = await press(old.id);
    await invokeAgentTool("complete_workflow_run", { runId: old.id, status: "completed", summary: "Done." });
    await sendWaitingRuns();
    expect(read(body.workflowRunId).status).toBe("running");
    expect(readContinuation(read(old.id))).toMatchObject({ next: { id: body.workflowRunId, end: "is under way" } });
    expect(readContinuation(read(body.workflowRunId))).toMatchObject({ earlier: { id: old.id, end: "has completed" } });
  });

  it("goes to the conversation of the earlier run, and waits while a person is asked something there", async () => {
    const first = await start();
    idle(first.threadSlug);
    fiveMinutesLater();
    const old = await ended();
    expect(old.threadSlug).not.toBe(first.threadSlug);
    updateWorkflowRun(first.id, { status: "completed" });
    const second = (await press(old.id)).body.workflowRunId;
    expect(host.state.sent.at(-1)!.threadSlug).toBe(old.threadSlug);

    updateWorkflowRun(second, { status: "cancelled" });
    idle(old.threadSlug);
    db.run(sql`UPDATE workflow_runs SET status = 'running' WHERE id = ${first.id}`);
    const asking = await start();
    expect(asking.threadSlug).toBe(old.threadSlug);
    idle(old.threadSlug);
    updateWorkflowRun(first.id, { status: "completed" });
    fiveMinutesLater();
    const third = (await press(second)).body.workflowRunId;
    expect(isWaitingRun(read(third))).toBe(true);
    updateWorkflowRun(asking.id, { status: "completed" });
    expect((await sendWaitingRuns()).sent).toEqual([third]);
    expect(host.state.sent.at(-1)!.threadSlug).toBe(old.threadSlug);
    expect(briefOf(-1)).toContain("This run continues an earlier one");
  });

  it("waits for its conversation as long as somebody else's turn runs there", async () => {
    const old = await ended("failed");
    const other = await start();
    host.state.sessions.set(old.threadSlug, { id: "cli-agent:somebody", pending: "turn" });
    fiveMinutesLater();
    const id = (await press(old.id)).body.workflowRunId;
    minutesLater(30);
    expect(await sendWaitingRuns()).toMatchObject({ sent: [], failed: [] });
    expect(isWaitingRun(read(id))).toBe(true);
    updateWorkflowRun(other.id, { status: "completed" });
    idle(old.threadSlug);
    expect((await sendWaitingRuns()).sent).toEqual([id]);
    expect(host.state.sent.at(-1)!.threadSlug).toBe(old.threadSlug);
  });

  it("goes to a new conversation after a run that timed out, and tells the agent so", async () => {
    const old = await start();
    minutesLater(5 * 60);
    await runWorkflowTerminalMaintenancePass();
    expect(read(old.id)).toMatchObject({ status: "failed", errors: expect.stringContaining("timed out") });
    idle(old.threadSlug);
    const id = (await press(old.id)).body.workflowRunId;
    expect(read(id).status).toBe("running");
    expect(host.state.sent.at(-1)!.threadSlug).not.toBe(old.threadSlug);
    expect(briefOf(-1)).toContain("This conversation shows the earlier work only if it holds the earlier run.");
  });

  it("tells the agent what Signals knows of the earlier runs, and what is left of the limit over all of them", async () => {
    const old = await ended("failed", { config: { maxResults: 5 } });
    const contactIds = made(2, old.id);
    const orgId = createOrg({ name: "Private Company" }).id;
    const hiddenId = createOrg({ name: "Private Company Two" }).id;
    db.run(sql`UPDATE orgs SET created_workflow_run_id = ${old.id}`);
    db.run(sql`UPDATE orgs SET scope = 'local_only' WHERE id = ${hiddenId}`);
    const activity = { orgId, activityType: "news", source: "agent:signal", workflowRunId: old.id };
    logOrgActivity({ ...activity, title: "One that counts" });
    logOrgActivity({ ...activity, title: "Two", scope: "local_only" });
    logOrgActivity({ ...activity, title: "Three", source: "manual" });
    logOrgActivity({ ...activity, title: "Four", activityType: "profile_updated" });
    const second = (await press(old.id)).body.workflowRunId;
    contactIds.push(...made(1, second));
    updateWorkflowRun(second, { status: "failed" });
    idle(old.threadSlug);
    await press(second);
    const section = briefOf(-1).split("## This run continues an earlier one")[1];
    for (const id of contactIds) expect(section).toContain(id);
    expect(section).toContain(`Companies created: 1. Ids: ${orgId}.`);
    expect(section).toContain("at most 5 new contacts. The earlier ones created 3, so 2 are left. This number replaces the one in the runtime config.");
    expect(section).toContain("Company signals logged with the ID of an earlier run: 1. There can be more.");
    expect(section).not.toContain("Private");
    expect(briefOf(0)).not.toContain("continues an earlier one");
  });

  it("names at most 100 contacts and 10 runs, and how many more", () => {
    let last = row("Top AI Influencers");
    made(103, last.id);
    for (let n = 0; n < 11; n += 1) last = row("Top AI Influencers", {}, { config: JSON.stringify({ _continues: { runId: last.id } }) });
    const section = sectionOf("Top AI Influencers", last.id);
    expect(section).toContain("Contacts created: 103. Ids:");
    expect(section).toContain("and 3 more");
    expect(section.match(/^- Earlier run /gm)).toHaveLength(10);
    expect(section).toContain("And 2 more earlier runs.");
    db.run(sql`UPDATE workflow_runs SET config = json_set(config, '$._continues.runId', id) WHERE id = ${last.id}`);
    expect(sectionOf("Top AI Influencers", last.id).match(/^- Earlier run /gm)).toHaveLength(1);
  });

  it.each([[null], [""], ["abc"], [-3], [undefined]])("names no limit for %j", async (maxResults) => {
    const old = row("Top AI Influencers");
    expect(sectionOf("Top AI Influencers", old.id, { maxResults })).not.toContain("- Limit:");
  });

  it("offers nothing when the runs have created as many contacts as they may, and tells an agent to do no more", async () => {
    const old = row("Top AI Influencers", { maxResults: "3" });
    made(2, old.id);
    expect(sectionOf("Top AI Influencers", old.id, { maxResults: "3" })).toContain("so 1 are left.");
    const { id } = await waitingBehindAnother(old.id);
    cancelWaitingRun(id);
    expect(readContinuation(read(id)).offer).toEqual({ canContinue: true });
    made(1, id);
    expect(readContinuation(read(id)).offer).toEqual({ canContinue: false, reason: "The limit of this run is used up." });
    made(1, id);
    expect(readContinuation(read(id)).offer).toEqual({ canContinue: false, reason: "The limit of this run is used up." });
    expect(sectionOf("Top AI Influencers", id, { maxResults: "3" }))
      .toContain("created 4, so 0 are left. Nothing is left: do no more, and complete the run.");
  });

  it("takes only a number that the agent sent off the limit", async () => {
    const name = "Enrich Low-Score Contacts";
    const report = async (more: object) => {
      const { runId } = (await invokeAgentTool("start_workflow", {
        templateId: template(name).id, targetContactIds: made(10, "nobody"),
      })) as { runId: string };
      await invokeAgentTool("complete_workflow_run", {
        runId, status: "completed", summary: "Did some.", result: { partial: true, _reportedItems: 9 }, ...more,
      });
      for (const slug of host.state.threads.keys()) idle(slug);
      return runId;
    };
    const silent = await report({});
    expect(read(silent).processedItems).toBe(10);
    expect(sectionOf(name, silent, { maxContacts: 10 })).toContain("How many the earlier ones did is not known. Take off those");
    const counted = await report({ processedItems: 4 });
    expect(sectionOf(name, counted, { maxContacts: 10 })).toContain("The earlier ones reported 4, so at most 6 are left. Take off those");
    db.run(sql`UPDATE workflow_runs SET config = json_set(config, '$._continues', json_object('runId', ${silent})) WHERE id = ${counted}`);
    expect(sectionOf(name, counted, { maxContacts: 3 }))
      .toContain("reported 4, and not all of them gave a number, so at most 0 are left. Nothing is left");
  });

  it.each([
    ["Deduplicate & Merge Contacts", { limit: 25 }], ["Deduplicate & Merge Companies", { orgDedupe: { limit: 25 } }],
  ])("takes nothing off the groups of %s", (name, config) => {
    const old = row(name, {}, { result: JSON.stringify({ _reportedItems: 7 }) });
    expect(sectionOf(name, old.id, config))
      .toContain("at most 25 groups of duplicates. The earlier ones reported 7 items, which need not be groups. Take off those");
  });

  it("holds the caps of web research for all runs together", () => {
    expect(sectionOf("Contact Web Research", row("Contact Web Research").id)).toContain("the mailbox check) hold for this run and the earlier ones");
  });

  it("keeps what a run was started with inside Signals, and takes neither record from a caller", async () => {
    const forged = { _start: { config: { note: "forged" } }, _continues: { runId: "forged" }, _startedIn: "forged" };
    const old = await start({ config: { note: "sentinel", ...forged } });
    expect(JSON.parse(read(old.id).config!)).toMatchObject({ _start: { config: { note: "sentinel" } } });
    expect(JSON.parse(read(old.id).config!)._continues).toBeUndefined();
    expect(JSON.parse(read(old.id).config!)._startedIn).toBe(THIS_START);
    const answers = await Promise.all([
      runRoute(new Request("http://localhost"), params(old.id)),
      progressRoute(new Request("http://localhost"), params(old.id)),
      listRoute(new NextRequest("http://localhost/api/workflows")),
    ].map(async (response) => (await response).text()));
    const waiting = await start();
    for (const answer of [...answers, JSON.stringify(old.result), JSON.stringify(waiting.result), briefOf(0)]) {
      expect(answer).toContain(template().name);
      expect(answer).not.toContain("_start");
    }
    const { runId } = await (await triggerRoute(new NextRequest("http://localhost/api/webhooks/trigger", {
      method: "POST", body: JSON.stringify({ templateName: template().name, config: forged }),
    }))).json();
    expect(read(runId).config).not.toContain("forged");
    const unstarted = startAgentWorkflow({ templateId: template().id, workflowType: "agent", config: forged });
    expect(unstarted.config).not.toContain("forged");
  });

  it("trusts no record in what the caller sent", async () => {
    const forged = {
      _replyThread: { workspaceSlug: "signals", threadSlug: "forged" }, _runThread: { number: 4, claimedAt: 1 },
      _goalTacticDispatch: { contactId: "forged", taskId: "forged", goal: "connect" }, rtxThreadSlug: "forged",
    };
    const old = await ended("failed", { config: { ...forged, note: "sentinel" } });
    const { id, free } = await waitingBehindAnother(old.id);
    expect(Object.keys(JSON.parse(read(id).config!)).sort()).toEqual(["_continues", "_start", "_waiting"]);
    free();
    expect((await sendWaitingRuns()).sent).toEqual([id]);
    const config = JSON.parse(read(id).config!);
    expect(config).toMatchObject({ note: "sentinel", rtxThreadSlug: old.threadSlug });
    expect(config).not.toHaveProperty("_replyThread");
    expect(config).not.toHaveProperty("_goalTacticDispatch");
  });

  it("takes no earlier run from the settings of a workflow or a calendar task", async () => {
    const old = await ended("failed");
    const forged = { _continues: { runId: old.id }, _start: { config: { note: "forged" } }, _startedIn: "forged" };
    const patrol = template("Social Intent Patrol");
    const patched = await templateRoute(new NextRequest("http://localhost", {
      method: "PATCH", body: JSON.stringify({ config: JSON.stringify({ ...JSON.parse(patrol.config!), ...forged }) }),
    }), params(patrol.id));
    expect(patched.status).toBe(200);
    const childId = dispatchWorkflowCascade({ parentRunId: old.id, createdContactIds: made(1, old.id), overrideAction: "social_patrol" }).childRunId!;
    const taskUuid = "70e9bcc5-348f-49ff-a12a-4d99d8bc7838";
    await dispatchSnowballCalendarTask({
      calendarEventUuid: "event-1", taskUuid, dispatchKind: "workflow.run", workflowTemplate: "Network Snowball",
      workflowRunConfig: { seedType: "source_url", seedValue: "", ...forged },
    }, "http://localhost:3010");
    for (const id of [childId, snowballCalendarWorkflowRunId(taskUuid)]) {
      expect(read(id).config).not.toMatch(/_continues|_start"|"_startedIn":"forged"/);
      expect(readContinuation(read(id)).earlier).toBeNull();
    }
  });
});
