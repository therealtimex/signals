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

describe("a run that no terminal agent took", () => {
  it("says on its page what to do, in full", () => {
    const run = {
      id: "run-1", workflowType: "agent", status: "failed", steps: [], totalItems: 0, processedItems: 0,
      successItems: 0, skippedItems: 0, errorItems: 1, inputTokens: 0, outputTokens: 0, costUsd: 0,
      config: "{}", errors: JSON.stringify([NO_TERMINAL_AGENT_MESSAGE]), result: "{}",
    } as unknown as WorkflowRunWithSteps;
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
