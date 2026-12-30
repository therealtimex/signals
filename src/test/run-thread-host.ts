import { vi } from "vitest";

export type FakeSession = {
  id?: string;
  pending?: string | null;
  queued?: string[];
  background?: boolean;
  typed?: boolean;
  stateUnknown?: boolean;
  /** RealTimeX doesn't say whether somebody typed at the terminal. */
  noEvidence?: boolean;
  /** RealTimeX's id for this start of the terminal, and the end of the last turn it saw end. */
  attemptId?: string;
  lastTurnCompleteAtMs?: number;
  /** `running` unless given. The list of open sessions leaves out one that is closed or ended with an error. */
  status?: string;
  /** Only RealTimeX's history has it, with the last status that was stored. The list of open sessions leaves it out. */
  history?: boolean;
  /** RealTimeX names another thread for it than the one that was asked for. */
  namedThread?: string;
  /** The card of the session that it continues; its own unless given. */
  activityCardId?: string;
  lineageKey?: string;
  ptySessionId?: string;
};

export type RunThreadHost = ReturnType<typeof createRunThreadHost>;

const withoutPrefix = (id: string) => id.replace(/^cli-agent:/, "");
const idIn = (threadSlug: string, session: FakeSession) => session.id ?? `cli-agent:${threadSlug}`;
const cardIn = (threadSlug: string, session: FakeSession) =>
  session.activityCardId ?? `terminal-card:${idIn(threadSlug, session)}`;

/** Threads and the session of each, behind the calls a start makes. */
export function createRunThreadHost() {
  const state = {
    threads: new Map<string, string>(),
    sessions: new Map<string, FakeSession>(),
    /** Further sessions of a thread, such as one that continues a closed one. */
    others: new Map<string, FakeSession[]>(),
    sent: [] as Array<{ threadSlug: string; body: Record<string, unknown> }>,
    asked: [] as string[],
    renamed: [] as string[],
    /** `hang` never answers, whatever the signal says. */
    listing: "ok" as "ok" | "fails" | "hang",
    /** The first call of a start, before it has a thread. */
    workspace: "ok" as "ok" | "unreachable" | "refused" | "fails" | "times out" | "hang",
    /** A start made that first call. */
    reachedWorkspace: false,
    /** A message into a thread. "refused": it didn't arrive. "hang": it did, and nobody answers. */
    sending: "ok" as "ok" | "refused" | "hang",
    /** What the call that makes a thread answers. Except for "refused", the thread is there then. */
    creation: "ok" as "ok" | "unreachable" | "refused" | "fails" | "times out",
    /** Ending a session. "unconfirmed": it ends, and the answer says it failed. "hang": no answer until the caller gives up. */
    ending: "ok" as "ok" | "unconfirmed" | "hang",
    /** Lets an end that hangs fail, so that a test can go on. */
    giveUpEnding: () => {},
    ended: [] as Array<{ id: string; body: Record<string, unknown> }>,
    /** What this version of RealTimeX says that it can do. */
    capabilities: {} as Record<string, unknown>,
    whileListing: null as null | (() => void),
    whileEnding: null as null | (() => void),
    whileSending: null as null | (() => void),
    /** The calls that can't take longer than their time limit. */
    limited: [] as string[],
  };
  let created = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const answer = (how: "ok" | "unreachable" | "refused" | "fails" | "times out", body: unknown) => {
    if (how === "unreachable") throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    if (how === "refused") throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    if (how === "times out") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    return how === "fails" ? json({ error: "Not now" }, 503) : json(body);
  };
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const slug = decodeURIComponent(url.pathname.split("/").at(-1)!);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url.pathname === "/api/health") return json({ app: "signals", status: "ok" });
    if (init?.signal) state.limited.push(url.pathname);
    if (url.pathname === "/cli/get-workspace/signals") {
      const { whileSending } = state;
      state.whileSending = null;
      whileSending?.();
      state.reachedWorkspace = true;
      if (state.workspace === "hang") return new Promise<Response>(() => {});
      return answer(state.workspace, { workspace: { slug: "signals" } });
    }
    if (url.pathname === "/cli/create-thread/signals") {
      if (state.creation === "refused") return answer("refused", {});
      const thread = { slug: `thread-${++created}`, name: String(body.name) };
      // A real host takes a moment, so a second start can get in between.
      await new Promise((resolve) => setTimeout(resolve, 5));
      state.threads.set(thread.slug, thread.name);
      return answer(state.creation, { thread });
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
      state.whileListing?.();
      const stored = [state.sessions.get(threadSlug) ?? [], state.others.get(threadSlug) ?? []].flat();
      const isOpen = (session: FakeSession) => !session.history && !["closed", "error"].includes(session.status ?? "");
      // RealTimeX leaves a closed session out when exactly one open session continues its card.
      const continuing = (closed: FakeSession) => stored.filter((session) =>
        isOpen(session) && cardIn(threadSlug, session) === cardIn(threadSlug, closed)).length;
      const listed = stored.filter((session) => isOpen(session)
        || (url.searchParams.get("includeClosed") !== "false" && continuing(session) !== 1));
      const sessions = listed.map((session) => ({
              id: idIn(threadSlug, session),
              sessionId: idIn(threadSlug, session),
              latestSessionId: idIn(threadSlug, session),
              activityCardId: cardIn(threadSlug, session),
              ...(session.lineageKey ? { lineageKey: session.lineageKey } : {}),
              ptySessionId: session.ptySessionId ?? withoutPrefix(idIn(threadSlug, session)),
              status: session.status ?? "running",
              workspaceSlug: "signals",
              threadSlug: session.namedThread ?? threadSlug,
              ...(session.stateUnknown
                ? {}
                : {
                    chatLinkedTurnStateKnown: true,
                    chatLinkedPendingTurn: session.pending ? { id: session.pending, state: "capturing" } : null,
                    chatLinkedQueuedTurns: (session.queued ?? []).map((id) => ({ id, state: "queued" })),
                  }),
              chatLinkedBackgroundActivity: session.background ? { status: "running" } : null,
              ...(session.attemptId ? { startup: { attemptId: session.attemptId } } : {}),
              ...(session.noEvidence
                ? {}
                : {
                    turnEvidence: {
                      untrackedInput: session.typed === true,
                      lastTurnCompleteAtMs: session.lastTurnCompleteAtMs ?? null,
                    },
                  }),
            }));
      // Grouped as the host does it.
      return json({
        success: true,
        capabilities: state.capabilities,
        workspaces: sessions.length
          ? [{ workspaceSlug: "signals", totalCount: 1, threads: [{ threadSlug, totalCount: 1, sessions }] }]
          : [],
      });
    }
    if (url.pathname.startsWith("/cli/send-message/signals/")) {
      if (state.sending === "refused") return answer("refused", {});
      state.sent.push({ threadSlug: slug, body });
      if (state.sending === "hang") return new Promise<Response>(() => {});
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
        descriptor: {
          id: idIn(slug, session),
          metadata: {
            activityCardId: cardIn(slug, session),
            ...(session.lineageKey ? { lineageKey: session.lineageKey } : {}),
          },
        },
      });
    }
    if (url.pathname.startsWith("/cli/terminate-terminal-session/")) {
      state.ended.push({ id: slug, body });
      state.whileEnding?.();
      if (state.ending === "hang") {
        return new Promise<Response>((_resolve, reject) => {
          state.giveUpEnding = () => reject(new DOMException("The operation was aborted", "AbortError"));
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        });
      }
      const known = [
        ...state.sessions,
        ...[...state.others].flatMap(([threadSlug, others]) => others.map((session) => [threadSlug, session] as const)),
      ];
      for (const [threadSlug, session] of known) {
        if (idIn(threadSlug, session) !== slug) continue;
        // As RealTimeX does it: with a guard it ends no session whose turn is running.
        if (body.guard && session.pending) return json({ success: false, code: "TERMINAL_SESSION_BUSY" }, 409);
        session.status = "closed";
        session.pending = null;
      }
      return state.ending === "ok" ? json({ success: true }) : json({ success: false, error: "relay" }, 503);
    }
    if (url.pathname.endsWith("/open-launcher")) return json({ success: true });
    return json({ error: `Unexpected request: ${url}` }, 500);
  }) as unknown as typeof fetch;
  return { state, fetchImpl };
}
