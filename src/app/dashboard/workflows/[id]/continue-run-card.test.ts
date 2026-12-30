// @vitest-environment happy-dom

/** Continuing a run on its page, and how the two pages name each other (#850). */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowRunWithSteps } from "@/lib/db/types";
import type { Continuation } from "@/lib/workflows/continuation";
import { WorkflowRunLive } from "./workflow-run-live";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh: vi.fn() }) }));

describe("the card that continues a run", () => {
  let container: HTMLDivElement;
  let root: Root;
  let answer: Response;
  const posted: string[] = [];

  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    posted.length = 0;
    push.mockClear();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response("{}", { status: 503 });
      posted.push(url);
      return answer;
    }));
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function show(continuation: Partial<Continuation>) {
    const initialRun = {
      id: "run-1", workflowType: "agent", status: "cancelled", processedItems: 0, successItems: 0, skippedItems: 0,
      errorItems: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, result: "{}", config: "{}", errors: "[]", steps: [],
    } as unknown as WorkflowRunWithSteps;
    await act(async () => root.render(createElement(WorkflowRunLive, {
      initialRun,
      initialAgentThread: { state: "available", threadPath: "/workspace/signals/t/thread-1" },
      initialContinuation: { earlier: null, next: null, offer: null, ...continuation },
    })));
  }
  const card = () => container.querySelector('[data-testid="continue-run-card"]');
  const click = (label: string, within: ParentNode = document) => act(async () => {
    [...within.querySelectorAll("button")].find((button) => button.textContent === label)!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const question = () => document.querySelector('[role="alertdialog"]')!;

  it("asks first, says what the new run will do, and then opens it", async () => {
    answer = new Response(JSON.stringify({ workflowRunId: "run-2" }));
    await show({ offer: { canContinue: true } });
    await click("Continue");
    expect(question().textContent).toContain("with the same input, normally in the same conversation");
    await click("Back", question());
    expect(posted).toEqual([]);
    await click("Continue");
    await click("Continue", question());
    expect(posted).toEqual(["/api/workflows/run-1/continue"]);
    expect(push).toHaveBeenCalledWith("/dashboard/workflows/run-2");
  });

  it("says why it was refused, and links to the run that is under way", async () => {
    answer = new Response(JSON.stringify({ error: "Another run works on it.", underWayRunId: "run-3" }), { status: 409 });
    await show({ offer: { canContinue: true } });
    await click("Continue");
    await click("Continue", question());
    expect(card()!.querySelector('[role="alert"]')!.textContent).toContain("Another run works on it.");
    expect(card()!.querySelector("a")!.getAttribute("href")).toBe("/dashboard/workflows/run-3");
    expect(push).not.toHaveBeenCalled();
  });

  it("keeps the button for the focus while Signals starts the run, and asks nothing then", async () => {
    let refuse = (_: Response) => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (refuse = resolve))));
    await show({ offer: { canContinue: true } });
    await click("Continue");
    await click("Continue", question());
    const button = card()!.querySelector("button")!;
    expect(button.textContent).toBe("Starting…");
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    await click("Starting…");
    expect(question()).toBeNull();
    await act(async () => refuse(new Response(JSON.stringify({ error: "Not now." }), { status: 409 })));
    expect(card()!.querySelector("button")).toBe(button);
    expect(button.textContent).toBe("Continue");
  });

  it("shows a reason in place of the button, and nothing when there is nothing to say", async () => {
    await show({ offer: { canContinue: false, reason: "This kind of run can't be continued." } });
    expect(card()!.textContent).toBe("This kind of run can't be continued.");
    await show({});
    expect(card()).toBeNull();
  });

  it("names the run before and the run after, and how each stands", async () => {
    await show({ earlier: { id: "run-0", end: "has failed" }, next: { id: "run-2", end: "is under way" } });
    expect(card()!.textContent).toContain("This run continues an earlier one, which has failed.");
    expect(card()!.textContent).toContain("A later run continues this one. It is under way.");
    expect([...card()!.querySelectorAll("a")].map((link) => link.getAttribute("href")))
      .toEqual(["/dashboard/workflows/run-0", "/dashboard/workflows/run-2"]);
    expect(card()!.querySelector("button")).toBeNull();
  });
});
