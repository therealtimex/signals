/** The whole text of a run's report (#556). The one of a nurture run: `nurture-completion-card.test.ts`. */
import { beforeEach, expect, it } from "vitest";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { buildRunReport } from "@/lib/workflows/run-report";
import { recordSnowballCandidateFailure } from "@/lib/workflows/snowball-candidates";
import { resetCoreTables } from "@/test/db";

beforeEach(() => resetCoreTables());

const runWith = (config: object, extra: Partial<Parameters<typeof createWorkflowRun>[0]> = {}) =>
  createWorkflowRun({
    workflowType: "enrich", status: "completed", config: JSON.stringify({ templateName: "Finder", ...config }), ...extra,
  });
const report = (runId: string, lines: string[]) => [
  "**Finder: report**",
  "This is a report from Signals. It asks for nothing.",
  "",
  `Run \`${runId}\`: Completed.`,
  ...lines,
  "",
  `Details are in Signals under \`/dashboard/workflows/${runId}\`. This report never says anything about private entries, whether there are any or not.`,
].join("\n");

it("says how the run ended, and what waits for the person", () => {
  const text = (status: "completed" | "failed" | "cancelled", result: object = {}, config: object = {}) => {
    const run = runWith(config, { status, result: JSON.stringify(result) });
    return buildRunReport(run).split("\n").find((line) => line.startsWith("Run "))!.split(": ").slice(1).join(": ");
  };
  expect(text("completed", { partial: true })).toBe("Completed, but the result is incomplete.");
  expect(text("cancelled")).toBe("Cancelled.");
  expect(text("cancelled", {}, { _waiting: { since: 1, behindRunId: null, start: {} } })).toBe("Cancelled. No agent got it.");

  const run = runWith({});
  recordSnowballCandidateFailure({
    run, candidateName: "Lee Probe", profileUrl: "https://www.linkedin.com/in/lee-probe/",
    reason: "profile_corroboration_missing", message: "Company was not visible",
  });
  expect(buildRunReport(run)).toBe(report(run.id, ["1 person waits for a check in Signals."]));
  const pipeline = runWith({ pipeline: {} }, { result: JSON.stringify({ processed: 5, remainingBacklog: 12 }) });
  expect(buildRunReport(pipeline)).toBe(report(pipeline.id, ["Contacts: 5 processed, 12 left."]));
  // The same fields in the result of an agent are the agent's words.
  const agents = runWith({}, { result: JSON.stringify({ processed: 5, remainingBacklog: 12, continuation: { outcome: "stopped" } }) });
  expect(buildRunReport(agents)).toBe(report(agents.id, []));
});

it("has the name of the workflow on one line, without formatting", () => {
  const first = (templateName: unknown) => buildRunReport(runWith({ templateName })).split("\n")[0];
  expect(first("My **bold**\n\n# plan `x`")).toBe("**My bold plan x: report**");
  expect(first("a".repeat(200))).toBe(`**${"a".repeat(80)}: report**`);
  expect(first(" ** ")).toBe("**Workflow: report**");
});
