/** Stop on the page of a running pipeline run (#183). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { POST } from "@/app/api/workflows/[id]/stop/route";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun } from "@/lib/db/queries/workflows";
import { platformAccounts, scheduledJobs, workflowRuns } from "@/lib/db/schema";
import * as runtimeSessions from "@/lib/rtx/runtime-sessions";
import { PIPELINE_STEP_HANDLERS } from "@/lib/workflows/pipeline/handlers";
import { runPipelineTemplate } from "@/lib/workflows/pipeline/run-pipeline-template";
import type { PipelineRunResult } from "@/lib/workflows/pipeline/types";
import { resetCoreTables } from "@/test/db";
import { seedActiveIdentity, seedCachedAvatar, seedSharedPersona, setContactOrdering } from "@/test/profile-pipeline-fixture";

let templateId = "";
let personas: string[] = [];
let onPersona: (contactId: string) => Promise<void>;

function seedContacts(count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const contact = createContact({ name: `Contact ${index}` });
    seedActiveIdentity(contact.id);
    seedCachedAvatar(contact.id);
    setContactOrdering(contact.id, index, 1000 + index);
    return contact.id;
  });
}

function runs() {
  return db.select().from(workflowRuns).where(eq(workflowRuns.templateId, templateId))
    .orderBy(sql`rowid`).all()
    .map((run) => ({ ...run, result: run.result ? JSON.parse(run.result) as PipelineRunResult : null }));
}

const running = () => runs().find((run) => run.status === "running")!;

async function pressStop(id: string) {
  const response = await POST(new Request("http://localhost/"), { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

const press = (input: Record<string, unknown> = {}) => runPipelineTemplate({
  templateId, env: {}, waitForCompletion: true, input: { batchSize: 2, scheduleDrain: true, ...input },
});

beforeEach(() => {
  resetCoreTables();
  db.delete(platformAccounts).run();
  db.delete(scheduledJobs).run();
  vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
  personas = [];
  onPersona = async () => undefined;
  vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockImplementation(async (ids, ctx) => {
    personas.push(ids[0]);
    await onPersona(ids[0]);
    seedSharedPersona(ids[0]);
    return { stepId: ctx.stepId, aborted: false, outcomes: [{ contactId: ids[0], status: "generated" }] };
  });
  templateId = createTemplate({
    name: "Contact profile pipeline", description: "", templateType: "enrichment", status: "active", systemPrompt: "",
    config: JSON.stringify({ pipeline: {
      version: 2, planner: "contact_profile", batchSize: 20, scheduleDrain: true,
      steps: [{ id: "persona", executor: "llm", handler: "generate_persona" }],
    } }),
  }).id;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Stop (#183)", () => {
  it("finishes the contact in progress, ends the run as cancelled and starts no other batch", async () => {
    const contacts = seedContacts(7);
    onPersona = async (id) => {
      if (id !== contacts[2]) return;
      expect(await pressStop(running().id)).toMatchObject({ status: 202, body: { status: "stopping" } });
      // A second press changes nothing.
      expect((await pressStop(running().id)).status).toBe(202);
    };

    await press();

    expect(personas).toEqual(contacts.slice(0, 3));
    expect(runs().map((run) => run.status)).toEqual(["completed", "cancelled"]);
    expect(runs()[1]).toMatchObject({
      processedItems: 1, successItems: 1,
      result: { selected: 2, processed: 1, continuation: {
        outcome: "stopped", remaining: 4,
        message: 'This run was stopped. It finished 1 of its 2 contacts. 4 contacts are left. Run this workflow again to go on, and switch on "Go on until all are done" to take them all.',
      } },
    });
    // The rest is there for the next press.
    onPersona = async () => undefined;
    await press();
    expect(personas).toEqual(contacts);
  });

  it("starts no other batch when it comes with the last contact of a batch", async () => {
    const contacts = seedContacts(5);
    onPersona = async (id) => {
      if (id === contacts[1]) await pressStop(running().id);
    };

    await press();

    expect(personas).toEqual(contacts.slice(0, 2));
    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({ status: "cancelled", result: { processed: 2, continuation: { remaining: 3 } } });
  });

  it("works while the last message to RealTimeX is on its way", async () => {
    vi.spyOn(await import("@/lib/rtx/env"), "isRtxEmbedded").mockReturnValue(true);
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "ensureRtxWorkspace").mockResolvedValue("signals");
    vi.spyOn(await import("@/lib/rtx/template-thread"), "getOrCreateTemplateThread")
      .mockResolvedValue({ threadSlug: "pipeline" } as never);
    vi.spyOn(runtimeSessions, "appendRtxThreadMessage").mockImplementation(async ({ message }) => {
      if (message.includes("Processed")) await pressStop(running().id);
      return { success: true } as never;
    });
    seedContacts(5);

    await press();

    expect(runs().map((run) => run.status)).toEqual(["cancelled"]);
  });

  it("keeps a wish that came while the RealTimeX thread was made", async () => {
    vi.spyOn(await import("@/lib/rtx/env"), "isRtxEmbedded").mockReturnValue(true);
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "ensureRtxWorkspace").mockResolvedValue("signals");
    vi.spyOn(runtimeSessions, "appendRtxThreadMessage").mockResolvedValue({ success: true } as never);
    vi.spyOn(await import("@/lib/rtx/template-thread"), "getOrCreateTemplateThread").mockImplementation(async () => {
      await pressStop(running().id);
      return { threadSlug: "pipeline" } as never;
    });
    seedContacts(5);

    await press();

    expect(personas).toEqual([]);
    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({ status: "cancelled", result: { processed: 0, continuation: { remaining: 5 } } });
  });

  it("stops the batch that works now when the page still shows the one before", async () => {
    const contacts = seedContacts(5);
    onPersona = async (id) => {
      if (id !== contacts[2]) return;
      const [first, second] = runs();
      // The link is there as soon as the next batch is.
      expect(first).toMatchObject({ status: "completed", result: { continuation: { outcome: "continued", nextRunId: second.id } } });
      expect(await pressStop(first.id)).toMatchObject({ status: 202, body: { workflowRunId: second.id } });
    };

    await press();

    expect(runs().map((run) => run.status)).toEqual(["completed", "cancelled"]);
  });

  it("stops a run of one batch too", async () => {
    const contacts = seedContacts(5);
    onPersona = async (id) => {
      if (id === contacts[0]) await pressStop(running().id);
    };

    await press({ scheduleDrain: false });

    expect(runs()[0]).toMatchObject({ status: "cancelled", result: { processed: 1, continuation: {
      message: "This run was stopped. It finished 1 of its 2 contacts.",
    } } });
  });

  it.each([
    ["one that goes on itself, in its second batch", true, 2, ["completed", "cancelled"]],
    ["one whose next batch the template would queue", undefined, 0, ["cancelled"]],
  ])("queues no job after a stopped run where the scheduler is on: %s", async (_case, scheduleDrain, at, statuses) => {
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "1");
    const contacts = seedContacts(5);
    onPersona = async (id) => {
      if (id === contacts[at]) await pressStop(running().id);
    };

    await press({ scheduleDrain });

    expect(personas).toEqual(contacts.slice(0, at + 1));
    expect(runs().map((run) => run.status)).toEqual(statuses);
    expect(db.select().from(scheduledJobs).all()).toEqual([]);
  });

  it.each(["template", "scheduled"] as const)(
    "queues no job when it comes with the last contact of a batch and the scheduler is on (%s)", async (trigger) => {
      vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "1");
      const contacts = seedContacts(5);
      const start = () => runPipelineTemplate({
        templateId, env: {}, trigger, waitForCompletion: true, input: { batchSize: 2 },
      });
      onPersona = async (id) => {
        if (id === contacts[1]) expect((await pressStop(running().id)).status).toBe(202);
      };

      await start();

      expect(personas).toEqual(contacts.slice(0, 2));
      expect(db.select().from(scheduledJobs).all()).toEqual([]);
      // Without Stop the next batch is queued as before.
      onPersona = async () => undefined;
      await start();
      expect(db.select().from(scheduledJobs).all()).toHaveLength(1);
    });

  it("refuses runs that ended, runs of agents and unknown runs, and changes nothing in them", async () => {
    seedContacts(1);
    await press();
    const agent = createWorkflowRun({ workflowType: "agent", status: "running", trigger: "template", config: "{}" });

    expect(await pressStop(runs()[0].id)).toMatchObject({ status: 409, body: { errorCode: "already_ended" } });
    expect(await pressStop(agent.id)).toMatchObject({ status: 400, body: { errorCode: "not_a_pipeline_run" } });
    expect(await pressStop("nobody")).toMatchObject({ status: 404 });
    expect(getWorkflowRun(agent.id)).toMatchObject({ status: "running", config: "{}" });
  });
});
