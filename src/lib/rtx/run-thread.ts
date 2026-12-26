/**
 * Which thread a run of a template gets (#556).
 *
 * Runs of one template share its thread, and RealTimeX has one agent per thread. While that agent
 * works, RealTimeX hands it a new run at once, into the turn it is on; Signals can't make the run
 * wait. That is better than a second agent for the same work: runs of a template can use the
 * same browser session.
 *
 * But a run can be unfinished while its agent is idle: it may have asked a person something. A second
 * run in that thread would make the person's answer ambiguous, so it normally goes to the template's
 * second thread, and so on. A further thread is used again when a run needs one.
 *
 * RealTimeX marks a terminal as held when a message was written into a running turn, and for some
 * agents it never lifts the mark. So after two runs shared a turn, idle often can't be known.
 *
 * A question that the agent asks in a dialog of its terminal keeps its turn running. RealTimeX doesn't
 * say that a dialog is open, so this counts as work.
 */
import {
  listFurtherTemplateThreads,
  listUnfinishedTemplateAgentRuns,
  updateWorkflowRun,
  getWorkflowRun,
} from "@/lib/db/queries/workflows";
import { getTemplate } from "@/lib/db/queries/workflow-templates";
import type { WorkflowRun, WorkflowTemplate } from "@/lib/db/types";
import type { EnvLike } from "@/lib/rtx/env";
import {
  RUN_THREAD_CONFIG_KEY,
  readRunThreadRecord,
  type RunThreadRecord,
} from "@/lib/rtx/run-thread-record";
import {
  inspectTerminalRuntimeSessions,
  type TerminalRuntimeSessionInspection,
  type TerminalRuntimeSessionSnapshot,
} from "@/lib/rtx/runtime-sessions";
import {
  getOrCreateTemplateThread,
  replaceTemplateThread,
  type ResolveTemplateThreadResult,
  type ThreadPointer,
} from "@/lib/rtx/template-thread";
import {
  assessTemplateThreadLiveness,
  DISPATCHED_SESSION_LISTING_GRACE_MS,
  hasTerminalSessionWork,
  readRunSessionAliases,
  type TemplateThreadLiveness,
} from "@/lib/rtx/template-thread-liveness";
import { resolveWorkflowTerminalRunTimeoutMs } from "@/lib/rtx/workflow-run-watchdog-markers";
import {
  parseWorkflowRunConfig,
  readWorkflowRunThread,
  readWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";

/** All questions to RealTimeX about who works in a template's threads, together. */
export const THREAD_QUESTION_TIMEOUT_MS = 5_000;
/**
 * One call that finds, makes or renames a thread. A start normally needs three of them at most (find,
 * rename, replace), so with the questions above it holds up the next start of the template for up to
 * 95 seconds.
 */
const THREAD_CALL_TIMEOUT_MS = 30_000;
/**
 * How long a run counts as being prepared: it has its thread, and nothing was sent yet. Longer than
 * that, Signals was stopped meanwhile, and nobody will send it.
 */
export const PREPARING_LIMIT_MS = 10 * 60 * 1000;

export type RunThread = ResolveTemplateThreadResult & {
  record: RunThreadRecord;
  /** Set when the thread wasn't fit for a run (#572) and a new one took its place. */
  replaced?: { liveness: Extract<TemplateThreadLiveness, { alive: false }>; staleThreadSlug: string };
};

type Occupancy =
  /** No unfinished run whose agent is still there. */
  | "free"
  /** An agent works there, or is about to: a run was just sent, or is being prepared. */
  | "working"
  /** The agent is idle, but its run is unfinished: it may wait for a person. */
  | "waits_for_person"
  /** RealTimeX didn't answer, can't tell, or didn't confirm a hand-off there. */
  | "unknown";

type Inspect = (threadSlug: string) => Promise<TerminalRuntimeSessionInspection>;

/** Asks once per thread, and gives up on all questions together after the time above. */
function createInspect(workspaceSlug: string, env: EnvLike, fetchImpl: typeof fetch): Inspect {
  const asked = new Map<string, Promise<TerminalRuntimeSessionInspection>>();
  let signal: AbortSignal | null = null;
  return (threadSlug) => {
    let answer = asked.get(threadSlug);
    if (!answer) {
      const deadline = (signal ??= AbortSignal.timeout(THREAD_QUESTION_TIMEOUT_MS));
      const unanswered: TerminalRuntimeSessionInspection = {
        available: false,
        sessions: [],
        guardedTerminationVersion: null,
        unavailableReason: "request_failed",
        error: `RealTimeX did not list the thread's sessions within ${THREAD_QUESTION_TIMEOUT_MS} ms`,
      };
      answer = deadline.aborted
        ? Promise.resolve(unanswered)
        : Promise.race([
            inspectTerminalRuntimeSessions(
              { workspaceSlug, threadSlug, includeClosed: false },
              env,
              (url, init) => fetchImpl(url, { ...init, signal: deadline }),
            ),
            new Promise<TerminalRuntimeSessionInspection>((resolve) => {
              deadline.addEventListener("abort", () => resolve(unanswered), { once: true });
            }),
          ]);
      asked.set(threadSlug, answer);
    }
    return answer;
  };
}

type OpenRun = {
  run: WorkflowRun;
  /** Sent moments ago, or still being prepared. It is at work, whatever its session looks like. */
  underWay: boolean;
  /** RealTimeX took the message and named a session. */
  accepted: boolean;
};

/**
 * Whether an unfinished run still counts. Its time ends with the watchdog's limit after its start:
 * a run that nobody ends must not keep a thread taken for good.
 */
function readOpenRun(run: WorkflowRun, nowMs: number, limitMs: number): OpenRun | null {
  const record = readRunThreadRecord(run.config);
  const dispatch = readWorkflowTerminalLifecycle(run.config)?.dispatch;
  const accepted = readRunSessionAliases(run).length > 0;
  if (!dispatch && !accepted) {
    return record && nowMs - record.claimedAt < PREPARING_LIMIT_MS
      ? { run, underWay: true, accepted: false }
      : null;
  }
  const sentAt = dispatch ? (dispatch.settledAt ?? dispatch.startedAt) : (run.startedAt ?? 0) * 1000;
  if (nowMs - sentAt >= limitMs) return null;
  return {
    run,
    underWay: nowMs - sentAt < DISPATCHED_SESSION_LISTING_GRACE_MS,
    accepted: accepted && (!dispatch || dispatch.state === "accepted"),
  };
}

/** Idle is only what RealTimeX reports as idle: no turn, no work in the background, nothing typed. */
function isKnownIdle(session: TerminalRuntimeSessionSnapshot): boolean {
  return (
    session.chatLinkedTurnStateKnown === true &&
    session.untrackedInput === false &&
    !hasTerminalSessionWork(session)
  );
}

async function readOccupancy(
  openRuns: OpenRun[],
  threadSlug: string,
  inspect: Inspect,
): Promise<Occupancy> {
  if (openRuns.length === 0) return "free";
  if (openRuns.some((open) => open.underWay)) return "working";

  const { available, sessions } = await inspect(threadSlug);
  if (!available) return "unknown";
  if (sessions.some(hasTerminalSessionWork)) return "working";

  // The agent of a run whose session is gone has stopped, so that run asks nobody anything. The check
  // of the thread (#572) normally takes a new one then, if this thread is chosen.
  const present = openRuns.filter((open) => {
    if (!open.accepted) return true;
    const own = new Set(readRunSessionAliases(open.run));
    return sessions.some((session) =>
      [session.id, ...(session.aliases ?? [])].some((alias) => own.has(alias)),
    );
  });
  if (present.length === 0) return "free";
  return present.every((open) => open.accepted) && sessions.every(isKnownIdle)
    ? "waits_for_person"
    : "unknown";
}

const ORDINALS = ["second", "third", "fourth", "fifth"];

/** "Network Snowball", then "Network Snowball — second conversation". */
export function buildRunThreadName(threadName: string, number: number): string {
  if (number === 1) return threadName;
  const ordinal = ORDINALS[number - 2];
  return `${threadName} — ${ordinal ? `${ordinal} conversation` : `conversation ${number}`}`;
}

// On globalThis, because a built server can hold this module more than once.
const LINES_KEY = Symbol.for("signals.rtx.run-thread-lines");
type Lines = Map<string, Promise<unknown>>;
const store = globalThis as typeof globalThis & { [LINES_KEY]?: Lines };
const lines: Lines = (store[LINES_KEY] ??= new Map());

/** One start of a template at a time chooses its thread, so that two don't both take a free one. */
async function inLine<T>(templateId: string, choose: () => Promise<T>): Promise<T> {
  const ahead = lines.get(templateId) ?? Promise.resolve();
  const turn = ahead.catch(() => undefined).then(choose);
  lines.set(templateId, turn);
  try {
    return await turn;
  } finally {
    if (lines.get(templateId) === turn) lines.delete(templateId);
  }
}

/**
 * Choose the run's thread and record the choice on the run, before anything is sent.
 *
 * RealTimeX is asked who works there only if the template has another unfinished run, at most once per
 * thread. Without an answer, a thread with a working agent is preferred. Otherwise it is normally the
 * lowest thread whose state is unclear.
 */
export function takeRunThread(
  input: {
    template: WorkflowTemplate;
    workspaceSlug: string;
    threadName: string;
    runId: string;
  },
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<RunThread> {
  return inLine(input.template.id, () => takeRunThreadNow(input, env, fetchImpl));
}

async function takeRunThreadNow(
  input: Parameters<typeof takeRunThread>[0],
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<RunThread> {
  const { workspaceSlug, runId } = input;
  // Read again: the start before this one may have made or replaced the thread.
  const template = getTemplate(input.template.id) ?? input.template;
  const boundedFetch: typeof fetch = (url, init) =>
    fetchImpl(url, { ...init, signal: AbortSignal.timeout(THREAD_CALL_TIMEOUT_MS) });
  const inspect = createInspect(workspaceSlug, env, fetchImpl);

  const threads = listFurtherTemplateThreads(template.id, workspaceSlug);
  const ownSlug = template.rtxThreadSlug?.trim();
  if (ownSlug) threads.set(1, ownSlug);

  const nowMs = Date.now();
  const limitMs = resolveWorkflowTerminalRunTimeoutMs(env);
  const openRuns = listUnfinishedTemplateAgentRuns(template.id).flatMap((run) => {
    const open = run.id === runId ? null : readOpenRun(run, nowMs, limitMs);
    const thread = open ? readWorkflowRunThread(run.config) : null;
    return open && thread?.workspaceSlug === workspaceSlug
      ? [{ ...open, threadSlug: thread.threadSlug }]
      : [];
  });
  const occupied = await Promise.all(
    [...threads]
      .sort(([a], [b]) => a - b)
      .map(async ([number, threadSlug]) => ({
        number,
        occupancy: await readOccupancy(
          openRuns.filter((open) => open.threadSlug === threadSlug),
          threadSlug,
          inspect,
        ),
      })),
  );

  // A working agent first: it usually gets this run too, wherever it works, so that no second agent
  // starts beside it. After a refused hand-off, the check below takes a new thread all the same.
  // Then a thread where one may be working. Else the lowest where nobody is asked anything.
  const joined =
    occupied.find(({ occupancy }) => occupancy === "working") ??
    occupied.find(({ occupancy }) => occupancy === "unknown");
  let number = joined?.number ?? 1;
  if (!joined) {
    const waiting = new Set(
      occupied.flatMap(({ number: taken, occupancy }) =>
        occupancy === "waits_for_person" ? [taken] : [],
      ),
    );
    while (waiting.has(number)) number += 1;
  }

  const threadName = buildRunThreadName(input.threadName, number);
  let furtherSlug = threads.get(number) ?? null;
  const pointer: ThreadPointer | undefined =
    number === 1
      ? undefined
      : { read: () => furtherSlug, claim: (_expected, next) => (furtherSlug = next) };
  let thread = await getOrCreateTemplateThread(
    { template, workspaceSlug, threadName, pointer },
    env,
    boundedFetch,
  );

  // #572: a shared thread whose last handoff was never confirmed (or whose terminal vanished)
  // swallows every later dispatch silently. Check it before sending anything, and take a new thread
  // instead of sending into a dead one.
  let replaced: RunThread["replaced"];
  if (thread.resolution === "reused") {
    const liveness = await assessTemplateThreadLiveness(
      {
        templateId: template.id,
        workspaceSlug,
        threadSlug: thread.threadSlug,
        excludeRunId: runId,
        inspect,
      },
      env,
      fetchImpl,
    );
    if (!liveness.alive) {
      const staleThreadSlug = thread.threadSlug;
      thread = await replaceTemplateThread(
        { template, workspaceSlug, threadName, staleThreadSlug, pointer },
        env,
        boundedFetch,
      );
      replaced = { liveness, staleThreadSlug };
    }
  }

  const record: RunThreadRecord = { number, claimedAt: Date.now() };
  updateWorkflowRun(runId, {
    config: JSON.stringify({
      ...parseWorkflowRunConfig(getWorkflowRun(runId)?.config),
      rtxWorkspaceSlug: workspaceSlug,
      rtxThreadSlug: thread.threadSlug,
      [RUN_THREAD_CONFIG_KEY]: record,
    }),
  });
  return { ...thread, record, ...(replaced ? { replaced } : {}) };
}
