// @vitest-environment happy-dom

/** The agent's summary on the page of a run (#553). */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getProgress } from "@/app/api/workflows/[id]/progress/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact } from "@/lib/db/queries/contacts";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import {
  DISPATCH_LOST_SCOPED_SUMMARY,
  DISPATCH_LOST_SUMMARY,
  TERMINAL_RUN_TIMEOUT_SUMMARY,
} from "@/lib/rtx/workflow-run-watchdog-markers";
import { resetCoreTables } from "@/test/db";
import { WorkflowRunLive } from "./workflow-run-live";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

const TITLE = "What the agent reported";
let container: HTMLDivElement;
let root: Root;
/** The height of the whole text and of the part on the screen, which happy-dom doesn't know. */
let heights = { whole: 100, shown: 100 };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetCoreTables();
  heights = { whole: 100, shown: 100 };
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly onResize: () => void) {}
    observe() { this.onResize(); }
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => heights.whole);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => heights.shown);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const id = /\/api\/workflows\/([^/]+)\/progress$/.exec(String(url))?.[1];
    return id
      ? getProgress(new Request("http://localhost"), { params: Promise.resolve({ id }) })
      : new Response("{}", { status: 404 });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const newRun = (config: Record<string, unknown> = {}, workflowType: "agent" | "search" = "agent") =>
  createWorkflowRun({ workflowType, status: "running", startedAt: 1_800_000_000, config: JSON.stringify(config) }).id;
const finish = (runId: string, summary?: string, more: Record<string, unknown> = {}) =>
  invokeAgentTool("complete_workflow_run", { runId, status: "completed", ...(summary === undefined ? {} : { summary }), ...more });
const show = (runId: string) => act(async () => root.render(createElement(WorkflowRunLive, {
  key: getWorkflowRun(runId)!.updatedAt + String(getWorkflowRun(runId)!.result),
  initialRun: getWorkflowRun(runId)!, initialAgentThread: { state: "none", threadPath: null },
})));
const part = (id: string) => container.querySelector(`[data-testid="${id}"]`);
const words = () => part("run-summary-reported")?.textContent;
const button = () => part("run-summary")?.querySelector("button");

it("has the business email part below the summary (#385)", async () => {
  const runId = newRun();
  updateWorkflowRun(runId, { status: "completed", result: JSON.stringify({ emailDiscovery: { outcome: "not_attempted", pages: [] } }) });
  await show(runId);
  expect(part("run-email-outcome")?.textContent).toContain("names no page on which it looked for an email address");
});

describe("the agent's summary on the page of a run", () => {
  it.each(["agent", "search"] as const)("shows it as plain text in a run of the kind %s", async (kind) => {
    const text = "Two contacts checked.\n  - Ada: **no** reply\n<b>Bo</b> [link](https://example.com)";
    const runId = newRun({}, kind);
    await finish(runId, `\n${text}\n`);
    await show(runId);
    expect(part("run-summary")!.querySelector("h2")!.textContent).toBe(TITLE);
    expect(words()).toBe(text);
    expect(part("run-summary-reported")!.children).toHaveLength(0);
    expect(part("run-summary-reported")!.className).toMatch(/whitespace-pre-wrap.*wrap-anywhere/);
  });

  it.each([undefined, "", " \n\t ", "\u200B"])("shows nothing for %j", async (summary) => {
    const runId = newRun();
    await finish(runId, summary);
    await show(runId);
    expect(part("run-summary")).toBeNull();
  });

  it("shows nothing for a result that isn't readable or whose summary is no text", async () => {
    const runId = newRun();
    for (const result of ["{", "null", '{"summary":{"added":3}}', '{"summary":7}']) {
      updateWorkflowRun(runId, { result });
      await show(runId);
      expect(part("run-summary")).toBeNull();
    }
  });

  it("appears when the page learns that the run has ended", async () => {
    vi.useFakeTimers();
    const runId = newRun();
    await show(runId);
    expect(part("run-summary")).toBeNull();
    await finish(runId, "Done after all.");
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(words()).toBe("Done after all.");
  });

  it("shows the corrected one after a second end", async () => {
    const runId = newRun();
    await finish(runId, "The browser was signed out.", { status: "failed" });
    await show(runId);
    expect(words()).toBe("The browser was signed out.");
    await finish(runId, "Signed in again. All done.");
    await show(runId);
    expect(words()).toBe("Signed in again. All done.");
  });

  it.each([DISPATCH_LOST_SUMMARY, DISPATCH_LOST_SCOPED_SUMMARY, TERMINAL_RUN_TIMEOUT_SUMMARY])(
    "doesn't pass off a sentence of Signals as the agent's: %s",
    async (summary) => {
      const runId = newRun();
      updateWorkflowRun(runId, { status: "failed", errors: JSON.stringify([summary]), result: JSON.stringify({ summary, timedOut: true }) });
      await show(runId);
      expect(part("run-summary")).toBeNull();
      expect(container.textContent).toContain("Errors");

      await finish(runId, "I was still at work.");
      await show(runId);
      expect(words()).toBe("I was still at work.");
    },
  );

  it("keeps the numbers of a Snowball run apart from the agent's words", async () => {
    const runId = newRun({ networkSnowball: { version: 1 } }, "search");
    const contactId = createContact({ name: "Ada Probe" }).id;
    await finish(runId, "One person found.\n3 discovered elsewhere", { createdContactIds: [contactId] });
    await show(runId);
    expect(words()).toBe("One person found.\n3 discovered elsewhere");
    expect(part("run-summary-counted")!.textContent)
      .toBe("Counted by Signals: 1 discovered · 1 committed · 0 awaiting verification");

    // Without words of the agent, its name isn't there either.
    const wordless = newRun({ networkSnowball: { version: 1 } }, "search");
    await finish(wordless, undefined, { createdContactIds: [contactId] });
    await show(wordless);
    expect(words()).toBeUndefined();
    expect(part("run-summary")!.textContent).toMatch(/^SummaryCounted by Signals: 1 discovered/);
  });

  it.each([
    ["summary", { summary: "Two people found." }],
    ["result.summary", { result: { summary: "Two people found." } }],
  ])("keeps the agent's words from %s when a second end of a Snowball run has none, and counts anew", async (_field, first) => {
    const runId = newRun({ networkSnowball: { version: 1 } }, "search");
    const [ada, bo] = ["Ada Probe", "Bo Probe"].map((name) => createContact({ name }).id);
    await finish(runId, undefined, { createdContactIds: [ada], ...first });
    await finish(runId, undefined, { createdContactIds: [ada, bo] });
    await show(runId);
    expect(words()).toBe("Two people found.");
    expect(part("run-summary-counted")!.textContent)
      .toBe("Counted by Signals: 2 discovered · 2 committed · 0 awaiting verification");
    await finish(runId, "Two people, both checked.");
    await show(runId);
    expect(words()).toBe("Two people, both checked.");
  });

  it("knows the numbers of a Snowball run whose checks weren't finished", async () => {
    const runId = newRun({ networkSnowball: { version: 1 } }, "search");
    const line = "3 discovered · 1 committed · 1 awaiting verification · 1 not checked";
    updateWorkflowRun(runId, { status: "completed", result: JSON.stringify({ summary: `One person found.\n${line}`, snowballCandidates: {} }) });
    await show(runId);
    expect(words()).toBe("One person found.");
    expect(part("run-summary-counted")!.textContent).toBe(`Counted by Signals: ${line}`);
  });

  it("takes such numbers for the agent's words in a Snowball run that Signals didn't count", async () => {
    const runId = newRun({ networkSnowball: { version: 1 } }, "search");
    const line = "3 discovered · 1 committed · 1 awaiting verification";
    updateWorkflowRun(runId, { status: "completed", result: JSON.stringify({ summary: line }) });
    await show(runId);
    expect(words()).toBe(line);
    expect(part("run-summary-counted")).toBeNull();
  });

  it("takes such numbers for the agent's words in a run of another kind", async () => {
    const runId = newRun();
    await finish(runId, "3 discovered · 2 committed · 1 awaiting verification", { result: { snowballCandidates: { discovered: 3 } } });
    await show(runId);
    expect(words()).toBe("3 discovered · 2 committed · 1 awaiting verification");
    expect(part("run-summary-counted")).toBeNull();
  });

  it("cuts a long one, with a button for the rest", async () => {
    const text = "One more line of the report.\n".repeat(60).trim();
    const runId = newRun();
    await finish(runId, text);
    heights = { whole: 1200, shown: 200 };
    await show(runId);
    expect(part("run-summary-reported")!.className).toContain("line-clamp-10");
    expect(button()!.textContent).toBe("Show all");
    expect(button()!.getAttribute("aria-expanded")).toBe("false");
    await act(async () => button()!.click());
    expect(part("run-summary-reported")!.className).not.toContain("line-clamp");
    expect(button()!.textContent).toBe("Show less");
    await act(async () => button()!.click());
    expect(button()!.textContent).toBe("Show all");
  });

  it("has no button when all of it is on the screen", async () => {
    const runId = newRun();
    await finish(runId, "Short.");
    await show(runId);
    expect(button()).toBeNull();
  });
});
