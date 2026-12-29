/** A restart of Signals cuts off a pipeline run (#183): it ends as failed and blocks nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import * as backlog from "@/lib/db/queries/profile-pipeline-backlog";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { personaJobs, scheduledJobs, workflowRuns, workflowSteps } from "@/lib/db/schema";
import { PIPELINE_STEP_HANDLERS } from "@/lib/workflows/pipeline/handlers";
import { failInterruptedPipelineRuns } from "@/lib/workflows/pipeline/interrupted-pipeline-runs";
import { runPipelineTemplate } from "@/lib/workflows/pipeline/run-pipeline-template";
import type { PipelineRunResult } from "@/lib/workflows/pipeline/types";
import { resetCoreTables } from "@/test/db";
import {
  seedActiveIdentity,
  seedCachedAvatar,
  seedSharedPersona,
  setContactOrdering,
} from "@/test/profile-pipeline-fixture";

const STARTED = 1_900_000_000;
const pipeline = {
  version: 2, planner: "contact_profile", batchSize: 20,
  steps: [{ id: "persona", executor: "llm", handler: "generate_persona" }],
};
const CUT_OFF = "Signals was closed or restarted during this run.";
let templateId = "";
/** What the page of a run says at its end. */
const ending = (id: string) => (JSON.parse(getWorkflowRun(id)!.result!) as PipelineRunResult).continuation;

function seedContact(): string {
  const contact = createContact({ name: "Contact" });
  seedActiveIdentity(contact.id);
  seedCachedAvatar(contact.id);
  return contact.id;
}

function startedRun(startedAt: number, config: Record<string, unknown> = { pipeline: {}, explicit: false }) {
  return createWorkflowRun({
    templateId, workflowType: "enrich", status: "running", trigger: "template",
    config: JSON.stringify(config), startedAt, errors: JSON.stringify(["thread is busy"]),
  }).id;
}

const status = (id: string) => getWorkflowRun(id)!.status;

beforeEach(() => {
  resetCoreTables();
  vi.restoreAllMocks();
  templateId = createTemplate({
    name: "Contact profile pipeline", description: "", templateType: "enrichment", status: "active",
    systemPrompt: "", config: JSON.stringify({ pipeline }),
  }).id;
});

afterEach(() => vi.unstubAllEnvs());

describe("pipeline runs that a restart cut off (#183)", () => {
  it("ends them, says how many contacts are left, and lets the next one start", async () => {
    seedContact();
    seedContact();
    vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockImplementation(async (ids, ctx) => ({
      stepId: ctx.stepId, aborted: false, outcomes: ids.map((contactId) => ({ contactId, status: "skipped" as const })),
    }));
    const interrupted = startedRun(STARTED - 60);
    const press = () => runPipelineTemplate({ templateId, env: {}, waitForCompletion: true });
    expect(await press()).toMatchObject({ success: false, errorCode: "PIPELINE_RUN_ACTIVE" });

    expect(failInterruptedPipelineRuns(STARTED)).toBe(1);

    const run = getWorkflowRun(interrupted)!;
    expect(run.status).toBe("failed");
    expect(run.completedAt).toBeTypeOf("number");
    expect(JSON.parse(run.errors!)).toEqual(["thread is busy", CUT_OFF]);
    expect(ending(interrupted)).toEqual({
      outcome: "stopped", remaining: 2,
      message: 'Signals was closed or restarted during this run. 2 contacts still need profile work. Run this workflow again to go on. If "Go on until all are done" is shown, switch it on.',
    });
    expect(await press()).toMatchObject({ success: true });
  });

  it("counts the contacts of the press whose score its work has raised above the limit", () => {
    const [failedBefore, doneBefore, begun, waiting] = Array.from({ length: 4 }, seedContact);
    [failedBefore, doneBefore, begun].forEach((id) => setContactOrdering(id, 41, 1000));
    setContactOrdering(waiting, 20, 1000);
    seedSharedPersona(doneBefore);
    const filters = { maxEnrichmentScore: 40 };
    const second = startedRun(STARTED - 60, { pipeline: {}, explicit: false, filters, selectedContactIds: [begun] });
    const first = startedRun(STARTED - 90, { pipeline: {}, explicit: false, filters, selectedContactIds: [failedBefore, doneBefore] });
    db.update(workflowRuns)
      .set({ status: "completed", result: JSON.stringify({ continuation: { nextRunId: second } }) })
      .where(eq(workflowRuns.id, first)).run();

    failInterruptedPipelineRuns(STARTED);

    expect(ending(second)!.message).toBe(
      "Signals was closed or restarted during this run. 3 contacts still need profile work. " +
      'To go on, run this workflow again from the agent gallery. If "Go on until all are done" is shown there, switch it on. ' +
      "A run from there takes the contacts that are due under the workflow's own filters, not only those chosen for this run, and can write personas for them.",
    );
  });

  describe("their report (#556)", () => {
    const conversations = {
      pipeline: {}, explicit: false, templateName: "Contact profile pipeline",
      rtxWorkspaceSlug: "signals", rtxThreadSlug: "own", _replyThread: { workspaceSlug: "signals", threadSlug: "starting" },
    };
    const env = { RTX_APP_ID: "app-test", RTX_API_BASE_URL: "http://127.0.0.1:9" };
    let sent: Array<{ thread: string; text: string }> = [];
    /** A start of Signals: what it sends, and with which answer. */
    const start = (answer: () => Promise<Response> = async () => Response.json({ success: true })) =>
      failInterruptedPipelineRuns(STARTED, env, (async (url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { message: string; skipTerminalDispatch: boolean };
        expect(body.skipTerminalDispatch).toBe(true);
        sent.push({ thread: String(url).split("/cli/send-message/signals/")[1]!, text: body.message });
        return answer();
      }) as typeof fetch);
    const threads = () => sent.map(({ thread }) => thread).sort();
    const cards = (id: string) => db.select().from(workflowSteps).where(eq(workflowSteps.workflowRunId, id)).all()
      .map((step) => step.status);
    beforeEach(() => { sent = []; });

    it("goes once to each conversation, and not again at the next start", async () => {
      const cutOff = startedRun(STARTED - 60, conversations);
      const persona = createWorkflowRun({
        workflowType: "persona", status: "running", parentWorkflowId: cutOff, startedAt: STARTED - 50,
        config: JSON.stringify({ ...conversations, pipeline: undefined }),
      }).id;
      expect(start()).toBe(1);
      expect(status(persona)).toBe("failed");
      await vi.waitFor(() => expect(cards(cutOff)).toEqual(["completed", "completed"]));
      expect(threads()).toEqual(["own", "starting"]);
      expect(sent[0]!.text).toContain(`Run \`${cutOff}\`: Failed. The reason is on the run page.\n`);
      expect(start()).toBe(0);
      expect(threads()).toEqual(["own", "starting"]);
    });

    it("isn't sent for a run that had ended, or that ends before this start gets to it", () => {
      seedContact();
      updateWorkflowRun(startedRun(STARTED - 90, conversations), { status: "completed" });
      const ending = startedRun(STARTED - 60, conversations);
      vi.spyOn(backlog, "listProfilePipelineBacklog").mockImplementation(() => {
        updateWorkflowRun(ending, { status: "completed" });
        return [];
      });
      start();
      expect(status(ending)).toBe("completed");
      expect(sent).toEqual([]);
    });

    it("isn't sent again when an earlier one may have arrived", async () => {
      const cutOff = startedRun(STARTED - 60, conversations);
      start(async () => { throw new Error("socket hang up"); });
      await vi.waitFor(() => expect(cards(cutOff)).toEqual(["pending", "pending"]));
      db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, cutOff)).run();
      expect(start()).toBe(1);
      expect(threads()).toEqual(["own", "starting"]);
    });

    it("doesn't hold up the start when RealTimeX gives no answer", async () => {
      const runs = [startedRun(STARTED - 60, conversations), startedRun(STARTED - 50, conversations)];
      // The answer never comes, and the call has returned all the same with every run ended.
      expect(start(() => new Promise(() => {}))).toBe(2);
      expect(runs.map(status)).toEqual(["failed", "failed"]);
      await vi.waitFor(() => expect(threads()).toEqual(["own", "own", "starting", "starting"]));
    });
  });

  it("starts nothing itself", () => {
    seedContact();
    startedRun(STARTED - 60);
    failInterruptedPipelineRuns(STARTED);
    expect(db.select().from(workflowRuns).where(eq(workflowRuns.templateId, templateId)).all()).toHaveLength(1);
  });

  it("leaves no job behind that goes on with a press where a scheduler runs", async () => {
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "1");
    db.delete(scheduledJobs).run();
    const contacts = Array.from({ length: 5 }, (_, index) => {
      const id = seedContact();
      setContactOrdering(id, index, 1000);
      return id;
    });
    const personas: string[] = [];
    let isCutOff = false;
    vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockImplementation(async ([contactId], ctx) => {
      personas.push(contactId);
      // The process ends while the third persona is written, so that one never comes back.
      if (contactId === contacts[2] && !isCutOff) await new Promise(() => {});
      seedSharedPersona(contactId);
      return { stepId: ctx.stepId, aborted: false, outcomes: [{ contactId, status: "generated" }] };
    });
    const press = () => runPipelineTemplate({
      templateId, env: {}, waitForCompletion: true, input: { batchSize: 2, scheduleDrain: true, maxContacts: 5 },
    });
    void press();
    await vi.waitFor(() => expect(personas).toHaveLength(3));
    isCutOff = true;

    expect(failInterruptedPipelineRuns(Math.floor(Date.now() / 1000) + 60)).toBe(1);

    expect(db.select().from(workflowRuns).all().map((run) => run.status).sort())
      .toEqual(["completed", "failed"]);
    expect(db.select().from(scheduledJobs).all()).toEqual([]);
    // The next press takes the rest.
    await press();
    expect(personas.slice(3)).toEqual(contacts.slice(2));
    expect(db.select().from(scheduledJobs).all()).toEqual([]);
  });

  it("names no number for a run over named contacts, and none when nothing is left", () => {
    const all = startedRun(STARTED - 60);
    failInterruptedPipelineRuns(STARTED);
    const named = startedRun(STARTED - 60, { pipeline: {}, explicit: true, selectedContactIds: [seedContact()] });
    failInterruptedPipelineRuns(STARTED);
    expect(ending(all)).toEqual({ outcome: "stopped", remaining: 0, message: CUT_OFF });
    expect(ending(named)).toEqual({ outcome: "stopped", remaining: 1, message: CUT_OFF });
  });

  it("leaves runs of this process, ended runs and runs of agents alone", () => {
    const own = startedRun(STARTED);
    const agent = startedRun(STARTED - 60, { rtxRuntimeSessionId: "session" });
    const broken = createWorkflowRun({
      templateId, workflowType: "enrich", status: "running", trigger: "template", config: "{", startedAt: STARTED - 60,
    }).id;
    const ended = startedRun(STARTED - 60);
    db.update(workflowRuns).set({ status: "completed" }).where(eq(workflowRuns.id, ended)).run();

    expect(failInterruptedPipelineRuns(STARTED)).toBe(0);

    expect([own, agent, broken].map(status)).toEqual(["running", "running", "running"]);
    expect(status(ended)).toBe("completed");
  });

  it("touches no run of this process by default", () => {
    const own = startedRun(Math.floor(Date.now() / 1000));
    const old = startedRun(Math.floor(Date.now() / 1000 - process.uptime()) - 60);
    expect(failInterruptedPipelineRuns()).toBe(1);
    expect([own, old].map(status)).toEqual(["running", "failed"]);
  });

  it("ends the persona that was being written, but not one that an agent writes", () => {
    const contactId = seedContact();
    const parentWorkflowId = startedRun(STARTED - 60);
    const persona = () => createWorkflowRun({
      workflowType: "persona", status: "running", trigger: "user", config: JSON.stringify({ contactId }),
      startedAt: STARTED - 60, parentWorkflowId,
    }).id;
    const written = persona();
    const byAgent = persona();
    db.insert(personaJobs).values({
      id: "job", contactId, status: "running", trigger: "user", promptVersion: 1, agentPromptVersion: 1,
      evidenceHash: "hash", provenance: "{}", workflowRunId: byAgent,
    }).run();

    failInterruptedPipelineRuns(STARTED);

    expect([written, byAgent].map(status)).toEqual(["failed", "running"]);
  });
});
