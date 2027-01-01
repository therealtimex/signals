import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as stopRun } from "@/app/api/workflows/[id]/stop/route";
import { POST as runRoute } from "@/app/api/workflows/templates/[id]/run/route";
import {
  WAITING_RUN_MESSAGE,
  runTemplateViaRtx,
  type RunTemplateViaRtxInput,
} from "@/lib/agents/run-template-via-rtx";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { archiveContact, createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { ensureBrowserConnection } from "@/lib/db/queries/platform-targets";
import { getTaskById } from "@/lib/db/queries/tasks";
import { claimWaitingRun, putWaitingRunBack, returnInterruptedSends } from "@/lib/db/queries/waiting-runs";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import {
  createWorkflowRun,
  getWorkflowRun,
  listActiveContactWebResearchRuns,
  updateWorkflowRun,
} from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import { acquireSessionLease, releaseSessionLease } from "@/lib/leases/session-lease";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { settleAfterStop } from "@/lib/rtx/interrupted-runs";
import { isWaitingRun, readWaitingRunRecord, withoutWaitingStart } from "@/lib/rtx/waiting-run-record";
import { WAITED_TOO_LONG, cancelWaitingRun, sendWaitingRuns } from "@/lib/rtx/waiting-runs";
import { cleanUpAfterRun } from "@/lib/rtx/workflow-terminal-reconciler";
import {
  initWorkflowTerminalCleanupReconciler,
  runWorkflowTerminalMaintenancePass,
  stopWorkflowTerminalCleanupReconciler,
} from "@/lib/rtx/workflow-terminal-reconciler-runner";
import {
  readWorkflowTerminalLifecycle,
  writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, seedDispatchFixture } from "@/test/dispatch-goal-fixture";
import { createRunThreadHost, type RunThreadHost } from "@/test/run-thread-host";

const personality = vi.hoisted(() => ({ dependencies: {} as Record<string, unknown> }));

vi.mock("@/lib/workflows/contact-nurture-browser-preflight", () => ({
  verifyContactNurtureBrowserTarget: async () => ({
    ok: true,
    target: {
      sessionName: "signals-publish",
      platform: "linkedin",
      targetId: "target-signed-in",
      verifiedHandle: "/in/session-owner",
      verifiedAt: 1_800_000_000,
    },
  }),
}));
/** Writing the brief is a step that comes after the run has its thread. */
const brief = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock("@/lib/rtx/workspace-brief-files", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rtx/workspace-brief-files")>();
  return {
    ...actual,
    writeRtxWorkspaceBriefFile: async (...args: Parameters<typeof actual.writeRtxWorkspaceBriefFile>) => {
      if (brief.error) throw brief.error;
      return actual.writeRtxWorkspaceBriefFile(...args);
    },
  };
});
vi.mock("@/lib/personality/status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/personality/status")>();
  return {
    ...actual,
    getPersonalityBindingView: (dependencies: PersonalityStatusDependencies = {}) =>
      actual.getPersonalityBindingView({ ...dependencies, ...personality.dependencies }),
  };
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("runs that wait in Signals (#556)", () => {
  let storageDir = "";
  let env: NodeJS.ProcessEnv;
  let host: RunThreadHost;
  let templateId = "";

  beforeEach(() => {
    resetCoreTables();
    storageDir = mkdtempSync(join(tmpdir(), "signals-waiting-runs-"));
    const values = {
      RTX_APP_ID: "test-app-id",
      RTX_API_BASE_URL: "http://127.0.0.1:3001",
      STORAGE_DIR: storageDir,
      PORT: "3099",
    };
    env = { ...process.env, ...values };
    host = createRunThreadHost();
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
    vi.stubGlobal("fetch", host.fetchImpl);
    templateId = createTemplate({
      name: "Prospect Finder", templateType: "prospecting", status: "active", config: "{}", isSystem: 0,
    }).id;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(storageDir, { recursive: true, force: true });
  });

  async function start(input: Partial<RunTemplateViaRtxInput> = {}) {
    const result = await runTemplateViaRtx({ templateId, ...input }, env, host.fetchImpl);
    if (!result.success) throw new Error(result.error);
    return { id: result.workflowRunId, threadSlug: result.threadSlug ?? "" };
  }

  const pass = () => sendWaitingRuns({ env, fetchImpl: host.fetchImpl });
  const read = (id: string) => getWorkflowRun(id)!;
  const finish = (id: string) => updateWorkflowRun(id, { status: "completed" });
  const idle = (threadSlug: string) => void host.state.sessions.set(threadSlug, { pending: null });
  /** From now on the clock is ahead, so everything until here is as old as that. */
  const later = (ms: number) => {
    const now = Date.now() + ms;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  };
  const lastBrief = () =>
    readFileSync(String(host.state.sent.at(-1)!.body.message).match(/^File: @(.+)$/m)![1], "utf8");

  it("sends the oldest run once the agent is done, with everything it was started with", async () => {
    const first = await start();
    const second = await start({ systemPrompt: "Look for bakers.", config: { targetContactIds: ["a", "b"] } });
    const third = await start();
    expect(await pass()).toEqual({ sent: [], failed: [], cancelled: [] });
    expect(host.state.sent).toHaveLength(1);

    finish(first.id);
    idle(first.threadSlug);
    expect(await pass()).toEqual({ sent: [second.id], failed: [], cancelled: [] });
    expect(host.state.sent).toHaveLength(2);
    expect(host.state.sent[1].threadSlug).toBe(first.threadSlug);
    expect(String(host.state.sent[1].body.message)).toContain("Scope: 2 contacts");
    expect(lastBrief()).toContain("Look for bakers.");
    expect(lastBrief()).not.toContain("_waiting");
    expect(read(second.id)).toMatchObject({ status: "running", startedAt: expect.any(Number) });

    // The next one is now behind that one.
    await pass();
    expect(readWaitingRunRecord(read(third.id).config)?.behindRunId).toBe(second.id);
    expect(host.state.sent).toHaveLength(2);
  });

  it("asks RealTimeX nothing while no run waits", async () => {
    await start();
    vi.mocked(host.fetchImpl).mockClear();
    await pass();
    expect(host.fetchImpl).not.toHaveBeenCalled();
  });

  it("asks once per thread in a pass, also when it then sends", async () => {
    const first = await start();
    await start();
    finish(first.id);
    idle(first.threadSlug);
    host.state.asked.length = 0;
    expect((await pass()).sent).toHaveLength(1);
    expect(host.state.asked).toEqual([first.threadSlug]);
  });

  it("never sends a pending run without a waiting record", async () => {
    const followOn = createWorkflowRun({
      templateId, workflowType: "search", status: "pending", trigger: "template",
      config: JSON.stringify({ parentWorkflowId: "parent" }),
    });
    const before = read(followOn.id);
    expect(await pass()).toEqual({ sent: [], failed: [], cancelled: [] });
    expect(returnInterruptedSends()).toEqual([]);
    expect(cancelWaitingRun(followOn.id)).toBe(false);
    expect(read(followOn.id)).toEqual(before);
    expect(host.fetchImpl).not.toHaveBeenCalled();
  });

  it("leaves a waiting run as it is when its start is repeated", async () => {
    const first = await start();
    const waiting = await start();
    finish(first.id);
    idle(first.threadSlug);
    const before = read(waiting.id);
    expect((await start({ existingRunId: waiting.id })).threadSlug).toBe("");
    expect(read(waiting.id)).toEqual(before);
    expect(host.state.sent).toHaveLength(1);
  });

  describe("every wait has an end", () => {
    it("sends a run into the thread when idle can't be known, after the signs of the run ahead have stopped", async () => {
      const first = await start();
      const second = await start();
      host.state.sessions.set(first.threadSlug, { stateUnknown: true });
      later(14 * MINUTE);
      expect((await pass()).sent).toEqual([]);
      // A sign of the run ahead: the time counts from here.
      updateWorkflowRun(first.id, { processedItems: 1 });
      later(14 * MINUTE);
      expect((await pass()).sent).toEqual([]);

      later(2 * MINUTE);
      expect((await pass()).sent).toEqual([second.id]);
      expect(host.state.sent.at(-1)?.threadSlug).toBe(first.threadSlug);
      expect(readWaitingRunRecord(read(second.id).config)?.sentUnsure).toBe(true);
    });

    // RealTimeX takes the mark of typed text back only for Claude Code. With another agent it stays until
    // its terminal is closed, so this can happen at every later start in that conversation.
    it("does the same for each next run of an agent that keeps the mark of typed text", async () => {
      let ahead = await start();
      for (let round = 0; round < 2; round += 1) {
        const next = await start();
        host.state.sessions.set(ahead.threadSlug, { pending: null, typed: true });
        expect((await pass()).sent).toEqual([]);
        later(16 * MINUTE);
        expect((await pass()).sent).toEqual([next.id]);
        ahead = { id: next.id, threadSlug: ahead.threadSlug };
      }
    });

    it("counts from the start of waiting when the run ahead has been silent for longer", async () => {
      const first = await start();
      host.state.sessions.set(first.threadSlug, { stateUnknown: true });
      later(20 * MINUTE);
      const second = await start();
      expect(isWaitingRun(read(second.id))).toBe(true);
      later(14 * MINUTE);
      expect((await pass()).sent).toEqual([]);
      later(2 * MINUTE);
      expect((await pass()).sent).toEqual([second.id]);
    });

    it("takes the next conversation when something without a run of ours works on in the thread", async () => {
      const first = await start();
      const second = await start();
      finish(first.id);
      later(14 * MINUTE);
      expect((await pass()).sent).toEqual([]);
      later(2 * MINUTE);
      expect((await pass()).sent).toEqual([second.id]);
      expect(host.state.sent.at(-1)?.threadSlug).not.toBe(first.threadSlug);
      expect([...host.state.threads.values()]).toContain("Prospect Finder — second conversation");
      expect(readWaitingRunRecord(read(second.id).config)?.sentUnsure).toBeUndefined();
    });

    describe.each([
      ["whose turn state RealTimeX doesn't know", { stateUnknown: true }],
      ["with typed text", { pending: null, typed: true }],
      ["that was carried over a restart", { pending: null, attemptId: "pty#adopted:1" }],
    ])("behind an agent %s, after its run has ended", (_case, session) => {
      it("a run that waits, and a new one, wait until 15 minutes after the last sign", async () => {
        const first = await start();
        const second = await start();
        finish(first.id);
        host.state.sessions.set(first.threadSlug, session);
        expect((await pass()).sent).toEqual([]);
        later(16 * MINUTE);
        expect((await pass()).sent).toEqual([second.id]);
        expect(host.state.sent.at(-1)?.threadSlug).toBe(first.threadSlug);
        expect(readWaitingRunRecord(read(second.id).config)?.sentUnsure).toBe(true);
      });

      it("the 15 minutes begin with the last sign, also for a run that began to wait later", async () => {
        const first = await start();
        finish(first.id);
        host.state.sessions.set(first.threadSlug, session);
        later(10 * MINUTE);
        const second = await start();
        expect((await pass()).sent).toEqual([]);
        later(6 * MINUTE);
        expect((await pass()).sent).toEqual([second.id]);
      });

      it("a new start waits right after the end, and not an hour later", async () => {
        const first = await start();
        finish(first.id);
        host.state.sessions.set(first.threadSlug, session);
        const second = await start();
        expect(isWaitingRun(read(second.id))).toBe(true);
        cancelWaitingRun(second.id);
        later(HOUR);
        const third = await start();
        expect(third.threadSlug).toBe(first.threadSlug);
      });
    });

    it("waits without an answer right after the end of a run, too", async () => {
      const first = await start();
      finish(first.id);
      host.state.listing = "fails";
      expect(isWaitingRun(read((await start()).id))).toBe(true);
    });

    it("goes on waiting without an answer, and is cancelled after a day", async () => {
      const first = await start();
      const second = await start();
      finish(first.id);
      host.state.listing = "fails";
      later(23 * HOUR);
      expect(await pass()).toEqual({ sent: [], failed: [], cancelled: [] });
      expect(isWaitingRun(read(second.id))).toBe(true);

      later(2 * HOUR);
      expect(await pass()).toEqual({ sent: [], failed: [], cancelled: [second.id] });
      expect(read(second.id)).toMatchObject({ status: "cancelled", errors: JSON.stringify([WAITED_TOO_LONG]) });
    });
  });

  describe("a run is sent once", () => {
    it("by two passes at the same moment", async () => {
      const first = await start();
      const second = await start();
      finish(first.id);
      idle(first.threadSlug);
      const results = await Promise.all([pass(), pass()]);
      expect(results.flatMap(({ sent }) => sent)).toEqual([second.id]);
      expect(host.state.sent).toHaveLength(2);
    });

    it("by two copies of the module, as in the built server", async () => {
      const first = await start();
      const second = await start();
      finish(first.id);
      idle(first.threadSlug);
      vi.resetModules();
      const copy = await import("@/lib/rtx/waiting-runs");
      expect(copy.sendWaitingRuns).not.toBe(sendWaitingRuns);
      const results = await Promise.all([pass(), copy.sendWaitingRuns({ env, fetchImpl: host.fetchImpl })]);
      expect(results.flatMap(({ sent }) => sent)).toEqual([second.id]);
      expect(host.state.sent).toHaveLength(2);
    });

    it("or cancelled, never both", async () => {
      const first = await start();
      const second = await start();
      finish(first.id);
      idle(first.threadSlug);
      const passing = pass();
      const cancelled = cancelWaitingRun(second.id);
      const { sent } = await passing;
      expect([cancelled, sent.length === 1].filter(Boolean)).toHaveLength(1);
    });
  });

  describe("after Signals stopped in the middle", () => {
    it("a run without a hand-off waits again, since the same time", async () => {
      const first = await start();
      const second = await start();
      const { since } = readWaitingRunRecord(read(second.id).config)!;
      claimWaitingRun(second.id, "an earlier start of Signals");
      expect(returnInterruptedSends()).toEqual([second.id]);
      expect(isWaitingRun(read(second.id))).toBe(true);
      expect(readWaitingRunRecord(read(second.id).config)).toMatchObject({ since, behindRunId: first.id });
      expect(readWaitingRunRecord(read(second.id).config)).not.toHaveProperty("claimedAt");

      finish(first.id);
      idle(first.threadSlug);
      expect((await pass()).sent).toEqual([second.id]);
    });

    it("the first pass of a start puts it back, and sends it when it can", async () => {
      const first = await start();
      const second = await start();
      claimWaitingRun(second.id, "an earlier start of Signals");
      finish(first.id);
      idle(first.threadSlug);
      try {
        await initWorkflowTerminalCleanupReconciler();
      } finally {
        stopWorkflowTerminalCleanupReconciler();
      }
      expect(host.state.sent).toHaveLength(2);
      expect(read(second.id).status).toBe("running");
    });

    it("a run that this start is sending already stays with it", async () => {
      const first = await start();
      const second = await start();
      finish(first.id);
      idle(first.threadSlug);
      const putBack: string[][] = [];
      host.state.whileSending = () => putBack.push(returnInterruptedSends());
      expect((await pass()).sent).toEqual([second.id]);
      expect(putBack).toEqual([[]]);
      idle(first.threadSlug);
      later(20 * MINUTE);
      await pass();
      expect(host.state.sent).toHaveLength(2);
    });

    it("a run with a hand-off doesn't wait, even if its row says so", async () => {
      const first = await start();
      const second = await start();
      finish(first.id);
      idle(first.threadSlug);
      const { config: waitingConfig } = read(second.id);
      await pass();
      expect(putWaitingRunBack(second.id)).toBeNull();
      expect(read(second.id).status).toBe("running");
      const lifecycle = readWorkflowTerminalLifecycle(read(second.id).config)!;
      db.update(workflowRuns)
        .set({ status: "pending", config: writeWorkflowTerminalLifecycle(waitingConfig, lifecycle) })
        .where(eq(workflowRuns.id, second.id))
        .run();
      expect(isWaitingRun(read(second.id))).toBe(false);
      expect(cancelWaitingRun(second.id)).toBe(false);
      idle(first.threadSlug);
      later(20 * MINUTE);
      expect(await pass()).toEqual({ sent: [], failed: [], cancelled: [] });
      expect(host.state.sent).toHaveLength(2);
    });

    it("a run with a hand-off is never sent again", async () => {
      const first = await start();
      const second = await start();
      finish(first.id);
      idle(first.threadSlug);
      await pass();
      const before = read(second.id);
      expect(readWorkflowTerminalLifecycle(before.config)).not.toBeNull();
      expect(returnInterruptedSends()).toEqual([]);
      expect(read(second.id)).toEqual(before);
    });
  });

  it("ends a run with the reason when a check refuses it at the time it is sent", async () => {
    const first = await start();
    const second = await start();
    finish(first.id);
    idle(first.threadSlug);
    db.update(workflowRuns).set({ templateId }).where(eq(workflowRuns.id, second.id)).run();
    const answer = vi.mocked(host.fetchImpl).getMockImplementation()!;
    vi.mocked(host.fetchImpl).mockImplementation(async (input, init) =>
      String(input).includes("/cli/get-workspace/") ? new Response("{}", { status: 403 }) : answer(input, init));
    expect((await pass()).failed).toEqual([second.id]);
    expect(read(second.id).status).toBe("failed");
    expect(JSON.parse(read(second.id).errors!)[0]).toEqual(expect.any(String));
    expect(host.state.sent).toHaveLength(1);
  });

  it.each([
    ["archived", (id: string) => void archiveContact(id, "test")],
    ["merged into another contact", (id: string) =>
      void mergeContacts({
        primaryContactId: createContact({ name: "Kept Contact" }).id,
        secondaryContactIds: [id],
      })],
  ])("doesn't send a run whose contact was %s meanwhile", async (what, change) => {
    const contact = createContact({ name: "Example Contact" });
    const first = await start();
    const second = await start({ config: { contactId: contact.id } });
    change(contact.id);
    finish(first.id);
    idle(first.threadSlug);
    expect((await pass()).failed).toEqual([second.id]);
    expect(read(second.id).errors).toContain(`The contact was ${what} while the run waited`);
    expect(host.state.sent).toHaveLength(1);
  });

  it("isn't lost for the watchdog of web research while it waits", async () => {
    const research = (status: "pending" | "running", waiting: object) =>
      createWorkflowRun({
        templateId, workflowType: "enrich", status, trigger: "template",
        config: JSON.stringify({ contactWebResearch: { version: 1 }, ...waiting }),
      }).id;
    const record = { _waiting: { since: Date.now(), behindRunId: null, start: {} } };
    research("pending", record);
    const active = [research("pending", {}), research("running", record)];
    expect(listActiveContactWebResearchRuns().map(({ id }) => id).sort()).toEqual(active.sort());
  });

  it("names the run ahead of each run in the line", async () => {
    await start();
    const second = await start();
    const third = await start();
    const fourth = await start();
    cancelWaitingRun(third.id);
    await pass();
    expect(readWaitingRunRecord(read(fourth.id).config)?.behindRunId).toBe(second.id);
  });

  describe("when RealTimeX goes away before the run has a thread", () => {
    async function freeAgainWithOneWaiting() {
      const first = await start();
      const second = await start();
      finish(first.id);
      idle(first.threadSlug);
      return second.id;
    }

    it.each(["unreachable", "refused", "fails", "times out"] as const)("the run waits again, since the same time (%s)", async (how) => {
      const id = await freeAgainWithOneWaiting();
      const { since } = readWaitingRunRecord(read(id).config)!;
      host.state.workspace = how;
      expect(await pass()).toEqual({ sent: [], failed: [], cancelled: [] });
      expect(isWaitingRun(read(id))).toBe(true);
      expect(readWaitingRunRecord(read(id).config)?.since).toBe(since);

      host.state.workspace = "ok";
      expect((await pass()).sent).toEqual([id]);
    });

    /** Its conversation is gone in RealTimeX, so the run needs a new one. */
    async function oneWaitingWithoutConversation() {
      const id = await freeAgainWithOneWaiting();
      host.state.threads.clear();
      host.state.sessions.clear();
      return id;
    }

    it.each(["unreachable", "fails", "times out"] as const)("fails the run when the new conversation isn't confirmed (%s)", async (how) => {
      const id = await oneWaitingWithoutConversation();
      host.state.creation = how;
      const failed: string[] = [];
      for (let count = 0; count < 5; count += 1) {
        failed.push(...(await pass()).failed);
        later(MINUTE);
      }
      expect(failed).toEqual([id]);
      expect(host.state.threads.size).toBe(1);
      expect(read(id).status).toBe("failed");
      expect(JSON.parse(read(id).errors!)[0]).toContain("didn't confirm the new conversation");
      expect(host.state.sent).toHaveLength(1);
    });

    it("waits on when RealTimeX can't have got the call for a new conversation", async () => {
      const id = await oneWaitingWithoutConversation();
      host.state.creation = "refused";
      for (let count = 0; count < 5; count += 1) expect(await pass()).toEqual({ sent: [], failed: [], cancelled: [] });
      expect(isWaitingRun(read(id))).toBe(true);
      expect(host.state.threads.size).toBe(0);

      host.state.creation = "ok";
      expect((await pass()).sent).toEqual([id]);
      expect(host.state.threads.size).toBe(1);
    });

    it("fails the run when a step after that gives no answer", async () => {
      const id = await freeAgainWithOneWaiting();
      brief.error = new TypeError("fetch failed");
      try {
        expect((await pass()).failed).toEqual([id]);
      } finally {
        brief.error = null;
      }
      expect(read(id).status).toBe("failed");
      expect((await pass()).sent).toEqual([]);
      // It had its thread already, and that one gets the report of its end.
      expect(host.state.sent).toHaveLength(2);
      expect(host.state.sent[1].body).toMatchObject({
        skipTerminalDispatch: true, message: expect.stringContaining(`Run \`${id}\`: Failed. The reason is on the run page.`),
      });
    });

    it("a send that hangs doesn't hold up the pass, and isn't repeated", async () => {
      const id = await freeAgainWithOneWaiting();
      host.state.limited = [];
      host.state.workspace = "hang";
      const quick = () => sendWaitingRuns({ env, fetchImpl: host.fetchImpl, waitForSendMs: 20 });
      expect(await quick()).toEqual({ sent: [], failed: [], cancelled: [] });
      host.state.workspace = "ok";
      expect(await quick()).toEqual({ sent: [], failed: [], cancelled: [] });
      expect(read(id).status).toBe("running");
      expect(host.state.sent).toHaveLength(1);
      expect(host.state.limited).toContain("/cli/get-workspace/signals");
    });
  });

  describe("the end of a run", () => {
    it("sends the next run of its template, and asks about no other one", async () => {
      const first = await start();
      const second = await start();
      const other = createTemplate({
        name: "Bakery Finder", templateType: "prospecting", status: "active", config: "{}", isSystem: 0,
      }).id;
      const elsewhere = await start({ templateId: other });
      await start({ templateId: other });
      later(5 * MINUTE);
      finish(first.id);
      idle(first.threadSlug);
      host.state.asked = [];
      await cleanUpAfterRun({ runId: first.id, templateId, env, fetchImpl: host.fetchImpl });
      expect(read(second.id).status).toBe("running");
      expect(host.state.asked).not.toContain(elsewhere.threadSlug);
    });

    it("sends nothing after the clean-up of an orchestrator", async () => {
      const first = await start();
      const second = await start();
      later(5 * MINUTE);
      finish(first.id);
      idle(first.threadSlug);
      await cleanUpAfterRun({ runId: first.id, templateId: null, env, fetchImpl: host.fetchImpl });
      expect(isWaitingRun(read(second.id))).toBe(true);
    });
  });

  describe("after a hand-off that failed", () => {
    /** A run whose hand-off into this thread RealTimeX refused, as if it had been sent like the given one. */
    async function refusedIn(threadSlug: string, like: string) {
      const run = createWorkflowRun({ templateId, workflowType: "agent", status: "failed", startedAt: Math.floor(Date.now() / 1000) });
      const lifecycle = readWorkflowTerminalLifecycle(read(like).config)!;
      lifecycle.dispatch.state = "failed";
      const config = JSON.stringify({ rtxWorkspaceSlug: "signals", rtxThreadSlug: threadSlug });
      updateWorkflowRun(run.id, { config: writeWorkflowTerminalLifecycle(config, lifecycle) });
      return run;
    }

    it.each(["ok", "fails"] as const)(
      "a start that can't wait goes to the agent that works in the thread (RealTimeX's list: %s)",
      async (listing) => {
        const working = await start();
        await refusedIn(working.threadSlug, working.id);
        host.state.listing = listing;
        expect((await start({ cannotWait: true })).threadSlug).toBe(working.threadSlug);
        expect(host.state.threads.size).toBe(1);
      },
    );

    it("the next start takes a new thread at once, and asks nothing", async () => {
      const refused = await start();
      const lifecycle = readWorkflowTerminalLifecycle(read(refused.id).config)!;
      lifecycle.dispatch.state = "failed";
      updateWorkflowRun(refused.id, {
        status: "failed", config: writeWorkflowTerminalLifecycle(read(refused.id).config, lifecycle),
      });
      const next = await start();
      expect(next.threadSlug).toBe("thread-2");
      expect(host.state.asked).toEqual([]);
    });
  });

  describe("cancelling", () => {
    const stop = (id: string) =>
      stopRun(new Request("http://localhost/stop", { method: "POST" }), { params: Promise.resolve({ id }) });

    it("ends a waiting run, and the next one moves up", async () => {
      const first = await start();
      const second = await start();
      const third = await start();
      const response = await stop(second.id);
      expect([response.status, await response.json()]).toEqual([200, { status: "cancelled", workflowRunId: second.id }]);
      expect(read(second.id).status).toBe("cancelled");
      // Its page then names the run that is ahead now.
      await pass();
      expect(readWaitingRunRecord(read(third.id).config)?.behindRunId).toBe(first.id);
      finish(first.id);
      idle(first.threadSlug);
      expect((await pass()).sent).toEqual([third.id]);
    });

    it("says that a run which has waited was sent just now", async () => {
      const first = await start();
      const second = await start();
      finish(first.id);
      idle(first.threadSlug);
      await pass();
      const response = await stop(second.id);
      expect([response.status, (await response.json()).errorCode]).toEqual([409, "already_sent"]);
    });

    it("doesn't touch a run that an agent has", async () => {
      const first = await start();
      expect((await stop(first.id)).status).toBe(400);
      expect(read(first.id).status).toBe("running");
    });
  });

  it("shows the record without what the run was started with", async () => {
    await start();
    const second = await start({ systemPrompt: "Look for bakers." });
    const shown = withoutWaitingStart(read(second.id));
    expect(isWaitingRun(shown)).toBe(true);
    expect(shown.config).not.toContain("bakers");
  });

  describe("what a caller is told", () => {
    it("start_workflow answers that the run waits, and where nothing is known yet", async () => {
      const first = (await invokeAgentTool("start_workflow", { templateId })) as Record<string, unknown>;
      const second = (await invokeAgentTool("start_workflow", { templateId })) as Record<string, unknown>;
      expect(first).toMatchObject({ status: "running", threadSlug: "thread-1" });
      expect(first).not.toHaveProperty("waiting");
      expect(second).toEqual({
        runId: expect.any(String),
        status: "pending",
        workflowType: expect.any(String),
        message: WAITING_RUN_MESSAGE,
        waiting: { behindRunId: first.runId },
      });
    });

    it("the run route answers with the waiting run, without what it was started with", async () => {
      const post = async () => {
        const response = await runRoute(
          new NextRequest("http://127.0.0.1:3099/api/workflows/templates/x/run", {
            method: "POST",
            body: JSON.stringify({ systemPrompt: "Look for bakers." }),
          }),
          { params: Promise.resolve({ id: templateId }) },
        );
        return { status: response.status, body: await response.json() };
      };
      const first = await post();
      const second = await post();
      expect(first.body).not.toHaveProperty("waiting");
      expect(second).toMatchObject({
        status: 201,
        body: { threadSlug: null, threadPath: null, waiting: { behindRunId: first.body.workflowRunId } },
      });
      expect(JSON.stringify(second.body)).not.toContain("bakers");
    });
  });

  describe("the conversation that started a run", () => {
    const replyThread = { threadSlug: "caller" };
    const startFrom = (input: object = {}) =>
      invokeAgentTool("start_workflow", { templateId, replyThread, ...input }) as Promise<{ runId: string; threadSlug: string; replyThread?: object }>;
    const reports = () => host.state.sent.filter(({ body }) => String(body.message).includes("This is a report from Signals."))
      .map(({ threadSlug, body }) => [threadSlug, String(body.message).split("\n").find((line) => line.startsWith("Run "))]);
    beforeEach(() => void host.state.threads.set("caller", "Planning"));

    it("gets the report of a run that has waited, as well as the run's own one", async () => {
      const first = await startFrom();
      expect(first).toMatchObject({ threadSlug: "thread-1", replyThread: { reportGoesTo: "reply_thread" } });
      const second = await startFrom();
      expect(second).toMatchObject({ waiting: { behindRunId: first.runId }, replyThread: { reportGoesTo: "reply_thread" } });
      finish(first.runId);
      idle(first.threadSlug);
      expect((await pass()).sent).toEqual([second.runId]);
      expect(lastBrief()).not.toContain("caller");
      await invokeAgentTool("complete_workflow_run", { runId: second.runId, status: "completed" });
      const text = `Run \`${second.runId}\`: Completed.`;
      expect(reports()).toEqual([["thread-1", text], ["caller", text]]);
    });

    it("isn't used when RealTimeX doesn't find it, and the run starts all the same", async () => {
      const run = await startFrom({ replyThread: { threadSlug: "gone" } });
      expect(run).toMatchObject({ status: "running", replyThread: { reportGoesTo: "run_thread", ignored: "not_found" } });
      expect(read(run.runId).config).not.toContain("_replyThread");
      expect(await invokeAgentTool("start_workflow", { templateId, freshThread: true })).not.toHaveProperty("replyThread");
      for (const replyThread of [5, {}, { threadSlug: "" }]) {
        await expect(startFrom({ replyThread, freshThread: true })).resolves.toMatchObject({
          status: "running", replyThread: { reportGoesTo: "run_thread", ignored: "invalid" },
        });
      }
    });

    it("is told when a run is cancelled while it waits, by a person or after a day", async () => {
      await startFrom();
      const [second, third] = [await startFrom(), await startFrom()];
      expect(cancelWaitingRun(second.runId)).toBe(true);
      later(25 * HOUR);
      expect((await pass()).cancelled).toEqual([third.runId]);
      await vi.waitFor(() => expect(reports()).toEqual([second, third].map(({ runId }) =>
        ["caller", `Run \`${runId}\`: Cancelled. No agent got it.`])));
    });

    it("is told when a run fails that has waited, without the reason", async () => {
      const contact = createContact({ name: "Lee Probe" });
      const first = await startFrom();
      const second = await startFrom({ config: { targetContactId: contact.id } });
      archiveContact(contact.id, "test");
      finish(first.runId);
      idle(first.threadSlug);
      expect((await pass()).failed).toEqual([second.runId]);
      await vi.waitFor(() => expect(reports()).toEqual([
        ["caller", `Run \`${second.runId}\`: Failed. The reason is on the run page.`],
      ]));
    });

    describe("when nobody confirms that the agent got a run that had waited", () => {
      const failed = (runId: string) => `Run \`${runId}\`: Failed. The reason is on the run page.`;
      const complete = (runId: string, status = "completed") => invokeAgentTool("complete_workflow_run", { runId, status });
      async function sendWithout(confirmation: number) {
        const first = await startFrom();
        const { runId } = await startFrom();
        finish(first.runId);
        idle(first.threadSlug);
        const answer = vi.mocked(host.fetchImpl).getMockImplementation()!;
        vi.mocked(host.fetchImpl).mockImplementation(async (input, init) => {
          const taken = await answer(input, init);
          const isRun = String(input).includes("/cli/send-message/") && !String(init?.body).includes('"skipTerminalDispatch":true');
          return isRun ? new Response("{}", { status: confirmation }) : taken;
        });
        expect((await pass()).failed).toEqual([runId]);
        await vi.waitFor(() => expect(reports()).toEqual([["thread-1", failed(runId)], ["caller", failed(runId)]]));
        return runId;
      }

      it("gets one correction when the run is completed after all, and so does the run's own", async () => {
        const runId = await sendWithout(503);
        await complete(runId);
        await complete(runId);
        const text = `Run \`${runId}\`: Completed.`;
        expect(reports().slice(2)).toEqual([["thread-1", text], ["caller", text]]);
        expect(host.state.sent.slice(-2).map(({ body }) => String(body.message).split("\n").slice(0, 3))).toEqual(Array(2).fill([
          "**Prospect Finder: corrected report**",
          "This is a report from Signals. It asks for nothing.",
          "An earlier message about this run said that it had failed. Its agent has reported since, and this report replaces that message.",
        ]));
      });

      it("gets none while the run stays failed", async () => {
        const runId = await sendWithout(503);
        await complete(runId, "failed");
        expect(reports()).toHaveLength(2);
      });

      it("gets none for a run that RealTimeX certainly refused", async () => {
        const runId = await sendWithout(404);
        await complete(runId);
        expect(reports()).toHaveLength(2);
      });
    });

    it("is the only other one: a config can't name the run's own", async () => {
      const config = { rtxWorkspaceSlug: "other", rtxThreadSlug: "victim" };
      const first = await startFrom({ config });
      expect(JSON.parse(read(first.runId).config!)).toMatchObject({ rtxWorkspaceSlug: "signals", rtxThreadSlug: "thread-1" });
      const second = await startFrom({ config });
      const answer = vi.mocked(host.fetchImpl).getMockImplementation()!;
      vi.mocked(host.fetchImpl).mockImplementation(async (input, init) =>
        String(input).includes("/cli/get-workspace/") ? new Response("{}", { status: 403 }) : answer(input, init));
      finish(first.runId);
      idle(first.threadSlug);
      expect((await pass()).failed).toEqual([second.runId]);
      await vi.waitFor(() => expect(reports()).toHaveLength(1));
      expect(reports()[0]![0]).toBe("caller");
      expect(JSON.parse(read(second.runId).config!)).not.toHaveProperty("rtxThreadSlug");
      vi.stubEnv("RTX_APP_ID", "");
      const alone = await startFrom({ config: { ...config, _replyThread: { workspaceSlug: "other", threadSlug: "victim" } } });
      expect(read(alone.runId).config).not.toContain("victim");
    });
  });

  describe("the maintenance pass", () => {
    const steps = (order: string[], failing: string[] = []) =>
      Object.fromEntries(
        ["releaseLostDispatches", "releaseStaleRuns", "sweepRunbooks", "reconcileCleanups", "sendWaiting"].map((name) => [
          name,
          async () => {
            order.push(name);
            if (failing.includes(name)) throw new Error(`${name} failed`);
          },
        ]),
      );
    const stopLateBrowsers = (order: string[]) => async () => {
      order.push("stopLateBrowsers");
      return { stopped: [], failed: [], skipped: [] } as never;
    };

    it("sends waiting runs after the clean-up, and goes on when that fails", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const order: string[] = [];
      await runWorkflowTerminalMaintenancePass({
        ...steps(order, ["sendWaiting"]), stopLateBrowsers: stopLateBrowsers(order),
      });
      expect(order.slice(-3)).toEqual(["reconcileCleanups", "sendWaiting", "stopLateBrowsers"]);
      warn.mockRestore();
    });

    it("sends them also when the clean-up fails", async () => {
      const order: string[] = [];
      await expect(runWorkflowTerminalMaintenancePass({
        ...steps(order, ["reconcileCleanups"]), stopLateBrowsers: stopLateBrowsers(order),
      })).rejects.toThrow("reconcileCleanups failed");
      expect(order).toContain("sendWaiting");
    });
  });

  describe("the tactic of a goal", () => {
    async function dispatchBehindAnother(replyThread?: { threadSlug: string }) {
      personality.dependencies = (
        await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified" })
      ).personality;
      const dispatch = async (name: string) => {
        const contact = createDispatchContact(name);
        const answer = (await invokeAgentTool("dispatch_goal_tactic", {
          contactId: contact.id,
          goal: "follow_back",
          ...(replyThread ? { replyThread } : {}),
        })) as { workflowRunId: string; taskId: string; rtxDispatched: boolean; waiting?: { message: string } };
        return { contact, answer };
      };
      const ahead = await dispatch("Contact Ahead");
      const { contact, answer } = await dispatch("Contact Behind");
      const freeThread = () => {
        finish(ahead.answer.workflowRunId);
        idle(host.state.sent[0].threadSlug);
      };
      return { contact, answer, freeThread };
    }

    it("waits, keeps its goal, and doesn't store the prompt that Signals wrote", async () => {
      const { contact, answer, freeThread } = await dispatchBehindAnother();
      expect(answer).toMatchObject({ rtxDispatched: true, waiting: { message: expect.any(String) } });
      expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("in_progress");
      expect(readWaitingRunRecord(read(answer.workflowRunId).config)?.start).not.toHaveProperty("systemPrompt");

      updateContact(contact.id, { firstName: "Renamed", name: "Renamed Behind" });
      freeThread();
      expect((await pass()).sent).toEqual([answer.workflowRunId]);
      expect(lastBrief()).toContain('"name": "Renamed"');
    });

    it("keeps its goal and its task while the browser is in use (#948)", async () => {
      const { contact, answer, freeThread } = await dispatchBehindAnother();
      const connection = ensureBrowserConnection({ sessionName: "signals-publish" });
      const { leaseId } = acquireSessionLease(connection.id, { holder: "publish-job:1", intent: "publish", ttlSeconds: 600 });
      const task = getTaskById(answer.taskId);
      freeThread();
      expect(await pass()).toEqual({ sent: [], failed: [], cancelled: [] });
      expect(isWaitingRun(read(answer.workflowRunId))).toBe(true);
      expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("in_progress");
      expect(getTaskById(answer.taskId)).toEqual(task);
      releaseSessionLease(leaseId);
      expect((await pass()).sent).toEqual([answer.workflowRunId]);
    });

    it("gives the goal back and blocks the task when it is cancelled", async () => {
      const { contact, answer } = await dispatchBehindAnother();
      expect(cancelWaitingRun(answer.workflowRunId)).toBe(true);
      expect(getContactById(contact.id)?.relationshipGoalStatus ?? null).toBeNull();
      expect(getTaskById(answer.taskId)).toMatchObject({
        status: "blocked",
        description: expect.stringContaining("ended cancelled"),
      });
    });

    it("gives the goal back together with the end of a run that an earlier start didn't hand over (#850)", async () => {
      const { contact, answer } = await dispatchBehindAnother();
      const id = answer.workflowRunId;
      db.run(sql`UPDATE workflow_runs SET status = 'running',
        config = json_set(json_remove(config, '$._waiting'), '$._startedIn', 'an earlier start') WHERE id = ${id}`);
      db.run(sql`CREATE TEMP TRIGGER no_task_change BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'locked'); END`);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      settleAfterStop();
      db.run(sql`DROP TRIGGER no_task_change`);
      warn.mockRestore();
      expect(read(id).status).toBe("running");
      settleAfterStop();
      expect(read(id).status).toBe("failed");
      expect(getContactById(contact.id)?.relationshipGoalStatus ?? null).toBeNull();
      expect(getTaskById(answer.taskId)?.status).toBe("blocked");
    });

    const cancelAtWork = (id: string) => stopRun(
      new Request("http://localhost/stop", { method: "POST", body: JSON.stringify({ endAgentSession: true }) }),
      { params: Promise.resolve({ id }) },
    );

    it("gives the goal back and blocks the task when a person cancels it at work (#850)", async () => {
      const { contact, answer, freeThread } = await dispatchBehindAnother();
      freeThread();
      expect((await pass()).sent).toEqual([answer.workflowRunId]);
      const response = await cancelAtWork(answer.workflowRunId);
      expect(await response.json()).toMatchObject({ status: "cancelled", agent: "ended" });
      expect(getContactById(contact.id)?.relationshipGoalStatus ?? null).toBeNull();
      const task = getTaskById(answer.taskId);
      expect(task?.status).toBe("blocked");
      expect(task?.description).toContain("was cancelled after it was handed to an agent, so this tactic may have been carried out in part");
      expect(task?.description).not.toContain("was not carried out");
    });

    it.each(["waits", "is at work"])("cancels and gives the goal back together, or neither, for a run that %s", async (when) => {
      const { contact, answer, freeThread } = await dispatchBehindAnother();
      const isAtWork = when === "is at work";
      if (isAtWork) {
        freeThread();
        await pass();
      }
      const cancelIt = async () => isAtWork
        ? (await cancelAtWork(answer.workflowRunId)).ok
        : cancelWaitingRun(answer.workflowRunId);
      const { status } = read(answer.workflowRunId);
      db.run(sql`CREATE TEMP TRIGGER no_task_change BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'locked'); END`);
      try {
        await expect(cancelIt()).rejects.toThrow();
      } finally {
        db.run(sql`DROP TRIGGER no_task_change`);
      }
      expect(read(answer.workflowRunId).status).toBe(status);
      expect(isWaitingRun(read(answer.workflowRunId))).toBe(!isAtWork);
      expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("in_progress");
      expect(await cancelIt()).toBe(true);
    });

    it("blocks the task also when its contact was merged into another one", async () => {
      const { contact, answer, freeThread } = await dispatchBehindAnother();
      const kept = createContact({ name: "Contact Kept" });
      mergeContacts({ primaryContactId: kept.id, secondaryContactIds: [contact.id] });
      freeThread();
      expect((await pass()).failed).toEqual([answer.workflowRunId]);
      expect(getTaskById(answer.taskId)).toMatchObject({ status: "blocked", relatedContactId: kept.id });
    });

    it("keeps the thread for its report, and uses it when it is sent", async () => {
      host.state.threads.set("thread-of-the-caller", "Planning");
      const { answer, freeThread } = await dispatchBehindAnother({ threadSlug: "thread-of-the-caller" });
      expect(answer).toMatchObject({ waiting: {}, replyThread: { reportGoesTo: "reply_thread" } });
      freeThread();
      await pass();
      expect(JSON.parse(read(answer.workflowRunId).config!)._replyThread).toMatchObject({
        threadSlug: "thread-of-the-caller",
      });
    });

    it("checks the dispatch again, and gives the goal back when it is refused then", async () => {
      const { contact, answer, freeThread } = await dispatchBehindAnother();
      personality.dependencies = { probeCapability: async () => ({ state: "missing" }) };
      freeThread();
      expect((await pass()).failed).toEqual([answer.workflowRunId]);
      expect(read(answer.workflowRunId).status).toBe("failed");
      expect(getContactById(contact.id)?.relationshipGoalStatus ?? null).toBeNull();
      expect(getTaskById(answer.taskId)?.status).toBe("blocked");
      expect(host.state.sent).toHaveLength(1);
    });
  });
});
