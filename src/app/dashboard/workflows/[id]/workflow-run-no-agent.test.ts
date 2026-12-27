// @vitest-environment happy-dom

/** What a person reads on a run that no terminal agent took (#127). */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { WorkflowGraphView } from "@/components/workflow-graph-view";
import { WorkflowStepTimeline } from "@/components/workflow-step-timeline";
import type { WorkflowRunWithSteps, WorkflowStep } from "@/lib/db/types";
import { NO_TERMINAL_AGENT_MESSAGE } from "@/lib/rtx/runtime-sessions";
import { WorkflowRunLive } from "./workflow-run-live";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

const ADVICE = "check under Agent that a default agent is chosen.";

/** The text on the page, without the hover text, which a phone doesn't show. */
function visibleText(element: ReactElement): string {
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(element);
  return container.textContent ?? "";
}

const step = {
  id: "step-1",
  workflowRunId: "run-1",
  stepIndex: 0,
  stepType: "error",
  status: "failed",
  contactId: null,
  url: null,
  tool: "rtx_terminal_agent",
  input: null,
  output: null,
  error: NO_TERMINAL_AGENT_MESSAGE,
  durationMs: 0,
  createdAt: 1_800_000_000,
} satisfies WorkflowStep;

const failedRun = (error: string) => ({
  id: "run-1", workflowType: "agent", status: "failed", steps: [], totalItems: 0, processedItems: 0,
  successItems: 0, skippedItems: 0, errorItems: 1, inputTokens: 0, outputTokens: 0, costUsd: 0,
  config: "{}", errors: JSON.stringify([error]), result: "{}",
}) as unknown as WorkflowRunWithSteps;

const PERSONA = "Set one in RealTimeX → workspace settings, or switch persona generation to Structured workflow.";
const RUNBOOK = "Set one in RealTimeX → workspace settings.";
const UNKNOWN = `The export stopped at row 17 of 240. ${"Some context. ".repeat(12)}To go on, free some space.`;

describe("a long message on the page of a run (#816)", () => {
  it.each([
    ["the missing default agent of a persona", `No default terminal agent for the Signals workspace. ${PERSONA}`, PERSONA],
    ["the missing default agent of a runbook", `No default terminal agent for the Signals workspace. ${RUNBOOK}`, RUNBOOK],
    ["a message that the page doesn't know", UNKNOWN, UNKNOWN],
    ["such a message inside another one", `Failed to process Ada Probe: ${UNKNOWN}`, UNKNOWN],
  ])("can be read to its end: %s", (_what, error, end) => {
    const page = visibleText(createElement(WorkflowRunLive, {
      initialRun: failedRun(error), initialAgentThread: { state: "none", threadPath: null },
    }));
    const list = visibleText(createElement(WorkflowStepTimeline, { steps: [{ ...step, error }] }));
    const graph = visibleText(createElement(WorkflowGraphView, { steps: [{ ...step, error }] }));
    for (const text of [page, list, graph]) expect(text.split(end)).toHaveLength(2);
  });
});

describe("a run that no terminal agent took", () => {
  it("says on its page what to do, in full", () => {
    const run = failedRun(NO_TERMINAL_AGENT_MESSAGE);
    const text = visibleText(
      createElement(WorkflowRunLive, { initialRun: run, initialAgentThread: { state: "none", threadPath: null } }),
    );
    expect(text).toContain("No terminal agent took this job");
    expect(text).toContain(ADVICE);
  });

  it.each([
    ["the list of steps", WorkflowStepTimeline],
    ["the graph of steps", WorkflowGraphView],
  ])("says it in %s too", (_view, View) => {
    const text = visibleText(createElement(View, { steps: [step] }));
    expect(text).toContain("No terminal agent took this job");
    expect(text).toContain(ADVICE);
  });
});
