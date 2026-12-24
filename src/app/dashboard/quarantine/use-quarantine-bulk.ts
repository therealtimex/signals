import { useReducer } from "react";
import { useRouter } from "next/navigation";
import type { SnowballCandidateRef } from "@/lib/workflows/snowball-candidates";
import {
  fetchMatchingCandidates,
  runBulkAction,
  type BulkAction,
  type BulkReport,
  type BulkResult,
} from "./quarantine-bulk-api";
import type { QuarantineCandidateItem } from "./types";

type State = {
  /** The selected rows as they were when selected. */
  rows: ReadonlyMap<string, SnowballCandidateRef>;
  /** The rows ticked one by one, with what the person saw. Empty after "select all". */
  picked: ReadonlyMap<string, QuarantineCandidateItem>;
  selectedAll: boolean;
  confirming: BulkAction | null;
  busy: boolean;
  report: BulkReport | null;
  error: string | null;
};

type Action =
  | { type: "toggle"; candidate: QuarantineCandidateItem }
  | { type: "loading" }
  | { type: "loaded"; rows: SnowballCandidateRef[] }
  | { type: "load-failed"; error: string }
  | { type: "clear" }
  | { type: "confirm"; action: BulkAction | null }
  | { type: "running" }
  | { type: "done"; report: BulkReport }
  | { type: "close-report" };

const EMPTY: State = {
  rows: new Map(),
  picked: new Map(),
  selectedAll: false,
  confirming: null,
  busy: false,
  report: null,
  error: null,
};

function toggle(state: State, candidate: QuarantineCandidateItem): State {
  const rows = new Map(state.rows);
  const picked = new Map(state.picked);
  if (rows.delete(candidate.id)) {
    picked.delete(candidate.id);
  } else {
    rows.set(candidate.id, candidate);
    if (!state.selectedAll) picked.set(candidate.id, candidate);
  }
  return { ...state, rows, picked, selectedAll: state.selectedAll && rows.size > 0 };
}

export function quarantineBulkReducer(state: State, action: Action): State {
  switch (action.type) {
    case "toggle":
      return toggle(state, action.candidate);
    case "loading":
      return { ...state, busy: true, error: null };
    case "loaded":
      return {
        ...state,
        busy: false,
        rows: new Map(action.rows.map((row) => [row.id, row])),
        picked: new Map(),
        selectedAll: action.rows.length > 0,
      };
    case "load-failed":
      return { ...state, busy: false, error: action.error };
    case "clear":
      return { ...state, rows: new Map(), picked: new Map(), selectedAll: false, error: null };
    case "confirm":
      return {
        ...state,
        confirming: action.action,
        report: action.action ? null : state.report,
      };
    case "running":
      return { ...state, busy: true };
    case "done": {
      const next = { ...state, busy: false, confirming: null, report: action.report };
      // Nothing came back: keep the selection, so the person can try again.
      if (action.report.results.length === 0 && action.report.error) return next;
      return { ...next, rows: new Map(), picked: new Map(), selectedAll: false };
    }
    case "close-report":
      return { ...state, report: null };
  }
}

export function useQuarantineBulk(filterParams: URLSearchParams) {
  const router = useRouter();
  const [state, dispatch] = useReducer(quarantineBulkReducer, EMPTY);

  async function selectAllMatching() {
    dispatch({ type: "loading" });
    try {
      dispatch({ type: "loaded", rows: await fetchMatchingCandidates(filterParams) });
    } catch (caught) {
      dispatch({
        type: "load-failed",
        error: caught instanceof Error ? caught.message : "Could not read the matching candidates",
      });
    }
  }

  /** `leftOut`: rows the confirmation named as left out. They are not sent, only reported. */
  async function run(
    action: BulkAction,
    rows: SnowballCandidateRef[],
    leftOut: BulkResult[] = [],
  ) {
    dispatch({ type: "running" });
    const report = await runBulkAction(action, rows);
    const failed = report.results.length === 0 && report.error;
    dispatch({
      type: "done",
      report: failed ? report : { ...report, results: [...report.results, ...leftOut] },
    });
    router.refresh();
  }

  return { state, dispatch, selectAllMatching, run };
}

export type QuarantineBulk = ReturnType<typeof useQuarantineBulk>;
