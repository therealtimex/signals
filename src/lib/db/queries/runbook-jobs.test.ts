import { spawn } from "node:child_process";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, sqlite } from "@/lib/db/client";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { archiveContact, createContact, deleteContact, restoreContact } from "@/lib/db/queries/contacts";
import { getContactRunbookState } from "@/lib/db/queries/contact-runbooks";
import { logSeenPost } from "@/lib/db/queries/seen-posts";
import { getWorkflowRun, listRunningTerminalAgentWorkflowRuns } from "@/lib/db/queries/workflows";
import { contactRunbooks, contacts, interactions, runbookJobs, workflowRuns } from "@/lib/db/schema";
import type { RelationshipGoal } from "@/lib/relationship-goals";
import { resetCoreTables } from "@/test/db";
import { liveHook, runbookSynthesis } from "@/test/runbook-fixture";
import {
  completeRunbookJob,
  failRunbookJob,
  getOpenRunbookJob,
  getRunbookJobById,
  listOverdueRunbookJobs,
  listUnreleasedRunbookJobs,
  markRunbookJobReleased,
  recordRunbookJobLaunch,
  RUNBOOK_JOB_DEADLINE_SEC,
  RUNBOOK_JOB_MAX_ATTEMPTS,
  startRunbookJob,
  timeOutRunbookJob,
  type StartRunbookJobInput,
} from "./runbook-jobs";

const T0 = 1_797_000_000;
const DEADLINE = T0 + RUNBOOK_JOB_DEADLINE_SEC;

beforeEach(() => resetCoreTables());

function start(contactId: string, overrides: Partial<StartRunbookJobInput> = {}) {
  return startRunbookJob({ contactId, goal: "connect", trigger: "user", promptVersion: 1, now: T0, ...overrides });
}

function started(contactId: string, overrides: Partial<StartRunbookJobInput> = {}) {
  const result = start(contactId, overrides);
  if (result.outcome !== "started") throw new Error(`expected a new job, got ${result.outcome}`);
  return result.job;
}

function complete(jobId: string, synthesis: unknown = runbookSynthesis(), now = T0 + 60) {
  return completeRunbookJob({ jobId, synthesis, model: "test-model", now });
}

/** Everything a refused or repeated completion must leave alone. */
function snapshot() {
  return {
    jobs: db.select().from(runbookJobs).all(),
    runbooks: db.select().from(contactRunbooks).all(),
    runs: db.select().from(workflowRuns).all(),
  };
}

const runOf = (job: { workflowRunId: string }) => getWorkflowRun(job.workflowRunId)!;
const person = (name = "Ann") => createContact({ name }).id;

describe("starting a runbook job", () => {
  it("creates a queued job with its deadline, evidence and one running workflow run", () => {
    const contactId = person();
    const job = started(contactId, { trigger: "scheduled" });
    expect(job).toMatchObject({
      contactId,
      goal: "connect",
      status: "queued",
      mode: "live_recon",
      deadlineAt: DEADLINE,
      evidence: { contactId, goal: "connect", name: "Ann" },
      provenance: { scope: "shared" },
      supersededRunbookId: null,
      overdue: false,
    });
    expect(runOf(job)).toMatchObject({ workflowType: "runbook", status: "running", trigger: "scheduled", startedAt: T0 });
    expect(JSON.parse(runOf(job).config!)).toEqual({ contactId, goal: "connect", promptVersion: 1, runbookJobId: job.id });
  });

  it("a second start for the same contact and goal returns the open job and creates nothing", () => {
    const contactId = person();
    const first = started(contactId);
    const before = snapshot();
    expect(start(contactId)).toMatchObject({ outcome: "existing", job: { id: first.id } });
    expect(snapshot()).toEqual(before);
    expect(getOpenRunbookJob(contactId, "connect", T0)?.id).toBe(first.id);
    expect(getOpenRunbookJob(contactId, "partnership", T0)).toBeNull();
  });

  it("starts racing in separate processes give one job and one workflow run", { timeout: 90_000 }, async () => {
    const contactId = person();
    const results = await raceStarts(contactId, 3);
    expect(results.map((result) => result.outcome).sort()).toEqual(["existing", "existing", "started"]);
    expect(new Set(results.map((result) => result.jobId)).size).toBe(1);
    expect(db.select().from(runbookJobs).all()).toHaveLength(1);
    expect(db.select().from(workflowRuns).all()).toHaveLength(1);
  });

  it("runs one job at a time over all contacts and goals, unless the caller raises the limit", () => {
    const [ann, bob] = [person(), person("Bob")];
    const first = started(ann);
    const before = snapshot();
    expect(start(bob)).toMatchObject({ outcome: "busy", job: { id: first.id } });
    expect(start(ann, { goal: "partnership" })).toMatchObject({ outcome: "busy", job: { id: first.id } });
    expect(snapshot()).toEqual(before);
    expect(start(bob, { maxOpenJobs: 2 }).outcome).toBe("started");
  });

  it.each(["queued", "running"] as const)("a dead %s job past its deadline doesn't block the next start", (status) => {
    const contactId = person();
    const dead = started(contactId);
    if (status === "running") recordRunbookJobLaunch(dead.id, { dispatchState: "accepted", now: T0 });
    expect(start(contactId, { now: DEADLINE - 1 }).outcome).toBe("existing");
    const next = started(contactId, { now: DEADLINE });
    expect(next.id).not.toBe(dead.id);
    expect(getRunbookJobById(dead.id)).toMatchObject({ status: "timeout", errorCode: "agent_timeout", completedAt: DEADLINE });
    expect(runOf(dead).status).toBe("failed");
  });

  it("another contact's dead job doesn't block a start either", () => {
    started(person());
    expect(start(person("Bob"), { now: DEADLINE }).outcome).toBe("started");
  });

  it("refuses an unknown, archived or merged contact, and creates nothing", () => {
    const [survivor, merged, archived] = [person(), person("Ann B"), person("Old")];
    mergeContacts({ primaryContactId: survivor, secondaryContactIds: [merged] });
    archiveContact(archived, "gone");
    const before = snapshot();
    expect(start("nobody")).toMatchObject({ outcome: "refused", reason: "contact_not_found" });
    expect(start(merged)).toMatchObject({ outcome: "refused", reason: "contact_merged" });
    expect(start(archived)).toMatchObject({ outcome: "refused", reason: "contact_archived" });
    expect(snapshot()).toEqual(before);
  });

  it("won't take evidence without its scope", () => {
    expect(() => start(person(), { evidence: { note: "private" } })).toThrow(/evidence and provenance together/);
  });
});

describe("recording the launch", () => {
  const session = { rtxWorkspaceSlug: "signals", rtxThreadSlug: "runbook-1", rtxRuntimeSessionId: "cli-1", agentModel: "m" };

  it("dispatching keeps the job queued; accepted starts it and its 10 minutes", () => {
    const job = started(person());
    expect(recordRunbookJobLaunch(job.id, { dispatchState: "dispatching", now: T0 + 5 })).toMatchObject({
      status: "queued",
      dispatchState: "dispatching",
      deadlineAt: DEADLINE,
      dispatchedAt: null,
    });
    expect(recordRunbookJobLaunch(job.id, { dispatchState: "accepted", ...session, now: T0 + 30 })).toMatchObject({
      status: "running",
      dispatchState: "accepted",
      ...session,
      dispatchedAt: T0 + 30,
      deadlineAt: T0 + 30 + RUNBOOK_JOB_DEADLINE_SEC,
      threadPath: "/workspace/signals/t/runbook-1",
    });
    // The 4-hour workflow watchdog would stop browser sessions, so it must not pick this run up.
    expect(listRunningTerminalAgentWorkflowRuns()).toEqual([]);
  });

  it("an uncertain hand-off runs too, since the agent may have it", () => {
    const job = started(person());
    expect(recordRunbookJobLaunch(job.id, { dispatchState: "uncertain", now: T0 })?.status).toBe("running");
  });

  it("stores the session of a job that ended during its launch, without reopening it", () => {
    const job = started(person());
    expect(complete(job.id, undefined, T0 + 5).outcome).toBe("completed");
    expect(recordRunbookJobLaunch(job.id, { dispatchState: "accepted", ...session, now: T0 + 6 })).toMatchObject({
      status: "completed",
      rtxRuntimeSessionId: "cli-1",
    });
    expect(listUnreleasedRunbookJobs().map((row) => row.id)).toEqual([job.id]);
  });

  it("a launch reported after the deadline times the job out but keeps the session", () => {
    const job = started(person());
    expect(recordRunbookJobLaunch(job.id, { dispatchState: "accepted", ...session, now: DEADLINE })).toMatchObject({
      status: "timeout",
      rtxRuntimeSessionId: "cli-1",
    });
  });

  it("returns null for an unknown job", () => {
    expect(recordRunbookJobLaunch("nope", { dispatchState: "accepted" })).toBeNull();
  });
});

describe("completing a runbook job", () => {
  it("saves the runbook, completes the job and its run, and supersedes the old runbook", () => {
    const contactId = person();
    const first = complete(started(contactId).id);
    if (first.outcome !== "completed") throw new Error(first.outcome);
    expect(first.runbook).toMatchObject({
      contactId,
      goal: "connect",
      status: "active",
      scope: "shared",
      model: "test-model",
      generatedAt: T0 + 60,
      expiresAt: T0 + 60 + 72 * 3600,
      liveHooks: [expect.objectContaining({ id: "h1" })],
      sourceWindow: expect.objectContaining({ jobId: first.job.id, scope: "shared" }),
    });
    expect(first.job).toMatchObject({ status: "completed", resultRunbookId: first.runbook.id });
    expect(runOf(first.job)).toMatchObject({ status: "completed", model: "test-model" });

    const secondJob = started(contactId, { now: T0 + 100 });
    expect(secondJob.supersededRunbookId).toBe(first.runbook.id);
    const second = complete(secondJob.id, runbookSynthesis({ headline: "Newer" }), T0 + 160);
    expect(second.outcome).toBe("completed");
    const rows = db.select().from(contactRunbooks).all();
    expect(rows.map((row) => [row.headline, row.status, row.supersededAt]).sort()).toEqual([
      ["Lead with the local-first piece", "superseded", T0 + 160],
      ["Newer", "active", null],
    ]);
  });

  it("completing twice changes nothing the second time", () => {
    const job = started(person());
    const first = complete(job.id);
    const before = snapshot();
    const again = complete(job.id, runbookSynthesis({ headline: "Different" }), T0 + 90);
    expect(again).toMatchObject({
      outcome: "already_completed",
      runbookId: first.outcome === "completed" ? first.runbook.id : "",
    });
    expect(complete(job.id, "rubbish", DEADLINE + 5).outcome).toBe("already_completed");
    expect(snapshot()).toEqual(before);
  });

  it("another goal's runbook is left alone", () => {
    const contactId = person();
    complete(started(contactId).id);
    complete(started(contactId, { goal: "partnership" }).id);
    expect(db.select().from(contactRunbooks).all().map((row) => row.status)).toEqual(["active", "active"]);
  });

  it("a result after the deadline is refused, whether or not anything had timed the job out", () => {
    const contactId = person();
    complete(started(contactId).id);
    const [swept, unswept] = [true, false].map((sweep) => {
      const job = started(contactId, { now: T0 + 1_000 });
      const late = job.deadlineAt;
      if (sweep) expect(timeOutRunbookJob(job.id, late)).toBe(true);
      const result = complete(job.id, undefined, late);
      expect(result).toMatchObject({ outcome: "refused", reason: "timeout", message: expect.stringContaining("passed its deadline") });
      expect(runOf(job).status).toBe("failed");
      return getRunbookJobById(job.id)!;
    });
    expect(swept.status).toBe("timeout");
    expect(unswept.status).toBe("timeout");
    expect(db.select().from(contactRunbooks).all()).toHaveLength(1);
    // Final: a repeat writes nothing at all.
    const before = snapshot();
    expect(complete(swept.id, undefined, swept.deadlineAt + 1).outcome).toBe("refused");
    expect(snapshot()).toEqual(before);
  });

  it("a completion after a merge, a supersede, a failure or a delete writes nothing and says why", () => {
    const [survivor, secondary] = [person(), person("Ann B")];
    const mergedJob = started(secondary);
    mergeContacts({ primaryContactId: survivor, secondaryContactIds: [secondary] });
    const supersededJob = started(survivor);
    db.update(runbookJobs).set({ status: "superseded", errorCode: "other" }).where(eq(runbookJobs.id, supersededJob.id)).run();
    const failedJob = started(survivor);
    failRunbookJob(failedJob.id, { error: "no agent", errorCode: "launch_failed", now: T0 });
    const deletedContact = person("Gone");
    const deletedJob = started(deletedContact);
    deleteContact(deletedContact);

    const before = snapshot();
    expect(complete(mergedJob.id)).toMatchObject({
      outcome: "refused",
      reason: "contact_merged",
      message: expect.stringContaining("merged into another contact"),
    });
    expect(complete(supersededJob.id)).toMatchObject({ outcome: "refused", reason: "superseded" });
    expect(complete(failedJob.id)).toMatchObject({ outcome: "refused", reason: "failed" });
    expect(complete(deletedJob.id)).toMatchObject({ outcome: "refused", reason: "not_found", job: null });
    expect(snapshot()).toEqual(before);
  });

  it("refuses a job left open by an older version's merge, and ends it", () => {
    const contactId = person();
    const job = started(contactId);
    // What a version without these tables leaves behind: the tombstone, and the job still open.
    db.update(contacts).set({ metadata: JSON.stringify({ archived: 1, mergedIntoContactId: "x" }) }).where(eq(contacts.id, contactId)).run();
    expect(complete(job.id)).toMatchObject({ outcome: "refused", reason: "contact_merged", job: { status: "superseded" } });
    expect(runOf(job).status).toBe("failed");
    expect(db.select().from(contactRunbooks).all()).toEqual([]);
  });

  it.each([
    ["the new runbook", "BEFORE INSERT ON contact_runbooks"],
    ["the job", "BEFORE UPDATE OF result_runbook_id ON runbook_jobs"],
    ["the workflow run", "BEFORE UPDATE OF status ON workflow_runs"],
  ])("a failure while saving %s leaves the old runbook active and the job open", (_name, event) => {
    const contactId = person();
    complete(started(contactId).id);
    const job = started(contactId, { now: T0 + 100 });
    const before = snapshot();
    sqlite.exec(`CREATE TEMP TRIGGER fail_save ${event} BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`);
    try {
      expect(() => complete(job.id, undefined, T0 + 160)).toThrow(/disk trouble/);
    } finally {
      sqlite.exec("DROP TRIGGER fail_save");
    }
    expect(snapshot()).toEqual(before);
    expect(complete(job.id, undefined, T0 + 170).outcome).toBe("completed");
  });

  it("a contact archived during the research still gets the runbook, and has it when it comes back", () => {
    const contactId = person();
    const job = started(contactId);
    archiveContact(contactId, "manual");
    expect(complete(job.id).outcome).toBe("completed");
    restoreContact(contactId);
    expect(getContactRunbookState(contactId, "connect", { now: T0 + 61 })).toMatchObject({ freshness: "fresh" });
  });

  it("an invalid result saves no runbook and may be corrected, until the attempts run out", () => {
    const contactId = person();
    const bad = runbookSynthesis({ confidence: 2 });
    const job = started(contactId);
    expect(complete(job.id, bad)).toMatchObject({
      outcome: "invalid",
      issues: [expect.stringMatching(/^confidence: /)],
      attemptsRemaining: RUNBOOK_JOB_MAX_ATTEMPTS - 1,
      job: { status: "queued", errorCode: "synthesis_invalid" },
    });
    expect(complete(job.id)).toMatchObject({ outcome: "completed", job: { error: null, errorCode: null } });

    const failing = started(contactId, { now: T0 + 100 });
    const outcomes = Array.from({ length: RUNBOOK_JOB_MAX_ATTEMPTS }, () => complete(failing.id, bad, T0 + 110));
    expect(outcomes.at(-1)).toMatchObject({ outcome: "invalid", attemptsRemaining: 0, job: { status: "failed" } });
    expect(runOf(failing).status).toBe("failed");
    expect(complete(failing.id, undefined, T0 + 120)).toMatchObject({ outcome: "refused", reason: "failed" });
    expect(db.select().from(contactRunbooks).all()).toHaveLength(1);
  });
});

describe("what a runbook may cite", () => {
  function seenPost(contactId: string, scope?: "shared") {
    return logSeenPost({ contactId, url: `https://x.com/p/${contactId}`, excerpt: "A post", scope }).seenPost;
  }
  const citing = (post: { id: string; url: string }) =>
    runbookSynthesis({ liveHooks: [liveHook({ seenPostId: post.id, url: post.url })] });

  it("refuses another contact's seen post", () => {
    const [ann, bob] = [person(), person("Bob")];
    const job = started(ann);
    expect(complete(job.id, citing(seenPost(bob)))).toMatchObject({
      outcome: "invalid",
      issues: ["liveHooks h1: seenPostId is not a seen post of this contact"],
    });
    expect(complete(job.id, citing(seenPost(ann))).outcome).toBe("completed");
  });

  it("private evidence makes the runbook private; shared evidence doesn't", () => {
    const scopeFor = (name: string, synthesis: (contactId: string) => unknown, extra: Partial<StartRunbookJobInput> = {}) => {
      const contactId = person(name);
      const result = complete(started(contactId, extra).id, synthesis(contactId));
      return result.outcome === "completed" ? result.runbook.scope : result.outcome;
    };
    const plain = () => runbookSynthesis();
    expect(scopeFor("A", plain)).toBe("shared");
    expect(scopeFor("B", (id) => citing(seenPost(id, "shared")))).toBe("shared");
    expect(scopeFor("C", (id) => citing(seenPost(id)))).toBe("local_only");
    expect(scopeFor("D", plain, { evidence: { note: "x" }, provenance: { scope: "local_only" } })).toBe("local_only");
    // A scope the server doesn't recognise is treated as private.
    const odd = { scope: "public" } as unknown as StartRunbookJobInput["provenance"];
    expect(scopeFor("E", plain, { evidence: {}, provenance: odd })).toBe("local_only");
  });

  it.each<[string, { scope?: "shared"; savedAt: number; link?: (url: string) => string }, "shared" | "local_only"]>([
    ["a private post saved during the job and not cited", { savedAt: T0 + 30 }, "local_only"],
    ["a private post saved in the second the job started", { savedAt: T0 }, "local_only"],
    ["the same post cited by another form of its link", { savedAt: T0 + 30, link: (url) => `${url}?s=20` }, "local_only"],
    ["a shared post saved during the job", { savedAt: T0 + 30, scope: "shared" }, "shared"],
    ["a private post from before the job, not cited", { savedAt: T0 - 1 }, "local_only"],
    ["an older private post cited by another form of its link", { savedAt: T0 - 1, link: (url) => `${url}?s=20` }, "local_only"],
    ["a shared post from before the job", { savedAt: T0 - 1, scope: "shared" }, "shared"],
    ["a private post from before the job, cited by its link", { savedAt: T0 - 1, link: (url) => url }, "local_only"],
  ])("scope with %s", (_name, { scope, savedAt, link }, expected) => {
    const contactId = person();
    const job = started(contactId);
    const post = seenPost(contactId, scope);
    db.update(interactions).set({ createdAt: savedAt }).where(eq(interactions.id, post.id)).run();
    const synthesis = runbookSynthesis(link ? { liveHooks: [liveHook({ url: link(post.url) })] } : {});
    expect(complete(job.id, synthesis)).toMatchObject({ outcome: "completed", runbook: { scope: expected } });
    const state = getContactRunbookState(contactId, "connect", { now: T0 + 61 });
    expect(state.runbook === null).toBe(expected === "local_only");
  });
});

describe("ending and releasing jobs", () => {
  it("fails or times out only an open job, and only past its deadline", () => {
    const job = started(person());
    expect(timeOutRunbookJob(job.id, DEADLINE - 1)).toBe(false);
    expect(listOverdueRunbookJobs(DEADLINE - 1)).toEqual([]);
    expect(listOverdueRunbookJobs(DEADLINE)).toMatchObject([{ id: job.id, overdue: true }]);
    expect(timeOutRunbookJob(job.id, DEADLINE)).toBe(true);
    const before = snapshot();
    expect(timeOutRunbookJob(job.id, DEADLINE + 1)).toBe(false);
    expect(failRunbookJob(job.id, { error: "late", errorCode: "agent_failed" })).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(listOverdueRunbookJobs(DEADLINE + 1)).toEqual([]);
  });

  it("failing a job fails its run with the same error", () => {
    const job = started(person());
    expect(failRunbookJob(job.id, { error: "no terminal", errorCode: "launch_failed", now: T0 + 1 })).toBe(true);
    expect(getRunbookJobById(job.id)).toMatchObject({ status: "failed", error: "no terminal", errorCode: "launch_failed" });
    expect(runOf(job)).toMatchObject({ status: "failed", errors: JSON.stringify(["no terminal"]) });
  });

  it("lists ended jobs that still hold something, however they ended, until released", () => {
    const launch = (id: string, n: number) =>
      recordRunbookJobLaunch(id, { dispatchState: "accepted", rtxThreadSlug: `t${n}`, rtxRuntimeSessionId: `cli-${n}`, now: T0 });
    const [ann, bob] = [person(), person("Bob")];
    const never = started(ann);
    failRunbookJob(never.id, { error: "x", errorCode: "launch_failed", now: T0 }); // held nothing

    const done = started(ann);
    launch(done.id, 1);
    expect(listUnreleasedRunbookJobs()).toEqual([]);
    complete(done.id);
    const timedOut = started(ann);
    launch(timedOut.id, 2);
    timeOutRunbookJob(timedOut.id, DEADLINE);
    const merged = started(bob);
    launch(merged.id, 3);
    mergeContacts({ primaryContactId: ann, secondaryContactIds: [bob] });

    const listed = listUnreleasedRunbookJobs();
    expect(new Set(listed.map((job) => job.id))).toEqual(new Set([done.id, timedOut.id, merged.id]));
    for (const job of listed) {
      expect(markRunbookJobReleased(job)).toBe(true);
      expect(markRunbookJobReleased(job)).toBe(false);
    }
    expect(listUnreleasedRunbookJobs()).toEqual([]);
  });

  it("an open job can't be marked released, nor one whose session arrived after the release", () => {
    const job = started(person());
    expect(markRunbookJobReleased(job)).toBe(false);
    recordRunbookJobLaunch(job.id, { dispatchState: "dispatching", rtxThreadSlug: "t", now: T0 });
    failRunbookJob(job.id, { error: "x", errorCode: "agent_failed", now: T0 });
    const beforeSession = getRunbookJobById(job.id)!;
    recordRunbookJobLaunch(job.id, { dispatchState: "accepted", rtxRuntimeSessionId: "cli-9", now: T0 + 1 });
    expect(markRunbookJobReleased(beforeSession)).toBe(false);
    expect(markRunbookJobReleased(getRunbookJobById(job.id)!)).toBe(true);
    // And a session recorded after the mark puts it back on the list.
    recordRunbookJobLaunch(job.id, { dispatchState: "accepted", rtxRuntimeSessionId: "cli-10", now: T0 + 2 });
    expect(listUnreleasedRunbookJobs().map((row) => row.id)).toEqual([job.id]);
  });
});

describe("contact merge and delete", () => {
  function activeRunbook(contactId: string, goal: RelationshipGoal, headline: string) {
    const result = complete(started(contactId, { goal }).id, runbookSynthesis({ headline }));
    if (result.outcome !== "completed") throw new Error(result.outcome);
    return result.runbook.id;
  }

  it("both sides active: the survivor's runbook stays per goal, and the other becomes its history", () => {
    const [survivor, secondary] = [person(), person("Ann B")];
    const kept = activeRunbook(survivor, "connect", "Survivor");
    const history = activeRunbook(secondary, "connect", "Secondary old");
    const beaten = activeRunbook(secondary, "connect", "Secondary");
    const onlyTheirs = activeRunbook(secondary, "partnership", "Only theirs");

    const result = mergeContacts({ primaryContactId: survivor, secondaryContactIds: [secondary] });

    expect(result.moved.contactRunbooks).toBe(3);
    const rows = db.select().from(contactRunbooks).all();
    expect(rows.every((row) => row.contactId === survivor)).toBe(true);
    expect(Object.fromEntries(rows.map((row) => [row.id, row.status]))).toEqual({
      [kept]: "active",
      [history]: "superseded",
      [beaten]: "superseded",
      [onlyTheirs]: "active",
    });
    expect(rows.find((row) => row.id === beaten)?.supersededAt).not.toBeNull();
    // It was researched for the other record, so it reads as stale on this one.
    expect(getContactRunbookState(survivor, "partnership", { now: T0 + 61 })).toMatchObject({
      freshness: "stale",
      reasons: ["evidence_changed"],
      runbookId: onlyTheirs,
    });
  });

  it("an open job on each side: the survivor's goes on and completes, the secondary's ends", () => {
    const [survivor, secondary] = [person(), person("Ann B")];
    const survivorJob = started(survivor);
    const secondaryJob = started(secondary, { maxOpenJobs: 2 });

    mergeContacts({ primaryContactId: survivor, secondaryContactIds: [secondary] });

    expect(getRunbookJobById(secondaryJob.id)).toMatchObject({
      contactId: secondary,
      status: "superseded",
      errorCode: "contact_merged",
    });
    expect(runOf(secondaryJob).status).toBe("failed");
    expect(getRunbookJobById(survivorJob.id)).toMatchObject({ contactId: survivor, status: "queued" });
    expect(runOf(survivorJob).status).toBe("running");
    expect(complete(survivorJob.id).outcome).toBe("completed");
    expect(complete(secondaryJob.id)).toMatchObject({ outcome: "refused", reason: "contact_merged" });
  });

  it("only the secondary has an open job: it still ends, and the survivor can start its own", () => {
    const [survivor, secondary] = [person(), person("Ann B")];
    const job = started(secondary);
    mergeContacts({ primaryContactId: survivor, secondaryContactIds: [secondary] });
    expect(getRunbookJobById(job.id)?.status).toBe("superseded");
    expect(start(survivor).outcome).toBe("started");
  });

  it("deleting a contact removes its runbooks and jobs, and ends the open job's run", () => {
    const [ann, bob] = [person(), person("Bob")];
    activeRunbook(ann, "connect", "Ann's");
    activeRunbook(bob, "connect", "Bob's");
    const open = started(ann);
    expect(deleteContact(ann)).toBe(true);
    expect(db.select().from(contactRunbooks).all().map((row) => row.contactId)).toEqual([bob]);
    expect(db.select().from(runbookJobs).all().map((row) => row.contactId)).toEqual([bob]);
    expect(runOf(open).status).toBe("failed");
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });

  it.each(["pending", "paused"] as const)("deleting a contact ends a %s run too, and leaves a finished one alone", (status) => {
    const contactId = person();
    const done = complete(started(contactId).id);
    const open = started(contactId);
    db.update(workflowRuns).set({ status }).where(eq(workflowRuns.id, open.workflowRunId)).run();
    deleteContact(contactId);
    expect(runOf(open).status).toBe("failed");
    expect(done.outcome === "completed" && runOf(done.job).status).toBe("completed");
  });

  it("the test reset clears both tables", () => {
    activeRunbook(person(), "connect", "x");
    resetCoreTables();
    expect(snapshot()).toEqual({ jobs: [], runbooks: [], runs: [] });
  });
});

type ChildResult = { outcome: string; jobId: string | null };

/** Starts the same job from `count` processes, released together once all have loaded. */
async function raceStarts(contactId: string, count: number): Promise<ChildResult[]> {
  const root = process.cwd();
  const children = Array.from({ length: count }, () => {
    const child = spawn(
      process.execPath,
      [
        join(root, "node_modules/vite-node/vite-node.mjs"),
        "--config",
        "vitest.config.ts",
        "src/test/start-runbook-job-child.ts",
        contactId,
      ],
      { cwd: root, env: process.env, stdio: ["pipe", "pipe", "pipe"] },
    );
    let output = "";
    let markReady = () => {};
    const ready = new Promise<void>((resolve) => (markReady = resolve));
    const done = new Promise<ChildResult>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes("READY")) markReady();
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("error", reject);
      child.on("close", () => {
        const line = output.split("\n").find((entry) => entry.startsWith("RESULT "));
        if (line) resolve(JSON.parse(line.slice("RESULT ".length)) as ChildResult);
        else reject(new Error(`child printed no result: ${output}`));
      });
    });
    return { child, ready, done };
  });
  try {
    await Promise.race([
      Promise.all(children.map(({ ready }) => ready)),
      // A child that dies before it is ready rejects here instead of hanging the test.
      Promise.all(children.map(({ done }) => done)),
    ]);
    for (const { child } of children) child.stdin.write("go\n");
    return await Promise.all(children.map(({ done }) => done));
  } finally {
    for (const { child } of children) child.kill();
  }
}
