import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A RealTimeX host for runbook research tests: threads and terminal sessions in memory, behind the
 * same HTTP calls Signals makes. Any other call fails the test, so a browser call can't pass unseen.
 *
 * It follows the real host where the tests depend on it: a guarded terminate is refused while the
 * session is busy or its turn state is unknown, a turn keeps the `channelTurnId` it was sent with as
 * its id, and the session list is grouped by workspace and thread.
 */

export type FakeSession = {
  id: string;
  threadSlug: string;
  busy: boolean;
  /** The running turn's id. */
  turnId?: string;
  /** When the running turn was written to the terminal. */
  dispatchedAt?: string;
  /** Ids of the turns waiting behind the running one. */
  queued?: string[];
  /** The host doesn't know what the session is doing, and reports no turns at all. */
  stateUnknown?: boolean;
  /** Work an agent left running after its turn. */
  background?: boolean;
  /** Text typed at the terminal itself, which makes no turn. The session can look idle. */
  typed?: boolean;
};

export type FakeHostOptions = {
  /**
   * What `send-message` does. `uncertain` starts the session but answers that the outcome is unknown;
   * `lost` answers the same and starts nothing.
   */
  send?: "accepted" | "uncertain" | "lost" | "refused" | "forbidden" | "hang";
  /** Runs after the session starts and before `send-message` answers: a fast agent. */
  onDispatch?: (message: string, session: FakeSession) => void | Promise<void>;
};

/** Slugs are unique across hosts, as on a real one: Signals serializes sends to one thread. */
let threadCount = 0;

export type FakeRtxHost = ReturnType<typeof createFakeRtxHost>;

export function createFakeRtxHost(options: FakeHostOptions = {}) {
  const state = {
    send: options.send ?? "accepted",
    /** Every call answers 503 while true. */
    down: false,
    /** Every call waits until its signal aborts while true. */
    hung: false,
    /** Lists sessions as if this were gone: the real host's 404 and its code. */
    deleted: null as "THREAD" | "WORKSPACE" | null,
    sessions: [] as FakeSession[],
    threads: [] as Array<{ slug: string; name: string }>,
    messages: [] as Array<{ threadSlug: string; message: string }>,
    calls: [] as string[],
    terminated: [] as string[],
  };

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  let reportWaiting = () => {};
  /** Resolves when the first call starts to wait for an answer that doesn't come. */
  const waiting = new Promise<void>((resolve) => (reportWaiting = resolve));
  const hang = (init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      reportWaiting();
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    state.calls.push(`${init?.method ?? "GET"} ${path}`);
    if (state.hung) return hang(init);
    if (state.down) return json({ error: "desktop is not running" }, 503);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (path === "/cli/get-workspace/signals") return json({ workspace: { slug: "signals" } });

    if (path === "/cli/create-thread/signals") {
      const thread = { slug: `runbook-thread-${++threadCount}`, name: String(body.name) };
      state.threads.push(thread);
      return json({ thread });
    }

    if (path.startsWith("/cli/send-message/signals/")) {
      const threadSlug = decodeURIComponent(path.split("/").at(-1)!);
      const message = String(body.message);
      state.messages.push({ threadSlug, message });
      if (state.send === "refused") {
        return json({ success: false, code: "TERMINAL_DISPATCH_REQUIRED", error: "no agent" }, 409);
      }
      if (state.send === "forbidden") {
        return json({ success: false, code: "PERMISSION_REQUIRED", error: "not granted" }, 403);
      }
      if (state.send === "hang") return hang(init);
      if (state.send !== "lost") {
        const session: FakeSession = {
          id: `cli-agent:${threadSlug}`,
          threadSlug,
          busy: true,
          turnId: body.channelTurnId as string | undefined,
          dispatchedAt: new Date().toISOString(),
        };
        state.sessions.push(session);
        await options.onDispatch?.(message, session);
      }
      if (state.send === "accepted") {
        return json({
          success: true,
          terminalDispatchAccepted: true,
          workspaceSlug: "signals",
          threadSlug,
          descriptor: { id: `cli-agent:${threadSlug}`, metadata: { canonicalAgent: "claude" } },
        });
      }
      return json(
        { success: false, code: "SEND_MESSAGE_OUTCOME_UNKNOWN", status: "delivery_unknown", error: "not confirmed" },
        409,
      );
    }

    if (path === "/cli/list-terminal-sessions") {
      if (state.deleted) return json({ success: false, code: `${state.deleted}_NOT_FOUND`, error: "does not exist" }, 404);
      const wanted = url.searchParams.get("threadSlug");
      return json({
        success: true,
        capabilities: { guardedTermination: 1 },
        workspaces: [
          {
            workspaceSlug: "signals",
            threads: [...new Set(state.sessions.map((session) => session.threadSlug))]
              .filter((threadSlug) => !wanted || threadSlug === wanted)
              .map((threadSlug) => ({
                threadSlug,
                sessions: state.sessions
                  .filter((session) => session.threadSlug === threadSlug)
                  .map((session) => ({
                    id: session.id,
                    status: "running",
                    workspaceSlug: "signals",
                    threadSlug,
                    ...(session.stateUnknown
                      ? {}
                      : {
                          chatLinkedTurnStateKnown: true,
                          chatLinkedPendingTurn: session.busy
                            ? { id: session.turnId, state: "capturing", dispatchedAt: session.dispatchedAt }
                            : null,
                          chatLinkedQueuedTurns: (session.queued ?? []).map((id) => ({ id, state: "queued" })),
                        }),
                    chatLinkedBackgroundActivity: session.background ? { status: "running" } : null,
                    turnEvidence: { untrackedInput: session.typed === true },
                  })),
              })),
          },
        ],
      });
    }

    if (path.startsWith("/cli/terminate-terminal-session/")) {
      const id = decodeURIComponent(path.split("/").at(-1)!);
      const session = state.sessions.find((candidate) => candidate.id === id);
      if (!session) return json({ success: false, code: "SESSION_NOT_FOUND", error: "not found" }, 404);
      if (body.guard && session.stateUnknown) {
        return json({ success: false, code: "TERMINAL_SESSION_STATE_UNKNOWN", error: "unknown" }, 409);
      }
      if (body.guard && (session.busy || session.background)) {
        return json({ success: false, code: "TERMINAL_SESSION_BUSY", error: "busy" }, 409);
      }
      state.sessions = state.sessions.filter((candidate) => candidate !== session);
      state.terminated.push(id);
      return json({ success: true });
    }

    throw new Error(`Unexpected RealTimeX call: ${init?.method ?? "GET"} ${url.pathname}`);
  }) as typeof fetch;

  const env = {
    RTX_APP_ID: "signals-test",
    RTX_API_BASE_URL: "http://127.0.0.1:39001",
    STORAGE_DIR: mkdtempSync(join(tmpdir(), "signals-runbook-host-")),
  };

  return {
    state,
    env,
    fetchImpl,
    waiting,
    /** The brief the agent was pointed at. */
    briefPath(message: string): string {
      return message.match(/^File: @(.+)$/m)![1];
    },
  };
}
