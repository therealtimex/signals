/**
 * Where a nurture run keeps its next-step decisions (#550): `workflow_runs.result.nurtureDecisions`.
 *
 * Only `record_next_step` writes it. Every other write of a run's result goes through
 * `resultKeepingNurtureDecisions`, which leaves the stored decisions as they are and drops any that
 * the new result brings along. Both happen in the one UPDATE, so that a decision recorded at the
 * same moment as a completion or a timeout isn't lost.
 */
import { sql, type SQL } from "drizzle-orm";
import { workflowRuns } from "@/lib/db/schema";
import { NURTURE_DECISIONS_RESULT_KEY } from "@/lib/workflows/nurture-next-step";

function withoutDecisions(result: string | null): string | null {
  if (!result?.includes(NURTURE_DECISIONS_RESULT_KEY)) return result;
  const parsed: unknown = JSON.parse(result);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
  const { [NURTURE_DECISIONS_RESULT_KEY]: _dropped, ...rest } = parsed as Record<string, unknown>;
  return JSON.stringify(rest);
}

/** The value of `result` in an UPDATE of `workflow_runs`. */
export function resultKeepingNurtureDecisions(result: string | null): SQL<string | null> {
  const next = withoutDecisions(result);
  const path = `$.${NURTURE_DECISIONS_RESULT_KEY}`;
  return sql<string | null>`CASE WHEN json_valid(${workflowRuns.result}) THEN
    CASE WHEN json_type(${workflowRuns.result}, ${path}) = 'array'
      THEN json_set(coalesce(${next}, '{}'), ${path}, json_extract(${workflowRuns.result}, ${path}))
      ELSE ${next} END
    ELSE ${next} END`;
}
