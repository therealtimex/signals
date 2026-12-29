/**
 * Which thread a run of a template gets, and whether it has to wait (#556).
 *
 * Runs of one template share its thread, and RealTimeX has one agent per thread. A message to an agent
 * that works goes into the turn it is on, so Signals keeps the run back until the agent is done. A
 * second agent beside it is no way out: runs of a template can use the same browser session.
 *
 * A run can also be unfinished while its agent is idle: it may have asked a person something. A second
 * run in that thread would make the person's answer ambiguous, so it normally goes to the template's
 * second thread, and so on. A further thread is normally used again when a run needs one.
 *
 * RealTimeX doesn't always know whether an agent is idle: not after somebody typed at its terminal, not
 * for some agents after a message was written into a running turn, and not right after its own restart.
 * Then the run waits as long as there are signs of the run ahead. When they have stopped for the time
 * that the watchdog allows, too, it is normally sent into that thread.
 *
 * A question that the agent asks in a dialog of its terminal keeps its turn running. RealTimeX doesn't
 * say that a dialog is open, so this counts as work.
 */
import {
  getLatestWorkflowStepCreatedAt,
  listEarlierRuns,
  listFurtherTemplateThreads,
  listRecentDispatchedTemplateRunsOnThread,
  listUnfinishedTemplateAgentRuns,
  updateWorkflowRun,
  getWorkflowRun,
} from "@/lib/db/queries/workflows";
import { holdRun, listTemplateLine } from "@/lib/db/queries/waiting-runs";
import { getTemplate } from "@/lib/db/queries/workflow-templates";
import type { WorkflowRun, WorkflowTemplate } from "@/lib/db/types";
import type { EnvLike } from "@/lib/rtx/env";
import {
  RUN_THREAD_CONFIG_KEY,
  readRunThreadRecord,
  type RunThreadRecord,
} from "@/lib/rtx/run-thread-record";
import type { WaitingRunStart } from "@/lib/rtx/waiting-run-record";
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
  reachedItsAgent,
  readRunSessionAliases,
  type TemplateThreadLiveness,
} from "@/lib/rtx/template-thread-liveness";
import {
  getWorkflowRunHeartbeatAtMs,
  resolveWorkflowDispatchLivenessTimeoutMs,
} from "@/lib/rtx/workflow-run-heartbeat";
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

/** For calls that find or make a workspace or a thread: a RealTimeX that hangs must not hold a start up. */
export function withCallTimeout(fetchImpl: typeof fetch): typeof fetch {
  return (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(THREAD_CALL_TIMEOUT_MS) });
}
/**
 * How long a run counts as being prepared: it has its thread, and nothing was sent yet. Longer than
 * that, Signals was stopped meanwhile, and nobody will send it.
 */
export const PREPARING_LIMIT_MS = 10 * 60 * 1000;

export type RunThread = ResolveTemplateThreadResult & {
  record: RunThreadRecord;
  /** Set when the thread wasn't fit for a run (#572) and a new one took its place. */
  replaced?: { liveness: Extract<TemplateThreadLiveness, { alive: false }>; staleThreadSlug: string };
  /** The run waited until the signs of the run ahead stopped; RealTimeX still can't tell if its agent is idle. */
  unsure?: true;
};

/** The run has to wait. No thread was made, and nothing was sent. */
export type RunHasToWait = { behindRunId: string | null };

type OccupancyState =
  /** No unfinished run whose agent is still there, and nobody at work. */
  | "free"
  /** An agent works there, or is about to: a run was just sent, or is being prepared. */
  | "working"
  /** Something works there, but no unfinished run of this template: a last turn, or a person's own. */
  | "busy_without_run"
  /** The agent is idle, but its run is unfinished: it may wait for a person. */
  | "waits_for_person"
  /** RealTimeX answers, but can't tell whether the agent is idle. */
  | "unknown"
  /** The same, but the run there has ended. Its agent may still finish its turn. */
  | "unknown_after_end"
  | "no_answer";

type Occupancy = {
  state: OccupancyState;
  /** The run there that a waiting one is behind. */
  run: WorkflowRun | null;
};

export type Inspect = (threadSlug: string) => Promise<TerminalRuntimeSessionInspection>;

/** Asks once per thread, and gives up on all questions together after the time above. */
export function createInspect(workspaceSlug: string, env: EnvLike, fetchImpl: typeof fetch): Inspect {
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
 * Whether an unfinished run still counts. It stops counting here once the
 * watchdog's limit has passed since its hand-off: a run that nobody ends must not keep a thread taken for
 * good. The watchdog, which counts from the start, normally ends it before.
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

/**
 * Since its #3602, RealTimeX lets a terminal run on over its own restart and starts its records about it
 * from nothing. Its list can then call an agent idle in the middle of a turn, until a turn has ended.
 * Such a terminal has this in its id. Without the mark, or if RealTimeX changes it, the answer counts
 * as it is.
 */
function isCarriedOverRestart(session: TerminalRuntimeSessionSnapshot): boolean {
  return (
    session.startupAttemptId?.includes("#adopted:") === true &&
    session.lastTurnCompleteAtMs === undefined
  );
}

/** Idle is only what RealTimeX reports as idle: no turn, no work in the background, nothing typed. */
export function isKnownIdle(session: TerminalRuntimeSessionSnapshot): boolean {
  return (
    session.chatLinkedTurnStateKnown === true &&
    session.untrackedInput === false &&
    !hasTerminalSessionWork(session) &&
    !isCarriedOverRestart(session)
  );
}

function lastSignOf(run: WorkflowRun): number {
  return getWorkflowRunHeartbeatAtMs(run, getLatestWorkflowStepCreatedAt(run.id));
}

async function readOccupancy(
  input: {
    openRuns: OpenRun[];
    /** The run that was handed to this thread last, finished or not. */
    lastRun: WorkflowRun | null;
    threadSlug: string;
    /** RealTimeX has to answer, even if no unfinished run is there. */
    needsAnswer: boolean;
    /** The agent of a run that has just ended may still be in its last turn. */
    justEnded: boolean;
  },
  inspect: Inspect,
): Promise<Occupancy> {
  const { openRuns, lastRun } = input;
  const run = openRuns[0]?.run ?? lastRun;
  if (openRuns.length === 0 && !input.needsAnswer && !input.justEnded) return { state: "free", run };
  const underWay = openRuns.find((open) => open.underWay);
  if (underWay) return { state: "working", run: underWay.run };

  const { available, sessions } = await inspect(input.threadSlug);
  if (!available) return { state: "no_answer", run };
  // The agent of a run whose session is gone has stopped, so that run asks nobody anything. The check
  // of the thread (#572) normally takes a new one then, if this thread is chosen.
  const present = openRuns.filter((open) => {
    if (!open.accepted) return true;
    const own = new Set(readRunSessionAliases(open.run));
    return sessions.some((session) =>
      [session.id, ...(session.aliases ?? [])].some((alias) => own.has(alias)),
    );
  });
  if (sessions.some(hasTerminalSessionWork)) {
    return present.length > 0 ? { state: "working", run: present[0]!.run } : { state: "busy_without_run", run };
  }
  if (present.length === 0) {
    return { state: sessions.every(isKnownIdle) ? "free" : "unknown_after_end", run };
  }
  return {
    state:
      present.every((open) => open.accepted) && sessions.every(isKnownIdle)
        ? "waits_for_person"
        : "unknown",
    run: present[0]!.run,
  };
}

type PlacedOccupancy = Occupancy & { number: number };
type Choice = { number: number; unsure?: boolean } | RunHasToWait;

/** The lowest thread where nobody is asked anything and nobody works. */
function lowestFree(occupied: PlacedOccupancy[]): number {
  const taken = new Set(
    occupied.flatMap(({ number, state }) =>
      state === "waits_for_person" || state === "busy_without_run" ? [number] : [],
    ),
  );
  let number = 1;
  while (taken.has(number)) number += 1;
  return number;
}

/** For a caller that needs its answer at once: a working agent gets the run, wherever it works. */
function chooseWithoutWaiting(occupied: PlacedOccupancy[]): Choice {
  const joined =
    occupied.find(({ state }) => state === "working") ??
    occupied.find(({ state }) => state === "unknown" || state === "no_answer");
  return { number: joined?.number ?? lowestFree(occupied) };
}

function choose(
  occupied: PlacedOccupancy[],
  input: { since: number; nowMs: number; quietLimitMs: number; preferred: number | null },
): Choice {
  const isSilentSince = ({ run }: Occupancy, earliest: number) =>
    input.nowMs - Math.max(earliest, run ? lastSignOf(run) : 0) >= input.quietLimitMs;
  const holdsUp = (at: Occupancy) => {
    if (at.state === "unknown" || at.state === "busy_without_run") return !isSilentSince(at, input.since);
    // A run that ended long ago holds nobody up, however long this one has waited.
    return at.state === "unknown_after_end" && !isSilentSince(at, 0);
  };
  const reasonToWait =
    occupied.find(({ state }) => state === "working") ??
    occupied.find(({ state }) => state === "no_answer") ??
    occupied.find(holdsUp);
  if (reasonToWait) return { behindRunId: reasonToWait.run?.id ?? null };
  // A run that continues another one (#850) goes to that conversation, also if it has to wait for it.
  const own = occupied.find(({ number }) => number === input.preferred);
  if (own && (own.state === "waits_for_person" || own.state === "busy_without_run")) {
    return { behindRunId: own.run?.id ?? null };
  }
  if (own) return { number: own.number, unsure: own.state !== "free" };
  const unknown = occupied.find(({ state }) => state === "unknown");
  if (unknown) return { number: unknown.number, unsure: true };
  const number = lowestFree(occupied);
  const unsure = occupied.some((at) => at.number === number && at.state === "unknown_after_end");
  return { number, unsure };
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

type TakeRunThreadInput = {
  template: WorkflowTemplate;
  workspaceSlug: string;
  threadName: string;
  runId: string;
  /** Null for a caller that can't wait. Otherwise since when the run waits (a new start: now), and
   * what to start it with later. */
  waiting: { since: number; start: WaitingRunStart } | null;
  /** The questions that were asked already, for a run that has waited. */
  inspect?: Inspect;
};

async function chooseThread(
  input: { workspaceSlug: string; runId: string; waitingSince: number | null },
  template: WorkflowTemplate,
  threads: Map<number, string>,
  options: { inspect: Inspect; isResumed: boolean; env: EnvLike },
): Promise<Choice> {
  const { workspaceSlug, runId, waitingSince } = input;
  const nowMs = Date.now();
  if (waitingSince !== null) {
    const line = listTemplateLine(template.id);
    const own = line.findIndex((run) => run.id === runId);
    // A new start isn't in the line yet: everybody there is ahead of it.
    const ahead = (own < 0 ? line : line.slice(0, own)).at(-1);
    if (ahead) return { behindRunId: ahead.id };
  }
  const limitMs = resolveWorkflowTerminalRunTimeoutMs(options.env);
  const quietLimitMs = resolveWorkflowDispatchLivenessTimeoutMs(options.env);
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
      .map(async ([number, threadSlug]) => {
        const lastRun =
          listRecentDispatchedTemplateRunsOnThread(template.id, threadSlug, 2).find(
            (run) => run.id !== runId,
          ) ?? null;
        const occupancy = await readOccupancy(
          {
            openRuns: openRuns.filter((open) => open.threadSlug === threadSlug),
            lastRun,
            threadSlug,
            needsAnswer: options.isResumed,
            justEnded:
              waitingSince !== null &&
              lastRun !== null &&
              reachedItsAgent(lastRun) &&
              nowMs - lastSignOf(lastRun) < quietLimitMs,
          },
          options.inspect,
        );
        return { number, ...occupancy };
      }),
  );
  if (waitingSince === null) return chooseWithoutWaiting(occupied);
  const preferred = listEarlierRuns(getWorkflowRun(runId)?.config)
    .map((run) => readRunThreadRecord(run.config)?.number)
    .find((number) => number !== undefined);
  return choose(occupied, { since: waitingSince, nowMs, quietLimitMs, preferred: preferred ?? null });
}

function listTemplateThreads(template: WorkflowTemplate, workspaceSlug: string): Map<number, string> {
  const threads = listFurtherTemplateThreads(template.id, workspaceSlug);
  const ownSlug = template.rtxThreadSlug?.trim();
  if (ownSlug) threads.set(1, ownSlug);
  return threads;
}

/** For a run that waits: what it is behind now, or null when it can be sent. Nothing changes. */
export async function readWhatRunWaitsFor(
  input: { template: WorkflowTemplate; workspaceSlug: string; runId: string; waitingSince: number; inspect: Inspect },
  env: EnvLike,
): Promise<RunHasToWait | null> {
  const choice = await chooseThread(
    input,
    input.template,
    listTemplateThreads(input.template, input.workspaceSlug),
    { inspect: input.inspect, isResumed: true, env },
  );
  return "behindRunId" in choice ? choice : null;
}

/**
 * Choose the run's thread and record the choice on the run, before anything is sent, or keep the run
 * back.
 *
 * For a new start, RealTimeX is asked who works there only if the template has another unfinished run,
 * or one that ended just now, once per thread with one. For a run that has waited, it is normally
 * asked about each thread.
 */
export function takeRunThread(
  input: TakeRunThreadInput,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<RunThread | RunHasToWait> {
  return inLine(input.template.id, () => takeRunThreadNow(input, env, fetchImpl));
}

async function takeRunThreadNow(
  input: TakeRunThreadInput,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<RunThread | RunHasToWait> {
  const { workspaceSlug, runId } = input;
  // Read again: the start before this one may have made or replaced the thread.
  const template = getTemplate(input.template.id) ?? input.template;
  const boundedFetch = withCallTimeout(fetchImpl);
  const inspect = input.inspect ?? createInspect(workspaceSlug, env, fetchImpl);
  const threads = listTemplateThreads(template, workspaceSlug);
  const { waiting } = input;
  const choice = await chooseThread(
    { workspaceSlug, runId, waitingSince: waiting?.since ?? null },
    template,
    threads,
    { inspect, isResumed: input.inspect !== undefined, env },
  );
  if ("behindRunId" in choice) {
    // Before the next start may choose, so that it finds this run in the line.
    if (waiting) holdRun(runId, { ...waiting, behindRunId: choice.behindRunId });
    return choice;
  }
  const { number } = choice;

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
  return {
    ...thread,
    record,
    ...(replaced ? { replaced } : {}),
    ...(choice.unsure ? { unsure: true as const } : {}),
  };
}
