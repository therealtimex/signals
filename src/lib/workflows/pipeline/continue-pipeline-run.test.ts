/**
 * One press works through all contacts (#183): a run that was asked to go on starts the next batch
 * itself. The steps are simulated here; `x-archive-to-contacts.test.ts` runs
 * the real ones.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { handleStartWorkflow } from "@/lib/agent-tools/handlers";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { getPendingProfilePipelineDrainJobId } from "@/lib/db/profile-pipeline-drain";
import { countProfilePipelineBacklog } from "@/lib/db/queries/profile-pipeline-backlog";
import { archiveContact, createContact, deleteContact, updateContact } from "@/lib/db/queries/contacts";
import { updateIdentity } from "@/lib/db/queries/identities";
import { createTemplate, getTemplate, updateTemplate } from "@/lib/db/queries/workflow-templates";
import { platformAccounts, scheduledJobs, workflowRuns, workflowSteps } from "@/lib/db/schema";
import type { XAnonPageResult, XAnonResolveResult } from "@/lib/platforms/x/anon-browser-resolver";
import { createXAnonWebSession, resetXAnonWebCooldownForTests } from "@/lib/platforms/x/anon-web-transport";
import * as runtimeSessions from "@/lib/rtx/runtime-sessions";
import { PIPELINE_STEP_HANDLERS } from "@/lib/workflows/pipeline/handlers";
import { hydrateXProfiles } from "@/lib/workflows/pipeline/handlers/hydrate-x-profiles";
import { runPipelineTemplate } from "@/lib/workflows/pipeline/run-pipeline-template";
import type {
  PipelineContactOutcome,
  PipelineRunResult,
  PipelineStepContext,
} from "@/lib/workflows/pipeline/types";
import { resetCoreTables } from "@/test/db";
import { createRunThreadHost } from "@/test/run-thread-host";
import {
  seedActiveIdentity,
  seedCachedAvatar,
  seedSharedPersona,
  setContactOrdering,
} from "@/test/profile-pipeline-fixture";

type Outcome = Omit<PipelineContactOutcome, "contactId">;

/** After a press for some of the contacts only: a run from the gallery has the filters of the template. */
const TAKES_MORE = "A run from there takes the contacts that are due under the workflow's own filters, not only those chosen for this run, and can write personas for them.";
const GO_ON_FROM_OFFER = `To go on, run this workflow again from the agent gallery. If "Go on until all are done" is shown there, switch it on. ${TAKES_MORE}`;
const FILTERS = { platform: "x", maxEnrichmentScore: 40 };
let templateId = "";
let nextXId = 9_000_000;
/** Every contact that got to the persona step, in order. */
let personas: string[] = [];
let personaContexts: PipelineStepContext[] = [];
let hydrate: (contactId: string) => Outcome;
let persona: (contactId: string) => Outcome | "abort" | Promise<Outcome | "abort">;

/** Contacts with a picture and no persona, the first one first in the queue. */
function seedContacts(count: number, opts: { platform?: "x" | "linkedin"; score?: number } = {}): string[] {
  return Array.from({ length: count }, (_, index) => {
    const contact = createContact({ name: `Contact ${index}` });
    const identity = seedActiveIdentity(contact.id, { platform: opts.platform });
    // Known by a number, as after an archive import. X can look that up.
    if (identity.platform === "x") updateIdentity(identity.id, { platformUserId: String(nextXId++) });
    seedCachedAvatar(contact.id);
    setContactOrdering(contact.id, opts.score ?? index, 1000 + index);
    return contact.id;
  });
}

function generated(contactId: string): Outcome {
  seedSharedPersona(contactId);
  return { status: "generated" };
}

function runs() {
  return db.select().from(workflowRuns).where(eq(workflowRuns.templateId, templateId))
    .orderBy(sql`rowid`).all()
    .map((run) => ({
      ...run,
      config: JSON.parse(run.config!) as {
        selectedContactIds: string[]; batchSize: number; filters: Record<string, unknown>; forcePersona: boolean;
      },
      result: run.result ? JSON.parse(run.result) as PipelineRunResult : null,
    }));
}

/** What the page of each run says at its end. */
const endings = () => runs().map((run) => run.result?.continuation);

const press = (input: Record<string, unknown> = {}) => runPipelineTemplate({
  templateId, env: {}, waitForCompletion: true,
  input: { batchSize: 2, filters: FILTERS, scheduleDrain: true, ...input },
});

beforeEach(() => {
  resetCoreTables();
  db.delete(platformAccounts).run();
  db.delete(scheduledJobs).run();
  vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
  personas = [];
  personaContexts = [];
  hydrate = () => ({ status: "updated" });
  persona = generated;
  vi.spyOn(PIPELINE_STEP_HANDLERS, "hydrate_x_profiles").mockImplementation(async (ids, ctx) => ({
    stepId: ctx.stepId, aborted: false, outcomes: ids.map((contactId) => ({ contactId, ...hydrate(contactId) })),
  }));
  vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockImplementation(async (ids, ctx) => {
    const contactId = ids[0];
    personas.push(contactId);
    personaContexts.push(ctx);
    const outcome = await persona(contactId);
    return outcome === "abort"
      ? { stepId: ctx.stepId, aborted: true, abortReason: "No model is set", outcomes: [{ contactId, status: "failed" }] }
      : { stepId: ctx.stepId, aborted: false, outcomes: [{ contactId, ...outcome }] };
  });
  templateId = createTemplate({
    name: "Contact profile pipeline", description: "", templateType: "enrichment", status: "active", systemPrompt: "",
    config: JSON.stringify({ pipeline: {
      version: 2, planner: "contact_profile", batchSize: 20, scheduleDrain: true,
      filters: { needsAvatar: true, needsPersona: true, personaStale: false },
      steps: [
        { id: "hydrate", executor: "code", handler: "hydrate_x_profiles" },
        { id: "persona", executor: "llm", handler: "generate_persona" },
      ],
    } }),
  }).id;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("one press with the scheduler off (#183)", () => {
  it("works through all contacts, each one once, and queues no job", async () => {
    const contacts = seedContacts(5);

    await press();

    expect(runs().map((run) => run.config.selectedContactIds)).toEqual([
      contacts.slice(0, 2), contacts.slice(2, 4), contacts.slice(4),
    ]);
    expect(personas).toEqual(contacts);
    expect(runs().every((run) => run.status === "completed")).toBe(true);
    expect(db.select().from(scheduledJobs).all()).toEqual([]);
  });

  it("keeps the filters, the batch size and the persona choice of the first run", async () => {
    const wanted = seedContacts(5);
    const others = [...seedContacts(2, { platform: "linkedin" }), ...seedContacts(2, { score: 90 })];

    await press({ forcePersona: true });

    expect(runs()).toHaveLength(3);
    for (const run of runs()) {
      expect(run.config).toMatchObject({ batchSize: 2, filters: FILTERS, forcePersona: true });
    }
    expect(personaContexts.every((ctx) => ctx.forcePersona && ctx.trigger === "template")).toBe(true);
    expect(personas).toEqual(wanted);
    expect(personas.some((id) => others.includes(id))).toBe(false);
  });

  it("does not take a contact again whose persona failed", async () => {
    const contacts = seedContacts(5);
    persona = (id) => id === contacts[0] ? { status: "failed", reason: "bad answer" } : generated(id);

    await press();

    expect(personas).toEqual(contacts);
    expect(runs().at(-1)!.result!.remainingBacklog).toBe(1);
  });

  it("leaves out contacts that arrive while it runs", async () => {
    const contacts = seedContacts(4);
    let arrived: string[] = [];
    persona = (id) => {
      if (arrived.length === 0) arrived = seedContacts(3);
      return generated(id);
    };

    await press();

    expect(personas).toEqual(contacts);
  });

  it.each([
    ["the offer after an import", FILTERS],
    ["the switch in the gallery", undefined],
  ])("takes no more contacts than the number a person read (%s)", async (_case, filters) => {
    seedContacts(5);
    const shown = countProfilePipelineBacklog(filters);
    // They come due between the page and the press, the first two before all others in the queue.
    seedContacts(2, { score: 0 });
    seedContacts(3, { score: 30 });

    await press({ filters, maxContacts: shown });

    expect(shown).toBe(5);
    expect(personas).toHaveLength(5);
    expect(new Set(personas).size).toBe(5);
    expect(runs().map((run) => run.config.selectedContactIds.length)).toEqual([2, 2, 1]);
    expect(endings().at(-1)).toEqual({
      outcome: "finished", remaining: 0, message: "No contact of this run is waiting for its turn any more.",
    });
    // The others wait for the next press.
    await press({ filters, maxContacts: countProfilePipelineBacklog(filters) });
    expect(personas).toHaveLength(10);
    expect(new Set(personas).size).toBe(10);
  });

  it.each([0, -1, 2.5, "3", null])("takes all contacts, as before, when the number is %j", async (maxContacts) => {
    const contacts = seedContacts(5);

    expect(await press({ maxContacts })).toMatchObject({ success: true });

    expect(personas).toEqual(contacts);
  });

  it.each([
    "x_rate_limited", "x_credits_depleted", "x_access_restricted", "x_reauth_required",
    "x_not_connected", "x_web_login_wall", "x_web_deferred", "x_anon_session_contaminated",
  ])("stops after the batch in which X refused a lookup (%s)", async (reason) => {
    const contacts = seedContacts(5);
    hydrate = (id) => id === contacts[1] || id === contacts[3]
      ? { status: "skipped", reason } : { status: "updated" };

    await press();

    expect(runs()).toHaveLength(1);
    expect(personas).toEqual(contacts.slice(0, 2));
  });

  it("goes on when X does not know a contact", async () => {
    const contacts = seedContacts(5);
    hydrate = () => ({ status: "skipped", reason: "not_found" });

    await press();

    expect(personas).toEqual(contacts);
  });

  it("stops when a batch cleared nothing", async () => {
    seedContacts(5);
    persona = () => ({ status: "skipped", reason: "insufficient_evidence" });

    await press();

    expect(runs()).toHaveLength(1);
  });

  it("stops when a run was aborted, also when a contact was done before that", async () => {
    const contacts = seedContacts(5);
    persona = (id) => id === contacts[1] ? "abort" : generated(id);

    await press();

    expect(runs()).toHaveLength(1);
  });

  it("goes on when only a message to the RealTimeX thread failed", async () => {
    vi.spyOn(await import("@/lib/rtx/env"), "isRtxEmbedded").mockReturnValue(true);
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "ensureRtxWorkspace").mockResolvedValue("signals");
    vi.spyOn(await import("@/lib/rtx/template-thread"), "getOrCreateTemplateThread")
      .mockResolvedValue({ threadSlug: "pipeline" } as never);
    vi.spyOn(runtimeSessions, "appendRtxThreadMessage")
      .mockResolvedValue({ success: false, error: "thread is busy" } as never);
    const contacts = seedContacts(3);

    await press();

    expect(personas).toEqual(contacts);
  });

  it("refuses a second start in every batch", async () => {
    seedContacts(5);
    const second: unknown[] = [];
    persona = async (id) => {
      second.push(await runPipelineTemplate({ templateId, env: {}, input: { batchSize: 1 } }));
      return generated(id);
    };

    await press();

    expect(second).toHaveLength(5);
    for (const answer of second) {
      expect(answer).toMatchObject({ success: false, errorCode: "PIPELINE_RUN_ACTIVE", httpStatus: 409 });
    }
    expect(runs()).toHaveLength(3);
  });

  it("goes on while a run for named contacts works, and still refuses a second press then", async () => {
    const contacts = seedContacts(5);
    const [named] = seedContacts(1, { platform: "linkedin" });
    let finishNamed = () => {};
    const isNamedDone = new Promise<void>((resolve) => { finishNamed = resolve; });
    persona = async (id) => {
      if (id === named) await isNamedDone;
      if (id === contacts[0]) {
        // As "Enrich profile" on a contact page does.
        expect(await runPipelineTemplate({ templateId, env: {}, input: { contactIds: [named] } })).toMatchObject({ success: true });
      }
      return generated(id);
    };

    await press();

    expect(personas.filter((id) => id !== named)).toEqual(contacts);
    expect(endings().at(-1)).toMatchObject({ outcome: "finished", remaining: 0 });
    expect(runs().filter((run) => run.status === "running").map((run) => run.config.selectedContactIds)).toEqual([[named]]);
    expect(await press()).toMatchObject({ success: false, errorCode: "PIPELINE_RUN_ACTIVE", httpStatus: 409 });
    finishNamed();
    await vi.waitFor(() => expect(runs().every((run) => run.status === "completed")).toBe(true));
  });

  it.each([
    ["the request says no", { scheduleDrain: false }],
    ["the request says nothing", { scheduleDrain: undefined }],
  ])("does one batch when %s", async (_case, input) => {
    const contacts = seedContacts(5);

    await press(input);

    expect(personas).toEqual(contacts.slice(0, 2));
    expect(runs()).toHaveLength(1);
    expect(endings()).toEqual([undefined]);
    // As before: without a choice the template decides, and its job waits for a scheduler.
    expect(db.select().from(scheduledJobs).all()).toHaveLength(input.scheduleDrain === false ? 0 : 1);
  });

  it("does one batch when an agent starts it, also when the template asks for more", async () => {
    const contacts = seedContacts(5);

    const { runId } = await handleStartWorkflow({ templateId, config: { batchSize: 2 } });
    await vi.waitFor(() => expect(runs()[0].status).toBe("completed"));

    expect(runs().map((run) => run.id)).toEqual([runId]);
    expect(personas).toEqual(contacts.slice(0, 2));
    expect(endings()).toEqual([undefined]);
    expect(db.select().from(scheduledJobs).all()).toEqual([]);
  });

  it("does one batch as the queued job, which queues the next one", async () => {
    const contacts = seedContacts(5);

    await runPipelineTemplate({ templateId, env: {}, trigger: "scheduled", waitForCompletion: true, input: { batchSize: 2, scheduleDrain: true } });

    expect(personas).toEqual(contacts.slice(0, 2));
    expect(endings()).toEqual([undefined]);
    expect(getPendingProfilePipelineDrainJobId(templateId)).not.toBeNull();
  });

  it("does not go on to other contacts after a run for named contacts", async () => {
    const contacts = seedContacts(5);

    await press({ contactIds: contacts.slice(0, 2), filters: undefined });

    expect(personas).toEqual(contacts.slice(0, 2));
    expect(runs()).toHaveLength(1);
  });
});

describe("what the page of a run says at its end (#183)", () => {
  it("says which batch follows and links it, and what came out in the last one", async () => {
    const contacts = seedContacts(5);
    persona = (id) => id === contacts[0] ? { status: "failed", reason: "bad answer" } : generated(id);

    await press();

    const ids = runs().map((run) => run.id);
    expect(endings()).toEqual([
      { outcome: "continued", remaining: 3, nextRunId: ids[1], message: "Goes on with batch 2 of 3. 3 contacts are left." },
      { outcome: "continued", remaining: 1, nextRunId: ids[2], message: "Goes on with batch 3 of 3. 1 contact is left." },
      { outcome: "finished", remaining: 0, message: "No contact of this run is waiting for its turn any more. 1 contact had its turn and still needs profile work." },
    ]);
    expect(runs().map((run) => JSON.parse(db.select().from(workflowRuns).where(eq(workflowRuns.id, run.id)).get()!.config!).chain))
      .toEqual([1, 2, 3].map((batch) => ({ batch, batches: 3, total: 5 })));
  });

  it("promises no batch while there is none", async () => {
    const seen: unknown[] = [];
    seedContacts(3);
    persona = (id) => {
      seen.push(runs().at(-1)!.result);
      return generated(id);
    };
    await press();
    expect(seen).toEqual([{}, {}, {}]);
    const summaries = db.select().from(workflowSteps).where(eq(workflowSteps.tool, "profile_pipeline_summary")).all();
    expect(summaries[0].output).not.toContain("Goes on");
  });

  it.each([
    ["x_rate_limited", { retryAfter: 600 }, "X limits profile lookups. The limit ends in about 10m."],
    ["x_credits_depleted", undefined, "The API credits of the connected X account are used up. Add credits at X to look up more profiles."],
    ["x_reauth_required", undefined, "Reconnect X to resume profile hydration."],
    ["x_web_login_wall", undefined, "X is not connected, and some profiles could not be read without an account. Connect X to look them up."],
  ])("says what to do when X refused (%s)", async (reason, detail, advice) => {
    seedContacts(5);
    hydrate = () => ({ status: "skipped", reason, detail });

    await press();

    expect(endings()).toEqual([{
      outcome: "stopped", remaining: 3,
      message: `Stopped, because Signals can't look up more X profiles now. ${advice} 3 contacts are left. ${GO_ON_FROM_OFFER}`,
    }]);
  });

  it("names the error of a run that was aborted, with the contact that got no turn", async () => {
    const contacts = seedContacts(5);
    persona = (id) => id === contacts[0] ? "abort" : generated(id);

    await press();

    expect(endings()).toEqual([{
      outcome: "stopped", remaining: 4,
      message: `Stopped because of an error: No model is set. 1 contact had its turn and still needs profile work. 4 contacts are left. ${GO_ON_FROM_OFFER}`,
    }]);
  });

  it("goes on when every contact failed in one step but was finished by another", async () => {
    const contacts = seedContacts(5);
    hydrate = (id) => contacts.indexOf(id) === 2 ? { status: "updated" } : { status: "failed", reason: "odd profile" };

    await press();

    expect(runs()[0].result).toMatchObject({ processed: 2, failed: 2, cleared: 2 });
    expect(personas).toEqual(contacts);
    expect(endings().at(-1)).toMatchObject({ outcome: "finished" });
  });

  it("gives the last error when a batch finished nobody", async () => {
    seedContacts(3);
    persona = () => ({ status: "failed", reason: "bad answer" });
    await press();
    persona = () => ({ status: "skipped", reason: "insufficient_evidence" });
    await press();

    expect(endings().map((ending) => ending!.message)).toEqual([
      "Stopped, because this batch finished no contact. The last error: bad answer. 2 contacts had their turn and still need profile work. 1 contact is left. " + GO_ON_FROM_OFFER,
      "Stopped, because this batch finished no contact. 2 contacts had their turn and still need profile work. 1 contact is left. " + GO_ON_FROM_OFFER,
    ]);
  });

  it("says how to go on when the template has a filter of its own and few contacts are left", async () => {
    const config = JSON.parse(getTemplate(templateId)!.config!) as { pipeline: { filters: object } };
    config.pipeline.filters = { ...config.pipeline.filters, platform: "x" };
    updateTemplate(templateId, { config: JSON.stringify(config) });
    const contacts = seedContacts(4);
    const others = seedContacts(3, { platform: "linkedin" });
    persona = (id) => id === contacts[1] ? "abort" : generated(id);
    await press();
    expect(endings()[0]!.message).toBe(
      `Stopped because of an error: No model is set. 1 contact had its turn and still needs profile work. 2 contacts are left. ${GO_ON_FROM_OFFER}`,
    );

    // The run from the gallery: three contacts are due there, fewer than a batch, so no switch.
    personas = [];
    persona = generated;
    await press({ batchSize: 20, filters: undefined, scheduleDrain: undefined });

    expect(personas).toEqual(contacts.slice(1));
    expect(personas).not.toContain(others[0]);
  });

  it("counts contacts whose score the run itself has raised above the limit", async () => {
    const contacts = seedContacts(5);
    // The first lookup brings the profiles of the whole batch, so all three pass the limit of 40.
    hydrate = (id) => {
      if (id === contacts[0]) contacts.slice(0, 3).forEach((raised, index) => setContactOrdering(raised, 41, 1000 + index));
      return { status: "updated" };
    };
    persona = (id) => id === contacts[0] ? "abort" : generated(id);
    await press({ batchSize: 3 });
    expect(endings()[0]).toMatchObject({ outcome: "stopped", remaining: 4 });
    expect(runs()[0].result).toMatchObject({ cleared: 0 });
  });

  it("does not call a contact done whose persona failed after its score had passed the limit", async () => {
    const contacts = seedContacts(3);
    hydrate = (id) => {
      setContactOrdering(id, 41, 1000);
      return { status: "updated" };
    };
    persona = (id) => id === contacts[0] ? { status: "failed", reason: "bad answer" } : generated(id);
    await press();
    expect(runs()[0].result).toMatchObject({ cleared: 1 });
    expect(endings().at(-1)!.message).toBe("No contact of this run is waiting for its turn any more. 1 contact had its turn and still needs profile work.");
  });

  it("says why the next batch could not start", async () => {
    const contacts = seedContacts(5);
    persona = (id) => {
      if (id === contacts[1]) updateTemplate(templateId, { config: "{}" });
      return generated(id);
    };

    await press();

    expect(endings()).toEqual([{
      outcome: "stopped", remaining: 3,
      message: `Stopped, because the next batch could not start: Template has no pipeline configuration. 3 contacts are left. ${GO_ON_FROM_OFFER}`,
    }]);
  });

  it("ends a next batch that breaks before its work begins, so that a new press can start", async () => {
    const contacts = seedContacts(5);
    // The second run of the template can't be counted there, after its row was made.
    db.run(sql`CREATE TRIGGER second_run_breaks BEFORE UPDATE OF total_runs ON workflow_templates
      WHEN NEW.total_runs = 2 BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    try {
      await press();
    } finally {
      db.run(sql`DROP TRIGGER second_run_breaks`);
    }

    expect(personas).toEqual(contacts.slice(0, 2));
    expect(runs().map((run) => run.status)).toEqual(["completed", "failed"]);
    expect(runs()[1].completedAt).toBeTypeOf("number");
    const errors = JSON.parse(runs()[1].errors!) as string[];
    expect(errors).toEqual([expect.stringMatching(/^This batch could not start: .*disk full/)]);
    expect(endings()[1]).toEqual({
      outcome: "stopped", remaining: 3, message: `${errors[0]}. 3 contacts are left. ${GO_ON_FROM_OFFER}`,
    });
    expect(await press()).toMatchObject({ success: true });
    expect(personas).toEqual(contacts);
  });

  it("reports a next batch that can't start, once, like the batch before it (#556)", async () => {
    seedContacts(5);
    const storageDir = mkdtempSync(join(tmpdir(), "signals-next-batch-"));
    vi.stubEnv("STORAGE_DIR", storageDir);
    const host = createRunThreadHost();
    db.run(sql`CREATE TRIGGER second_run_breaks BEFORE UPDATE OF total_runs ON workflow_templates
      WHEN NEW.total_runs = 2 BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    try {
      await runPipelineTemplate({
        templateId, waitForCompletion: true, input: { batchSize: 2, filters: FILTERS, scheduleDrain: true },
        env: { RTX_APP_ID: "app", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: storageDir }, fetchImpl: host.fetchImpl,
      });
    } finally {
      db.run(sql`DROP TRIGGER second_run_breaks`);
      rmSync(storageDir, { recursive: true, force: true });
    }
    const [first, second] = runs();
    expect(second.status).toBe("failed");
    expect(host.state.sent.map(({ body }) => String(body.message).split("\n"))
      .flatMap((lines) => lines.includes("This is a report from Signals. It asks for nothing.") ? lines.filter((line) => line.startsWith("Run ")) : []))
      .toEqual([`Run \`${first.id}\`: Completed.`, `Run \`${second.id}\`: Failed. The reason is on the run page.`]);
  });

  it("says how many contacts are left when a run broke off", async () => {
    const contacts = seedContacts(5);
    persona = (id) => {
      if (id === contacts[2]) throw new Error("disk full");
      return generated(id);
    };

    await press();

    expect(runs().map((run) => run.status)).toEqual(["completed", "failed"]);
    expect(JSON.parse(runs()[1].errors!)).toEqual(["Pipeline execution failed: disk full"]);
    expect(endings()[1]).toEqual({
      outcome: "stopped", remaining: 3,
      message: `Stopped because of an error: disk full. 3 contacts are left. ${GO_ON_FROM_OFFER}`,
    });
  });

  it("says the same when a run of one batch broke off, and only the reason for named contacts", async () => {
    const contacts = seedContacts(3);
    persona = () => { throw new Error("disk full"); };

    await press({ scheduleDrain: false });
    await press({ contactIds: contacts, filters: undefined });

    expect(runs().map((run) => run.status)).toEqual(["failed", "failed"]);
    expect(endings()).toEqual([
      { outcome: "stopped", remaining: 2, message: `Stopped because of an error: disk full. 2 contacts are left. ${GO_ON_FROM_OFFER}` },
      { outcome: "stopped", remaining: 3, message: "Stopped because of an error: disk full." },
    ]);
  });
});

describe("contacts that change while it runs (#183)", () => {
  it("does not say that archived contacts had their turn", async () => {
    const contacts = seedContacts(6);
    persona = (id) => {
      if (id === contacts[1]) contacts.slice(2).forEach((archived) => archiveContact(archived, "test"));
      return generated(id);
    };

    await press();

    expect(personas).toEqual(contacts.slice(0, 2));
    expect(endings()).toEqual([
      { outcome: "finished", remaining: 0, message: "No contact of this run is waiting for its turn any more." },
    ]);
  });

  it("skips deleted, archived and merged contacts without an error, and takes edited ones", async () => {
    const contacts = seedContacts(9);
    persona = (id) => {
      if (id === contacts[0]) {
        deleteContact(contacts[1]);
        archiveContact(contacts[2], "test");
        updateContact(contacts[4], { name: "New name" });
        deleteContact(contacts[7]);
        mergeContacts({ primaryContactId: contacts[0], secondaryContactIds: [contacts[8]] });
      }
      return generated(id);
    };

    await press();

    expect(personas).toEqual([contacts[0], contacts[3], contacts[4], contacts[5], contacts[6]]);
    expect(runs().every((run) => run.status === "completed" && run.errors === "[]")).toBe(true);
    expect(runs()[0].result!.skipped).toMatchObject({ contact_gone: 1 });
    expect(endings().at(-1)).toMatchObject({ outcome: "finished", remaining: 0 });
  });

  it("goes on when a contact is deleted while its persona is written", async () => {
    const contacts = seedContacts(3);
    persona = (id) => {
      if (id !== contacts[0]) return generated(id);
      deleteContact(id);
      throw new Error(`Contact not found: ${id}`);
    };

    await press();

    expect(personas).toEqual(contacts);
    expect(runs().every((run) => run.status === "completed")).toBe(true);
  });
});

describe("public X pages that can't be read (#183)", () => {
  const timeout = { status: "skipped" as const, reason: "x_web_http_timeout" };

  it("goes on after a page, and after one batch without a name", async () => {
    const contacts = seedContacts(8);
    // Batch 1: one page. Batch 2: both. Batch 3: one again.
    hydrate = (id) => [0, 2, 3, 4].includes(contacts.indexOf(id)) ? timeout : { status: "updated" };

    await press();

    expect(personas).toEqual(contacts);
  });

  it("stops after two batches in a row without a name", async () => {
    const contacts = seedContacts(8);
    hydrate = () => timeout;

    await press();

    expect(personas).toEqual(contacts.slice(0, 4));
    expect(endings().at(-1)).toMatchObject({ outcome: "stopped", remaining: 4 });
  });
});

describe("the pause between two requests to the public X pages (#183)", () => {
  const GAP = 1_000;
  /** Moves only while Signals waits, so X answers at once. */
  let clock = 0;
  /** When each page was asked for. */
  let requests: number[] = [];
  let browsers = 0;
  let answer: (request: number) => XAnonResolveResult | XAnonPageResult | undefined;

  /** The real step with the real session. Only the browser and the clock are simulated. */
  beforeEach(() => {
    resetXAnonWebCooldownForTests();
    clock = 1_000_000;
    requests = [];
    browsers = 0;
    answer = () => undefined;
    const openBrowser = async () => {
      browsers++;
      return {
        // Opens the page of this number. X leads it to the handle, and the page is then read in place.
        resolve: async (id: string): Promise<XAnonResolveResult> => {
          requests.push(clock);
          const refusal = answer(requests.length);
          return refusal?.status === "login_wall" ? refusal : { status: "resolved", handle: `person${id}` };
        },
        fetchProfile: async (): Promise<XAnonPageResult> => ({ status: "unavailable", message: "no handle is known" }),
        capturePage: async (handle: string): Promise<XAnonPageResult> =>
          (answer(requests.length) as XAnonPageResult | undefined) ?? {
            status: "ok", finalUrl: `https://x.com/${handle}`, httpStatus: 200,
            html: `<title>Person (@${handle}) / X</title><link rel="canonical" href="https://x.com/${handle}">
              <script type="application/ld+json">${JSON.stringify({
                "@type": "ProfilePage",
                mainEntity: {
                  "@type": "Person", identifier: handle.replace("person", ""), additionalName: handle, name: "Person",
                },
              })}</script>`,
          },
        dispose: async () => undefined,
      };
    };
    vi.mocked(PIPELINE_STEP_HANDLERS.hydrate_x_profiles).mockImplementation((ids, ctx) =>
      hydrateXProfiles(ids, ctx, undefined, undefined, undefined, (deps) => createXAnonWebSession({
        ...deps, resolver: openBrowser, minRequestGapMs: GAP,
        now: () => clock, sleep: async (ms) => { clock += ms; }, random: () => 0,
      })));
  });
  const gaps = () => requests.slice(1).map((at, index) => at - requests[index]);
  const profiles = () => runs().map((run) => run.result?.profilesHydrated);

  it("holds from one batch to the next, although each has a browser of its own", async () => {
    seedContacts(2);

    await press({ batchSize: 1 });

    expect(profiles()).toEqual([1, 1]);
    expect(browsers).toBe(2);
    expect(gaps()).toEqual([GAP]);
  });

  it("holds for another press right after this one", async () => {
    seedContacts(1);
    await press({ batchSize: 1 });
    seedContacts(1);
    await press({ batchSize: 1 });

    expect(profiles()).toEqual([1, 1]);
    expect(gaps()).toEqual([GAP]);
  });

  it.each([
    ["a login wall", { status: "login_wall" }],
    ["a challenge", { status: "challenged" }],
    ["a limit", { status: "rate_limited" }],
  ] as const)("reads no further page after %s, in this press or the next", async (_case, refusal) => {
    seedContacts(3);
    answer = (request) => request === 2 ? refusal : undefined;

    await press({ batchSize: 1 });

    expect(requests).toHaveLength(2);
    expect(gaps()).toEqual([GAP]);
    expect(runs()).toHaveLength(2);
    expect(endings().at(-1)).toMatchObject({ outcome: "stopped", remaining: 1 });

    await press({ batchSize: 1 });
    expect(requests).toHaveLength(2);
  });
});

describe("a connected X that does not answer (#183)", () => {
  const failure = { status: "failed" as const, reason: "X API error 503" };

  it("stops after two batches in a row without a name, also when a contact needed no lookup", async () => {
    const contacts = seedContacts(8);
    hydrate = (id) => contacts.indexOf(id) % 2 === 0 ? { status: "skipped", reason: "fresh" } : failure;

    await press();

    expect(personas).toEqual(contacts.slice(0, 4));
    expect(endings().at(-1)).toEqual({
      outcome: "stopped", remaining: 4,
      message: `Stopped, because Signals can't look up more X profiles now. 4 contacts are left. ${GO_ON_FROM_OFFER}`,
    });
  });

  it("goes on when a batch in between found a name", async () => {
    const contacts = seedContacts(8);
    hydrate = (id) => contacts.indexOf(id) === 3 ? { status: "updated" }
      : contacts.indexOf(id) % 2 === 0 ? { status: "skipped", reason: "fresh" } : failure;

    await press();

    // Batch 1 without, batch 2 with, batches 3 and 4 without: the last one has nothing after it.
    expect(personas).toEqual(contacts);
  });
});

describe("personas that can't be written (#183)", () => {
  /** In each batch of two, one contact that needs only a picture and one that needs a persona. */
  function seedMixed(): string[] {
    const contacts = Array.from({ length: 8 }, (_, index) => {
      if (index % 2 === 1) return seedContacts(1)[0];
      const contact = createContact({ name: `Pictureless ${index}` });
      seedActiveIdentity(contact.id);
      seedSharedPersona(contact.id);
      return contact.id;
    });
    contacts.forEach((id, index) => setContactOrdering(id, index, 1000));
    hydrate = (id) => {
      if (contacts.indexOf(id) % 2 === 0) seedCachedAvatar(id);
      return { status: "updated" };
    };
    return contacts;
  }
  const answer = (contacts: string[], written: number[]) => (id: string): Outcome => {
    const index = contacts.indexOf(id);
    if (index % 2 === 0) return { status: "skipped", reason: "not_eligible" };
    return written.includes(index) ? generated(id) : { status: "failed", reason: "The model gave no valid answer" };
  };

  it("stops after two batches in a row without one, although other contacts were finished", async () => {
    const contacts = seedMixed();
    persona = answer(contacts, []);

    await press();

    expect(personas).toEqual(contacts.slice(0, 4));
    expect(runs().map((run) => run.result!.cleared)).toEqual([1, 1]);
    expect(endings().at(-1)).toEqual({
      outcome: "stopped", remaining: 4,
      message: "Stopped, because no persona could be written in two batches in a row. The last error: The model gave no valid answer. " +
        `2 contacts had their turn and still need profile work. 4 contacts are left. ${GO_ON_FROM_OFFER}`,
    });
  });

  it("goes on when a batch in between wrote one", async () => {
    const contacts = seedMixed();
    persona = answer(contacts, [3]);

    await press();

    expect(personas).toEqual(contacts);
  });
});

describe("one press with the scheduler on (#183)", () => {
  beforeEach(() => {
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "1");
  });
  const jobs = () => db.select().from(scheduledJobs).all();

  it("takes the 60 contacts that the button named, no other one, and queues no job", async () => {
    const offered = seedContacts(60, { score: 10 });
    const shown = countProfilePipelineBacklog(FILTERS);
    // The template's own filters let these through, the offer does not.
    seedContacts(12, { platform: "linkedin" });
    seedContacts(3, { score: 90 });
    // This one came due after the page had counted.
    seedContacts(1, { score: 40 });

    await press({ batchSize: 50, maxContacts: shown });

    expect(shown).toBe(60);
    expect([...personas].sort()).toEqual([...offered].sort());
    expect(runs().map((run) => run.config.selectedContactIds.length)).toEqual([50, 10]);
    expect(endings().at(-1)).toMatchObject({ outcome: "finished", remaining: 0 });
    expect(jobs()).toEqual([]);
  });

  it("queues no job for other contacts after a run for named contacts that was asked to go on", async () => {
    const contacts = seedContacts(5);
    persona = (id) => id === contacts[0] ? { status: "failed", reason: "bad answer" } : generated(id);

    await press({ contactIds: contacts.slice(0, 2), filters: undefined });

    expect(personas).toEqual(contacts.slice(0, 2));
    expect(runs()).toHaveLength(1);
    expect(jobs()).toEqual([]);
  });

  it("does one batch and queues the job when only the template asks for more", async () => {
    const contacts = seedContacts(5);

    await press({ scheduleDrain: undefined });

    expect(personas).toEqual(contacts.slice(0, 2));
    expect(runs()).toHaveLength(1);
    expect(endings()).toEqual([undefined]);
    expect(getPendingProfilePipelineDrainJobId(templateId)).not.toBeNull();
    expect(jobs()).toHaveLength(1);
  });
});
