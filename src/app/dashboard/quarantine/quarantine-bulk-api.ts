import type {
  SnowballCandidatePromoteResult,
  SnowballCandidateReviewResult,
} from "@/lib/workflows/snowball-candidate-bulk";
import type { SnowballCandidateRef } from "@/lib/workflows/snowball-candidates";

export type BulkAction = "dismiss" | "reopen" | "promote";

export type BulkResult = SnowballCandidateReviewResult | SnowballCandidatePromoteResult;

export type BulkReport = {
  action: BulkAction;
  results: BulkResult[];
  /** Rows no answer came back for. Some of the first request's rows may have been changed. */
  unconfirmed: number;
  error: string | null;
};

const ROWS_PER_REQUEST = 1_000;

async function readJson<T>(response: Response, fallback: string): Promise<T> {
  const body = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(body.error || fallback);
  return body;
}

export async function fetchMatchingCandidates(
  filterParams: URLSearchParams,
): Promise<SnowballCandidateRef[]> {
  const response = await fetch(`/api/snowball-candidates?${filterParams}`, { cache: "no-store" });
  const body = await readJson<{ candidates: SnowballCandidateRef[] }>(
    response,
    "Could not read the matching candidates",
  );
  return body.candidates;
}

async function sendBatch(
  action: BulkAction,
  rows: SnowballCandidateRef[],
): Promise<BulkResult[]> {
  const response = await fetch("/api/snowball-candidates", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action,
      ...(action === "promote" ? { confirmed: true } : {}),
      candidates: rows.map(({ id, version }) => ({ id, version })),
    }),
  });
  const body = await readJson<{ results: BulkResult[] }>(response, "Could not update candidates");
  return body.results;
}

/** One request after another: each is one short write, and the rest stops at the first failure. */
export async function runBulkAction(
  action: BulkAction,
  rows: SnowballCandidateRef[],
): Promise<BulkReport> {
  const send = async (from: number, results: BulkResult[]): Promise<BulkReport> => {
    if (from >= rows.length) return { action, results, unconfirmed: 0, error: null };
    let batch: BulkResult[];
    try {
      batch = await sendBatch(action, rows.slice(from, from + ROWS_PER_REQUEST));
    } catch (caught) {
      return {
        action,
        results,
        unconfirmed: rows.length - from,
        error: caught instanceof Error ? caught.message : "Could not update candidates",
      };
    }
    return send(from + ROWS_PER_REQUEST, [...results, ...batch]);
  };
  return send(0, []);
}
