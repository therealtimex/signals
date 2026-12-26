import { useCallback, useEffect, useRef, useState } from "react";
import type { RelationshipGoal } from "@/lib/relationship-goals";
import {
  describeResearchRefusal,
  isResearchOpen,
  type ResearchRefusal,
  type RunbookRead,
} from "@/components/explore/explore-runbook-format";

const POLL_MS = 5_000;
/** An expired runbook is read again, but never in a tight loop when this clock runs ahead of the server's. */
const EXPIRY_CHECK_MIN_MS = 60_000;
/** For a job that must have ended by now, when its state can't be loaded. */
const OVERDUE_POLL_MS = 60_000;

type RunbookState = {
  /** The contact and goal everything here belongs to. */
  key: string | null;
  read: RunbookRead | null;
  loadFailed: boolean;
  /** The contact doesn't exist any more. */
  gone: boolean;
  starting: boolean;
  refusal: ResearchRefusal | null;
  /** The job this page saw start or run, so its end is worth announcing. */
  watchedJobId: string | null;
  /** When that job ends at the latest, in unix seconds. */
  watchedUntil: number | null;
  /** The state could not be loaded, and the job's last moment has passed. */
  overdue: boolean;
};

const emptyState = (key: string | null): RunbookState => ({
  key,
  read: null,
  loadFailed: false,
  gone: false,
  starting: false,
  refusal: null,
  watchedJobId: null,
  watchedUntil: null,
  overdue: false,
});

/**
 * The runbook of one contact and goal, and its research. It only reads until `start` is called. An
 * answer for a contact or goal that is no longer shown is dropped, and so is one that a newer read
 * has overtaken. Pass a new `revision` to read again after the contact's data changed.
 */
export function useContactRunbook(contactId: string, goal: RelationshipGoal | null, revision?: unknown) {
  const key = goal ? `${contactId}:${goal}` : null;
  const [state, setState] = useState(() => emptyState(key));
  if (state.key !== key) setState(emptyState(key));
  const newestRead = useRef(0);
  const shownKey = useRef(key);
  useEffect(() => {
    shownKey.current = key;
  }, [key]);

  const load = useCallback(async () => {
    // A start for the last goal can end now: its read must not overtake the one for the goal that is shown.
    if (!goal || shownKey.current !== key) return;
    const id = ++newestRead.current;
    let read: RunbookRead | null = null;
    let gone = false;
    try {
      const response = await fetch(`/api/contacts/${contactId}/runbook?goal=${goal}&includeLocalOnly=true`);
      gone = response.status === 404;
      if (response.ok) read = (await response.json()) as RunbookRead;
    } catch {
      // Reported as `loadFailed`; an open job is read again anyway.
    }
    if (id !== newestRead.current) return;
    setState((current) => {
      if (current.key !== key) return current;
      if (gone) return { ...emptyState(key), gone };
      if (!read) {
        const overdue = current.watchedJobId !== null && Date.now() >= (current.watchedUntil ?? 0) * 1000;
        return { ...current, loadFailed: true, overdue };
      }
      return {
        ...current,
        read,
        loadFailed: false,
        gone,
        overdue: false,
        ...(isResearchOpen(read) ? { watchedJobId: read.job!.jobId, watchedUntil: read.job!.deadlineAt } : {}),
      };
    });
  }, [contactId, goal, key]);

  useEffect(() => {
    void load();
  }, [load, revision]);

  useEffect(() => {
    const expiresAt = state.read?.freshness === "fresh" ? state.read.runbook?.expiresAt : undefined;
    // A failed read doesn't end the polling of a job this page knows of.
    const wait = state.overdue
      ? OVERDUE_POLL_MS
      : isResearchOpen(state.read) || (state.loadFailed && state.watchedJobId)
        ? POLL_MS
        : expiresAt
          ? Math.max(EXPIRY_CHECK_MIN_MS, expiresAt * 1000 - Date.now())
          : null;
    if (wait === null) return;
    const timer = setTimeout(() => void load(), wait);
    return () => clearTimeout(timer);
  }, [state, load]);

  // Timers sleep with the computer, and the contact can change in another tab.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [load]);

  const start = useCallback(async () => {
    if (!goal) return;
    const update = (change: (current: RunbookState) => Partial<RunbookState>) =>
      setState((current) => (current.key === key ? { ...current, ...change(current) } : current));
    update(() => ({ starting: true, refusal: null }));
    let refusal: ResearchRefusal | null = null;
    let job: RunbookRead["job"] = null;
    try {
      const response = await fetch(`/api/contacts/${contactId}/runbook/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal }),
      });
      if (response.ok) {
        const started = (await response.json().catch(() => null)) as Pick<RunbookRead, "job"> | null;
        job = started?.job ?? null;
      } else {
        refusal = describeResearchRefusal(await response.json().catch(() => null), contactId);
      }
    } catch {
      refusal = describeResearchRefusal(null, contactId);
    }
    update((current) => ({
      read: current.read && job ? { ...current.read, job } : current.read,
      watchedJobId: job?.jobId ?? refusal?.jobId ?? current.watchedJobId,
      watchedUntil: job?.deadlineAt ?? current.watchedUntil,
    }));
    await load();
    update((current) => ({
      starting: false,
      // The job itself then says what happened to it.
      refusal: current.gone || isResearchOpen(current.read) || (refusal?.jobId && refusal.jobId === current.read?.job?.jobId) ? null : refusal,
    }));
  }, [contactId, goal, key, load]);

  return { ...state, reload: load, start };
}

export type ContactRunbookController = ReturnType<typeof useContactRunbook>;
