// @vitest-environment happy-dom

/** Cancelling on the page of a run that an agent works on, and what the page says afterwards (#850). */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowRunWithSteps } from "@/lib/db/types";
import type { WorkflowRunProposalSummary } from "@/lib/writing/workflow-run-proposals";
import { WorkflowRunLive } from "./workflow-run-live";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

const AT_WORK = { _runThread: { number: 1, claimedAt: 1 }, rtxWorkspaceSlug: "signals", rtxThreadSlug: "thread-1" };
const handedOver = (state: string) => ({
  ...AT_WORK,
  rtxTerminalLifecycle: {
    version: 1,
    dispatch: {
      generation: 1, attempt: 1, state, startedAt: 1,
      routing: { runId: "run-1", workspaceSlug: "signals", threadSlug: "thread-1", briefPath: "brief.md", message: "" },
    },
    cleanup: { requested: false, state: "not_requested", reason: "workflow_completed_resumable", attempt: 0 },
  },
});
const CANCELLED = ["Cancelled after the run was handed to an agent."];

describe("the page of a run that an agent works on", () => {
  let container: HTMLDivElement;
  let root: Root;
  let answer: () => Promise<Response>;
  let sent: Array<{ url: string; body: unknown }>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    sent = [];
    answer = async () => new Response(JSON.stringify({ status: "cancelled", agent: "ended" }));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response("{}", { status: 503 });
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return answer();
    }));
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function show(status: string, more: { config?: object; errors?: string[]; agents?: string[]; drafts?: number } = {}) {
    const run = {
      id: "run-1", templateId: "template-1", workflowType: "agent", status, totalItems: 0, processedItems: 0,
      successItems: 0, skippedItems: 0, errorItems: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, result: "{}",
      config: JSON.stringify(more.config ?? AT_WORK), errors: JSON.stringify(more.errors ?? []),
      steps: (more.agents ?? []).map((agent, stepIndex) => ({
        id: `step-${stepIndex}`, workflowRunId: "run-1", stepIndex, stepType: "tool_call", status: "completed",
        tool: "cancel_run", input: "{}", output: JSON.stringify({ agent }), createdAt: 1, durationMs: 0,
      })),
    } as unknown as WorkflowRunWithSteps;
    await act(async () => root.render(createElement(WorkflowRunLive, {
      initialRun: run,
      initialAgentThread: { state: "available", threadPath: "/workspace/signals/t/thread-1" },
      initialProposalSummary: { total: more.drafts ?? 0, pendingReview: more.drafts ?? 0 } as WorkflowRunProposalSummary,
    })));
  }
  const button = (label: string, within: ParentNode = container) =>
    [...within.querySelectorAll("button")].find((entry) => entry.textContent === label);
  const click = (target: HTMLElement | undefined) => act(async () => {
    expect(target).toBeDefined();
    target!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const dialog = () => {
    const question = document.querySelector('[role="alertdialog"]');
    expect(question).not.toBeNull();
    return question!;
  };
  const said = () => container.querySelector('[role="status"]')?.textContent;

  it("asks before it cancels, and then says that the session was ended", async () => {
    await show("running");
    await click(button("Cancel run"));
    expect(dialog().textContent).toContain("also if you are writing with the agent there");
    expect(dialog().textContent).toContain("may still go out");
    expect(sent).toEqual([]);
    await click(button("Back", dialog()));
    expect(sent).toEqual([]);

    await click(button("Cancel run"));
    await click(button("Cancel run", dialog()));
    expect(sent).toEqual([{ url: "/api/workflows/run-1/stop", body: { endAgentSession: true } }]);
    expect(said()).toBe("This run was cancelled, and the agent's session was ended.");
    expect(button("Try again")).toBeUndefined();
  });

  it.each([
    ["RealTimeX took the run", handedOver("accepted"), "An agent has this run."],
    ["Signals prepares it", AT_WORK, "Signals is handing this run to an agent, or doesn't know yet whether one has it."],
    ["it is on its way", handedOver("dispatching"), "Signals is handing this run to an agent, or doesn't know yet whether one has it."],
    ["RealTimeX didn't confirm it", handedOver("uncertain"), "Signals is handing this run to an agent, or doesn't know yet whether one has it."],
  ])("says who has the run when %s", async (_case, config, text) => {
    await show("running", { config });
    expect(said()).toBe(text);
    expect(button("Cancel run")).toBeDefined();
  });

  it("leaves a run that waits to the card of its own, also while it is being sent", async () => {
    await show("pending", { config: { ...AT_WORK, _waiting: { since: 1, behindRunId: null, claimedAt: 2, start: {} } } });
    expect(container.querySelector('[data-testid="waiting-run-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="agent-run-cancel-card"]')).toBeNull();
  });

  it("offers no other try when no session is recorded, because none could find it", async () => {
    await show("cancelled", { errors: CANCELLED, agents: ["no_session"] });
    expect(said()).toContain("didn't know which session the agent has, so it ended none");
    expect(said()).toContain("may still work on this run and store results");
    expect(button("Try again")).toBeUndefined();
  });

  it("offers another try when RealTimeX named the session after the last one", async () => {
    const config = { ...handedOver("accepted"), rtxRuntimeSessionId: "cli-agent:1" };
    await show("cancelled", { errors: CANCELLED, agents: ["no_session"], config });
    expect(said()).toContain("or try again");
    expect(button("Try again")).toBeDefined();
  });

  it.each([{ status: "cancelled" }, { status: "cancelled", agent: "gone" }])(
    "doesn't say that the session was ended when the answer is %j", async (body) => {
      answer = async () => new Response(JSON.stringify(body));
      await show("running");
      await click(button("Cancel run"));
      await click(button("Cancel run", dialog()));
      expect(said()).toContain("doesn't know whether the agent has stopped");
    });

  it("shows why the run couldn't be cancelled", async () => {
    answer = async () => new Response(JSON.stringify({ error: "Try again in a moment" }), { status: 409 });
    await show("running");
    await click(button("Cancel run"));
    await click(button("Cancel run", dialog()));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Try again in a moment");
    expect(button("Cancel run")?.disabled).toBe(false);
  });

  it.each([
    ["nothing was recorded", [], "doesn't know whether the agent has stopped, so it may still work and store results"],
    ["the last try didn't tell", ["shared", "unknown"], "doesn't know whether the agent has stopped"],
    ["another run has the conversation", ["shared"], "Another unfinished run uses the same conversation, so Signals doesn't end the session there while that run goes on"],
  ])("says what isn't known when %s, and asks again before another try", async (_case, agents, text) => {
    await show("cancelled", { errors: CANCELLED, agents });
    expect(said()).toContain(text);
    expect(said()).not.toContain("was ended");
    await click(button("Try again"));
    expect(dialog().textContent).toContain("also if you are writing with the agent there");
    expect(sent).toEqual([]);
    await click(button("Try again", dialog()));
    expect(said()).toBe("This run was cancelled, and the agent's session was ended.");
  });

  it.each([[1, "1 draft of this run waits"], [3, "3 drafts of this run wait"]])(
    "says that %i of its drafts stay", async (drafts, text) => {
      await show("cancelled", { errors: CANCELLED, agents: ["ended"], drafts });
      expect(container.textContent).toContain(text);
    });

  it.each([
    ["was cancelled while it waited", "cancelled", { errors: ["Cancelled while it waited."] }],
    ["has completed", "completed", {}],
    ["no agent has", "running", { config: {} }],
  ])("offers nothing for a run that %s", async (_case, status, more) => {
    await show(status, more);
    expect(button("Cancel run")).toBeUndefined();
    expect(button("Try again")).toBeUndefined();
  });
});
