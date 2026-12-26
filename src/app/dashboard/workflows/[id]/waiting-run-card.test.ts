// @vitest-environment happy-dom

/** What a person reads on the page of a run that waits for its turn (#556). */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { WorkflowRunWithSteps } from "@/lib/db/types";
import { withoutWaitingStart } from "@/lib/rtx/waiting-run-record";
import { resolveWorkflowRunAgentThread } from "@/lib/workflows/workflow-run-agent-thread";
import { WorkflowRunLive } from "./workflow-run-live";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

function render(status: string, waiting: Record<string, unknown> | null) {
  const run = {
    id: "run-1", templateId: "template-1", workflowType: "agent", status, steps: [], totalItems: 0, processedItems: 0,
    successItems: 0, skippedItems: 0, errorItems: 0, inputTokens: 0, outputTokens: 0, costUsd: 0,
    config: JSON.stringify(waiting ? { _waiting: { since: 1, start: { systemPrompt: "Look for bakers." }, ...waiting } } : {}),
    errors: "[]", result: "{}",
  } as unknown as WorkflowRunWithSteps;
  const page = document.createElement("div");
  page.innerHTML = renderToStaticMarkup(createElement(WorkflowRunLive, {
    initialRun: withoutWaitingStart(run),
    initialAgentThread: resolveWorkflowRunAgentThread(run),
  }));
  return page;
}

const badge = (page: HTMLElement) => page.querySelector('[data-testid="workflow-run-status"]')?.textContent;

describe("the page of a run that waits", () => {
  it("says so, links to the run ahead and offers to cancel", () => {
    const page = render("pending", { behindRunId: "run-ahead" });
    expect(badge(page)).toBe("Waiting");
    expect(page.textContent).toContain("This run waits for its turn.");
    expect(page.querySelector("a")?.getAttribute("href")).toBe("/dashboard/workflows/run-ahead");
    expect([...page.querySelectorAll("button")].map((button) => button.textContent)).toContain("Cancel run");
    // Nothing connects yet.
    expect(page.textContent).not.toContain("Connecting");
  });

  it("has no link when no run ahead is known", () => {
    const page = render("pending", { behindRunId: null });
    expect(page.textContent).toContain("This run waits for its turn.");
    expect(page.querySelector("a")).toBeNull();
  });

  it("says after the start that RealTimeX couldn't tell whether the agent was done, only if that is so", () => {
    expect(render("running", { behindRunId: "run-ahead", sentUnsure: true }).textContent).toContain("couldn't tell");
    const page = render("running", { behindRunId: "run-ahead" });
    expect(badge(page)).toBe("Running");
    expect(page.textContent).not.toContain("wait");
  });

  it("shows another pending run as before", () => {
    const page = render("pending", null);
    expect(badge(page)).toBe("Pending");
    expect(page.textContent).not.toContain("waits for its turn");
    expect(page.textContent).toContain("Connecting");
  });
});
