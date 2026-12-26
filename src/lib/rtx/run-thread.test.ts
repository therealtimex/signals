import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { db } from "@/lib/db/client";
import { workflowRuns } from "@/lib/db/schema";
import { createContact } from "@/lib/db/queries/contacts";
import { claimTemplateThreadSlug, createTemplate, getTemplate } from "@/lib/db/queries/workflow-templates";
import {
  createWorkflowRun,
  getWorkflowRun,
  listFurtherTemplateThreads,
  updateWorkflowRun,
} from "@/lib/db/queries/workflows";
import { buildRunThreadName, takeRunThread } from "@/lib/rtx/run-thread";
import { readRunThreadRecord, RUN_THREAD_CONFIG_KEY } from "@/lib/rtx/run-thread-record";
import {
  readWorkflowTerminalLifecycle,
  writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, seedDispatchFixture } from "@/test/dispatch-goal-fixture";

const personality = vi.hoisted(() => ({ dependencies: {} as Record<string, unknown> }));

// Both have their own tests; here a goal's tactic only has to start.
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
vi.mock("@/lib/personality/status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/personality/status")>();
  return {
    ...actual,
    getPersonalityBindingView: (dependencies: PersonalityStatusDependencies = {}) =>
      actual.getPersonalityBindingView({ ...dependencies, ...personality.dependencies }),
  };
});

const MINUTE = 60_000;

type Session = {
  id?: string;
  pending?: string | null;
  queued?: string[];
  background?: boolean;
  typed?: boolean;
  stateUnknown?: boolean;
  /** RealTimeX doesn't say whether somebody typed at the terminal. */
  noEvidence?: boolean;
};

/** Threads and their one session each, behind the calls a start makes. */
function createHost() {
  const state = {
    threads: new Map<string, string>(),
    sessions: new Map<string, Session>(),
    sent: [] as Array<{ threadSlug: string; body: Record<string, unknown> }>,
    asked: [] as string[],
    renamed: [] as string[],
    /** `hang` never answers, whatever the signal says. */
    listing: "ok" as "ok" | "fails" | "hang",
  };
  let created = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const slug = decodeURIComponent(url.pathname.split("/").at(-1)!);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url.pathname === "/api/health") return json({ app: "signals", status: "ok" });
    if (url.pathname === "/cli/get-workspace/signals") return json({ workspace: { slug: "signals" } });
    if (url.pathname === "/cli/create-thread/signals") {
      const thread = { slug: `thread-${++created}`, name: String(body.name) };
      // A real host takes a moment, so a second start can get in between.
      await new Promise((resolve) => setTimeout(resolve, 5));
      state.threads.set(thread.slug, thread.name);
      return json({ thread });
    }
    if (url.pathname.startsWith("/cli/get-thread/")) {
      return state.threads.has(slug) ? json({ thread: { slug, name: state.threads.get(slug) } }) : json({}, 404);
    }
    if (url.pathname.startsWith("/cli/rename-thread/")) {
      state.renamed.push(slug);
      state.threads.set(slug, String(body.name));
      return json({ success: true });
    }
    if (url.pathname === "/cli/list-terminal-sessions") {
      const threadSlug = url.searchParams.get("threadSlug")!;
      state.asked.push(threadSlug);
      if (state.listing === "hang") return new Promise<Response>(() => {});
      if (state.listing === "fails") return json({ success: false, error: "relay" }, 503);
      const session = state.sessions.get(threadSlug);
      const sessions = session
          ? [{
              id: session.id ?? `cli-agent:${threadSlug}`,
              status: "running",
              workspaceSlug: "signals",
              threadSlug,
              ...(session.stateUnknown
                ? {}
                : {
                    chatLinkedTurnStateKnown: true,
                    chatLinkedPendingTurn: session.pending ? { id: session.pending, state: "capturing" } : null,
                    chatLinkedQueuedTurns: (session.queued ?? []).map((id) => ({ id, state: "queued" })),
                  }),
              chatLinkedBackgroundActivity: session.background ? { status: "running" } : null,
              ...(session.noEvidence ? {} : { turnEvidence: { untrackedInput: session.typed === true } }),
            }]
          : [];
      // Grouped as the host does it.
      return json({
        success: true,
        workspaces: sessions.length
          ? [{ workspaceSlug: "signals", totalCount: 1, threads: [{ threadSlug, totalCount: 1, sessions }] }]
          : [],
      });
    }
    if (url.pathname.startsWith("/cli/send-message/signals/")) {
      state.sent.push({ threadSlug: slug, body });
      // RealTimeX writes an app's message into the terminal at once, also while a turn runs. It then
      // names only the newest turn, and marks the terminal as held (source `overlap-turn`).
      const session = state.sessions.get(slug) ?? {};
      state.sessions.set(slug, {
        ...session,
        pending: `turn-${state.sent.length}`,
        typed: session.typed || Boolean(session.pending),
      });
      return json({
        success: true,
        terminalDispatchAccepted: true,
        descriptor: { id: session.id ?? `cli-agent:${slug}` },
      });
    }
    if (url.pathname.endsWith("/open-launcher")) return json({ success: true });
    return json({ error: `Unexpected request: ${url}` }, 500);
  }) as unknown as typeof fetch;
  return { state, fetchImpl };
}

describe("the thread a run gets (#556)", () => {
  let storageDir = "";
  let env: NodeJS.ProcessEnv;
  let host: ReturnType<typeof createHost>;
  let templateId = "";

  beforeEach(() => {
    resetCoreTables();
    storageDir = mkdtempSync(join(tmpdir(), "signals-run-thread-"));
    env = {
      ...process.env,
      RTX_APP_ID: "test-app-id",
      RTX_API_BASE_URL: "http://127.0.0.1:3001",
      STORAGE_DIR: storageDir,
    };
    host = createHost();
    templateId = newTemplate("Prospect Finder");
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(storageDir, { recursive: true, force: true });
  });

  const newTemplate = (name: string) =>
    createTemplate({ name, templateType: "prospecting", status: "active", config: "{}", isSystem: 0 }).id;

  async function start(options: { freshThread?: boolean; template?: string; config?: Record<string, unknown> } = {}) {
    const result = await runTemplateViaRtx(
      {
        templateId: options.template ?? templateId,
        signalsBaseUrl: "http://127.0.0.1:3099",
        freshThread: options.freshThread,
        config: options.config,
      },
      env,
      host.fetchImpl,
    );
    if (!result.success) throw new Error(result.error);
    return { id: result.workflowRunId, threadSlug: result.threadSlug, resolution: result.threadResolution };
  }

  /** Moves the hand-off of a run back, as if it had been sent earlier. */
  function age(runId: string, ms: number) {
    const run = getWorkflowRun(runId)!;
    const lifecycle = readWorkflowTerminalLifecycle(run.config)!;
    lifecycle.dispatch.startedAt -= ms;
    lifecycle.dispatch.settledAt! -= ms;
    updateWorkflowRun(runId, { config: writeWorkflowTerminalLifecycle(run.config, lifecycle) });
  }

  /** The agent has ended its turn without finishing the run: it asked a person something. */
  async function startAndLeaveOpen() {
    const run = await start();
    age(run.id, 10 * MINUTE);
    host.state.sessions.set(run.threadSlug, { pending: null });
    return run;
  }

  const finish = (runId: string) => updateWorkflowRun(runId, { status: "completed" });

  it("reuses the template's thread after a finished run, without asking RealTimeX who works there", async () => {
    const first = await start();
    finish(first.id);
    host.state.sessions.set(first.threadSlug, { pending: null });
    const second = await start();

    expect(second).toMatchObject({ threadSlug: first.threadSlug, resolution: "reused" });
    expect(host.state.asked).toEqual([]);
    expect([...host.state.threads.values()]).toEqual(["Prospect Finder"]);
  });

  it("keeps templates apart", async () => {
    const other = newTemplate("Prospect Finder (copy)");
    const first = await start();
    const second = await start({ template: other });
    expect(second.threadSlug).not.toBe(first.threadSlug);
  });

  it("gives a run to the agent that still works on another one", async () => {
    const first = await start();
    age(first.id, 10 * MINUTE);
    const second = await start();

    expect(second).toMatchObject({ threadSlug: first.threadSlug, resolution: "reused" });
    expect(host.state.asked).toEqual([first.threadSlug]);
    expect(host.state.threads.size).toBe(1);
    expect(readRunThreadRecord(getWorkflowRun(second.id)!.config)?.number).toBe(1);
    expect(host.state.sent.map(({ body }) => body.admission)).toEqual([undefined, undefined]);
  });

  it("joins the thread after two runs shared a turn, because idle can't be known then", async () => {
    const first = await start();
    age(first.id, 10 * MINUTE);
    const second = await start();
    age(second.id, 10 * MINUTE);
    // The turn ends with a question; the mark on the terminal stays.
    const session = host.state.sessions.get(first.threadSlug)!;
    expect(session.typed).toBe(true);
    host.state.sessions.set(first.threadSlug, { ...session, pending: null });

    expect(await start()).toMatchObject({ threadSlug: first.threadSlug, resolution: "reused" });
    expect(host.state.threads.size).toBe(1);
  });

  it("counts a run that was just sent as at work, even if its session looks idle", async () => {
    const first = await start();
    host.state.sessions.set(first.threadSlug, { pending: null });
    const second = await start();
    expect(second.threadSlug).toBe(first.threadSlug);
    expect(host.state.asked).toEqual([]);
  });

  it("gives a run the second thread while the first one waits for a person, and uses it again", async () => {
    const waiting = await startAndLeaveOpen();
    const second = await start();
    expect(second.threadSlug).not.toBe(waiting.threadSlug);
    expect(second.resolution).toBe("created");
    expect(host.state.threads.get(second.threadSlug)).toBe("Prospect Finder — second conversation");
    // The template's own thread stays what it was.
    expect(getTemplate(templateId)?.rtxThreadSlug).toBe(waiting.threadSlug);

    finish(second.id);
    host.state.sessions.set(second.threadSlug, { pending: null });
    const third = await start();
    expect(third).toMatchObject({ threadSlug: second.threadSlug, resolution: "reused" });
    expect(host.state.threads.size).toBe(2);
  });

  it("opens a third thread when both wait, and goes back to the lowest free one", async () => {
    const one = await startAndLeaveOpen();
    const two = await startAndLeaveOpen();
    const three = await start();
    expect(new Set([one.threadSlug, two.threadSlug, three.threadSlug]).size).toBe(3);
    expect(host.state.threads.get(three.threadSlug)).toBe("Prospect Finder — third conversation");

    finish(three.id);
    finish(one.id);
    expect((await start()).threadSlug).toBe(one.threadSlug);
  });

  it("joins the agent that works in the second thread, although the first is free", async () => {
    const one = await startAndLeaveOpen();
    const two = await start();
    age(two.id, 10 * MINUTE);
    finish(one.id);
    expect((await start()).threadSlug).toBe(two.threadSlug);
  });

  it("stays with the run in the second thread while its state is unclear, although the first is free", async () => {
    const one = await startAndLeaveOpen();
    const two = await startAndLeaveOpen();
    finish(one.id);
    host.state.sessions.set(two.threadSlug, { stateUnknown: true });
    expect((await start()).threadSlug).toBe(two.threadSlug);
  });

  it("prefers a working agent to a thread whose state is unclear", async () => {
    const one = await startAndLeaveOpen();
    const two = await start();
    age(two.id, 10 * MINUTE);
    host.state.sessions.set(one.threadSlug, { stateUnknown: true });
    expect((await start()).threadSlug).toBe(two.threadSlug);
  });

  it.each([
    ["RealTimeX fails", () => void (host.state.listing = "fails")],
    ["the session's turns aren't known", (slug: string) => void host.state.sessions.set(slug, { stateUnknown: true })],
    ["somebody typed at the terminal", (slug: string) => void host.state.sessions.set(slug, { typed: true })],
    ["RealTimeX doesn't say whether somebody typed", (slug: string) => void host.state.sessions.set(slug, { noEvidence: true })],
  ])("stays in the thread when %s: idle has to be known", async (_name, arrange) => {
    const first = await startAndLeaveOpen();
    arrange(first.threadSlug);
    expect((await start()).threadSlug).toBe(first.threadSlug);
  });

  it("takes work in the background for work", async () => {
    const first = await startAndLeaveOpen();
    host.state.sessions.set(first.threadSlug, { background: true });
    expect((await start()).threadSlug).toBe(first.threadSlug);
  });

  it("takes a message that isn't delivered yet for work", async () => {
    const first = await startAndLeaveOpen();
    host.state.sessions.set(first.threadSlug, { queued: ["turn-of-a-person"] });
    expect((await start()).threadSlug).toBe(first.threadSlug);
  });

  it("doesn't take a run whose hand-off was never confirmed for one that waits for a person", async () => {
    const first = await startAndLeaveOpen();
    const lifecycle = readWorkflowTerminalLifecycle(getWorkflowRun(first.id)!.config)!;
    lifecycle.dispatch.state = "uncertain";
    updateWorkflowRun(first.id, {
      config: writeWorkflowTerminalLifecycle(getWorkflowRun(first.id)!.config, lifecycle),
    });
    expect((await start()).threadSlug).toBe(first.threadSlug);
  });

  it.each([
    ["its hand-off", "rtxRuntimeSessionId"],
    ["only its session", "rtxTerminalLifecycle"],
  ])("counts an unfinished run from before threads were recorded, known by %s", async (_name, missing) => {
    const first = await startAndLeaveOpen();
    updateWorkflowRun(first.id, { startedAt: Math.floor(Date.now() / 1000) - 600 });
    const config = JSON.parse(getWorkflowRun(first.id)!.config!);
    delete config[RUN_THREAD_CONFIG_KEY];
    delete config[missing];
    updateWorkflowRun(first.id, { config: JSON.stringify(config) });
    expect((await start()).threadSlug).not.toBe(first.threadSlug);
  });

  it("leaves the runs and threads of another workspace out", async () => {
    const first = await startAndLeaveOpen();
    const second = await start();
    for (const id of [first.id, second.id]) {
      const config = JSON.parse(getWorkflowRun(id)!.config!);
      config.rtxWorkspaceSlug = "other";
      config.rtxTerminalLifecycle.dispatch.routing.workspaceSlug = "other";
      updateWorkflowRun(id, { config: JSON.stringify(config) });
    }
    expect(listFurtherTemplateThreads(templateId, "signals").size).toBe(0);
    expect(listFurtherTemplateThreads(templateId, "other").get(2)).toBe(second.threadSlug);
    expect((await start()).threadSlug).toBe(first.threadSlug);
  });

  it("gives each call that finds or makes a thread thirty seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await start();
    const create = vi.mocked(host.fetchImpl).mock.calls.find(([url]) => String(url).includes("/create-thread/"))!;
    expect(timeout.mock.results.map(({ value }) => value)).toContain(create[1]?.signal);
    expect(timeout).toHaveBeenCalledWith(30_000);
    timeout.mockRestore();
  });

  it("asks once and gives up after five seconds, in the template's thread", async () => {
    const first = await startAndLeaveOpen();
    host.state.listing = "hang";
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      if (ms === 5_000) setTimeout(() => controller.abort(), 20);
      return controller.signal;
    });
    expect((await start()).threadSlug).toBe(first.threadSlug);
    expect(host.state.asked).toEqual([first.threadSlug]);
    timeout.mockRestore();
  });

  it("replaces a thread whose agent is gone instead of waiting for it", async () => {
    const first = await startAndLeaveOpen();
    host.state.sessions.delete(first.threadSlug);
    const next = await start();
    expect(next.resolution).toBe("replaced");
    expect(getTemplate(templateId)?.rtxThreadSlug).toBe(next.threadSlug);
    expect(host.state.threads.get(next.threadSlug)).toBe("Prospect Finder");
    expect(host.state.asked).toEqual([first.threadSlug]);
  });

  it("stays in a thread where RealTimeX started the agent again and it works", async () => {
    const first = await startAndLeaveOpen();
    host.state.sessions.set(first.threadSlug, { id: "cli-agent:new", pending: "turn-of-a-person" });
    expect(await start()).toMatchObject({ threadSlug: first.threadSlug, resolution: "reused" });
    expect(host.state.threads.size).toBe(1);
  });

  describe("the second thread has the checks of the first", () => {
    it("is replaced when its agent is gone, and later runs find the new one", async () => {
      await startAndLeaveOpen();
      const two = await startAndLeaveOpen();
      host.state.sessions.delete(two.threadSlug);
      const next = await start();
      expect(next.resolution).toBe("replaced");
      expect(host.state.threads.get(next.threadSlug)).toBe("Prospect Finder — second conversation");

      finish(next.id);
      expect((await start()).threadSlug).toBe(next.threadSlug);
    });

    it("is made again when it was deleted", async () => {
      await startAndLeaveOpen();
      const two = await start();
      finish(two.id);
      host.state.threads.delete(two.threadSlug);
      const next = await start();
      expect(next.resolution).toBe("recreated");
      expect(host.state.threads.get(next.threadSlug)).toBe("Prospect Finder — second conversation");
    });

    it("follows a new name of the template", async () => {
      await startAndLeaveOpen();
      const two = await start();
      finish(two.id);
      host.state.threads.set(two.threadSlug, "Prospect Finder, before — second conversation");
      expect((await start()).threadSlug).toBe(two.threadSlug);
      expect(host.state.threads.get(two.threadSlug)).toBe("Prospect Finder — second conversation");
    });
  });

  describe("a run that nobody finishes", () => {
    it("stops counting when its time is over", async () => {
      const first = await startAndLeaveOpen();
      age(first.id, 4 * 60 * MINUTE);
      expect((await start()).threadSlug).toBe(first.threadSlug);
    });

    it("counts for ten minutes while it is prepared, and no longer if Signals stopped", async () => {
      claimTemplateThreadSlug(templateId, null, "thread-own");
      host.state.threads.set("thread-own", "Prospect Finder");
      const prepared = (claimedAt: number) =>
        createWorkflowRun({
          templateId,
          workflowType: "search",
          status: "running",
          config: JSON.stringify({
            rtxWorkspaceSlug: "signals",
            rtxThreadSlug: "thread-second",
            [RUN_THREAD_CONFIG_KEY]: { number: 2, claimedAt },
          }),
        });
      host.state.threads.set("thread-second", "Prospect Finder — second conversation");
      const stopped = prepared(Date.now() - 11 * MINUTE);
      expect((await start()).threadSlug).toBe("thread-own");
      db.delete(workflowRuns).where(eq(workflowRuns.id, stopped.id)).run();
      db.update(workflowRuns).set({ status: "completed" }).run();

      prepared(Date.now() - MINUTE);
      expect((await start()).threadSlug).toBe("thread-second");
    });
  });

  describe("two starts at the same moment", () => {
    it("make one thread", async () => {
      const [one, two] = await Promise.all([start(), start()]);
      expect(one.threadSlug).toBe(two.threadSlug);
      expect(host.state.threads.size).toBe(1);
    });

    it("don't both take the second thread as free", async () => {
      const waiting = await startAndLeaveOpen();
      const [one, two] = await Promise.all([start(), start()]);
      expect(one.threadSlug).not.toBe(waiting.threadSlug);
      expect(two.threadSlug).toBe(one.threadSlug);
      expect(host.state.threads.size).toBe(2);
    });

    it("don't wait for a start of another template", async () => {
      const other = newTemplate("Contact Finder");
      const answer = vi.mocked(host.fetchImpl).getMockImplementation()!;
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      vi.mocked(host.fetchImpl).mockImplementation(async (input, init) => {
        if (String(init?.body ?? "").includes("Prospect Finder") && String(input).includes("/create-thread/")) {
          await held;
        }
        return answer(input, init);
      });
      const slow = start();
      const first = await Promise.race([
        start({ template: other }).then(() => "the other template"),
        new Promise((resolve) => setTimeout(resolve, 1_000, "nobody")),
      ]);
      release();
      await slow;
      expect(first).toBe("the other template");
    });

    it("go on when the start before them fails", async () => {
      const create = vi.mocked(host.fetchImpl).getMockImplementation()!;
      let failed = false;
      vi.mocked(host.fetchImpl).mockImplementation(async (input, init) => {
        if (!failed && String(input).includes("/cli/create-thread/")) {
          failed = true;
          return new Response(JSON.stringify({ error: "no" }), { status: 500 });
        }
        return create(input, init);
      });
      const results = await Promise.allSettled([start(), start()]);
      expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
    });
  });

  it("gives a deliberate new conversation its own thread each time, named after what it is for", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 26, 14, 5) });
    const shared = await start();
    const separate = await start({ freshThread: true, config: { targetContactIds: ["a", "b", "b"] } });
    const another = await start({ freshThread: true });
    expect(separate.resolution).toBe("fresh");
    expect(new Set([shared.threadSlug, separate.threadSlug, another.threadSlug]).size).toBe(3);
    expect(host.state.threads.get(separate.threadSlug)).toBe("Prospect Finder: 2 contacts, 26 Dec 14:05");
    expect(host.state.threads.get(another.threadSlug)).toBe("Prospect Finder: 26 Dec 14:05");
    expect(getTemplate(templateId)?.rtxThreadSlug).toBe(shared.threadSlug);
    expect(host.state.renamed).toEqual([]);
  });

  it("ignores a thread record that a caller sends", async () => {
    const forged = { [RUN_THREAD_CONFIG_KEY]: { number: 2, claimedAt: Date.now() * 2 } };
    const separate = await start({ freshThread: true, config: forged });
    expect(readRunThreadRecord(getWorkflowRun(separate.id)!.config)).toBeNull();
    const run = await start({ config: forged });
    expect(readRunThreadRecord(getWorkflowRun(run.id)!.config)?.number).toBe(1);
  });

  describe("the first message says what the run is about and links to its page", () => {
    const scopeAndPage = () =>
      String(host.state.sent.at(-1)!.body.message).split("\n").filter((line) => /^(Scope|Run page):/.test(line));
    const pageOf = (runId: string) => `Run page: http://127.0.0.1:3099/dashboard/workflows/${runId}`;
    /** The names and ids of contacts are for the run page only. */
    const expectNoneOf = (words: string[]) => {
      const shown = [...host.state.threads.values(), ...host.state.sent.map(({ body }) => String(body.message))];
      for (const word of words) expect(shown.join("\n")).not.toContain(word);
    };

    beforeEach(() => {
      vi.stubGlobal("fetch", host.fetchImpl);
      const values = {
        RTX_APP_ID: "test-app-id",
        RTX_API_BASE_URL: "http://127.0.0.1:3001",
        STORAGE_DIR: storageDir,
        PORT: "3099",
      };
      for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it("for start_workflow with targetContactIds", async () => {
      const contacts = [createContact({ name: "Zyxwv One" }), createContact({ name: "Zyxwv Two" })];
      const result = (await invokeAgentTool("start_workflow", {
        templateId,
        targetContactIds: contacts.map(({ id }) => id),
        freshThread: true,
      })) as { runId: string };
      expect(scopeAndPage()).toEqual(["Scope: 2 contacts", pageOf(result.runId)]);
      expect([...host.state.threads.values()]).toEqual([expect.stringMatching(/^Prospect Finder: 2 contacts, /)]);
      expectNoneOf(["Zyxwv", ...contacts.map(({ id }) => id)]);
    });

    it("for the tactic of a goal", async () => {
      personality.dependencies = (
        await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified" })
      ).personality;
      const contact = createDispatchContact("Zyxwv Lee");
      const result = (await invokeAgentTool("dispatch_goal_tactic", {
        contactId: contact.id,
        goal: "follow_back",
      })) as { workflowRunId: string; rtxDispatched: boolean };
      expect(result.rtxDispatched).toBe(true);
      expect(scopeAndPage()).toEqual(["Scope: 1 contact", pageOf(result.workflowRunId)]);
      expectNoneOf(["Zyxwv", contact.id]);
    });

    it("without a scope when there is nothing to say", async () => {
      const run = await start();
      expect(scopeAndPage()).toEqual([pageOf(run.id)]);
    });
  });

  it("stores the thread with the run before the next start may choose", async () => {
    const run = createWorkflowRun({ workflowType: "search", templateId, status: "running", config: "{}" });
    const thread = await takeRunThread(
      { template: getTemplate(templateId)!, workspaceSlug: "signals", threadName: "Prospect Finder", runId: run.id },
      env,
      host.fetchImpl,
    );
    const { config } = getWorkflowRun(run.id)!;
    expect(readRunThreadRecord(config)).toEqual(thread.record);
    expect(JSON.parse(config!)).toMatchObject({ rtxWorkspaceSlug: "signals", rtxThreadSlug: thread.threadSlug });
  });

  it("tells the agent to name its run and to ask when an answer fits several", async () => {
    const run = await start();
    const path = String(host.state.sent[0].body.message).match(/^File: @(.+)$/m)![1];
    const brief = readFileSync(path, "utf8");
    expect(brief).toContain(`Name run ${run.id} in every question`);
    expect(brief).toContain("this brief can reach you while you still work on one of them");
    expect(brief).not.toContain(RUN_THREAD_CONFIG_KEY);
  });

  it("counts each of two runs at the same moment", async () => {
    await Promise.all([start(), start()]);
    expect(getTemplate(templateId)?.totalRuns).toBe(2);
  });
});

it.each([
  [1, "Prospect Finder"],
  [2, "Prospect Finder — second conversation"],
  [5, "Prospect Finder — fifth conversation"],
  [6, "Prospect Finder — conversation 6"],
])("names thread %i so that a person can tell it apart", (number, name) => {
  expect(buildRunThreadName("Prospect Finder", number)).toBe(name);
});
