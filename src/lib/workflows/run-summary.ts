/**
 * Who wrote the summary of a run (#553). No database: the run page reads it in the browser.
 *
 * `complete_workflow_run` stores the agent's text in `result.summary`. Signals writes there too: a
 * watchdog stores its own sentence for a run it gives up, which stands among the run's errors as
 * well, and a Snowball run gets its numbers as the last line, always together with
 * `result.snowballCandidates`. In a run of another kind, both would be the agent's own. Nothing else
 * writes a text there.
 */
import { isWatchdogSummary } from "@/lib/rtx/workflow-run-watchdog-markers";
import type { WorkflowRun } from "@/lib/db/types";
import { isNetworkSnowballTemplateConfig } from "@/lib/workflows/network-snowball";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

export type RunSummary = {
  /** The agent's own words. */
  reported: string | null;
  /** What Signals counted in a Snowball run. */
  counted: string | null;
};

const SNOWBALL_COUNTS = /(?:^|\n)(\d+ discovered · \d+ committed · \d+ awaiting verification(?: · \d+ not checked)?)$/;
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

/** Null when there is nothing to read. */
export function readRunSummary(run: Pick<WorkflowRun, "config" | "result">): RunSummary | null {
  const result = parseTemplateConfig(run.result);
  if (typeof result.summary !== "string" || isWatchdogSummary(result.summary)) return null;
  const summary = result.summary.trimEnd();
  const isCounted = result.snowballCandidates !== undefined &&
    isNetworkSnowballTemplateConfig(parseTemplateConfig(run.config));
  const counts = isCounted ? SNOWBALL_COUNTS.exec(summary) : null;
  // Leading line breaks go, but not the spaces that indent the first line.
  const words = (counts ? summary.slice(0, counts.index) : summary).trimEnd().replace(/^(?:[^\S\n]*\n)+/, "");
  const reported = VISIBLE.test(words) ? words : null;
  const counted = counts?.[1] ?? null;
  return reported || counted ? { reported, counted } : null;
}
