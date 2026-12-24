// @vitest-environment happy-dom

/** What a person reads and presses to have all contacts worked through (#183). */
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivateDialog, ActivateDialogPipelineBacklog } from "./activate-dialog";
import { ArchivePipelineFollowUp } from "./archive-pipeline-follow-up";
import { PipelineRunCard } from "./[id]/pipeline-run-card";
import { parsePipelineRunContext } from "./[id]/pipeline-run-context";
import { WorkflowRunLive } from "./[id]/workflow-run-live";
import type { WorkflowRunWithSteps } from "@/lib/db/types";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh: vi.fn() }) }));

let container: HTMLDivElement;
let root: Root;
const text = () => container.textContent ?? "";
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === name);
const render = (element: ReactElement) => act(async () => root.render(element));
const click = (element: Element | undefined | null) => act(async () => (element as HTMLElement).click());
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  push.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("after an X archive import", () => {
  function stubServer(backlogTotal: number, hasXAccount = true, batchSize = 20) {
    let due = backlogTotal;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return json({ workflowRunId: "run-1" });
      if (url.includes("/backlog")) {
        const answer = json({ backlogTotal: due, batchSize, hasXAccount });
        due += 5; // More come due as soon as the page has counted.
        return answer;
      }
      return json({ data: [{ id: "tpl", name: "Contact profile pipeline" }] });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const sent = (fetchMock: ReturnType<typeof stubServer>) =>
    JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === "POST")![1]!.body));

  it("names the number before the press and has all contacts worked through", async () => {
    const fetchMock = stubServer(120);
    await render(createElement(ArchivePipelineFollowUp, { importCount: 1, onError: vi.fn() }));

    expect(fetchMock.mock.calls[1][0]).toBe("/api/workflows/templates/tpl/backlog?platform=x&maxEnrichmentScore=40");
    expect(text()).toContain("120 X contacts need profile work");
    expect(text()).toContain("writes a persona for each contact that has none");
    expect(text()).not.toContain("many hours");
    expect(text()).not.toContain("No X account");

    await click(button("Work through all 120"));
    expect(sent(fetchMock)).toEqual({
      config: { filters: { platform: "x", maxEnrichmentScore: 40 }, batchSize: 50, scheduleDrain: true, maxContacts: 120 },
    });
    expect(push).toHaveBeenCalledWith("/dashboard/workflows/run-1");
  });

  it.each([
    ["the template's size", 20, 20],
    ["no more than a batch can take", 80, 50],
  ])("still does only the first batch when asked to, with the number on the button: %s", async (_case, size, shown) => {
    const fetchMock = stubServer(120, true, size);
    await render(createElement(ArchivePipelineFollowUp, { importCount: 1, onError: vi.fn() }));
    await click(button(`Only the first ${shown}`));
    expect(sent(fetchMock)).toEqual({
      config: { filters: { platform: "x", maxEnrichmentScore: 40 }, batchSize: shown, scheduleDrain: false },
    });
  });

  it("warns about many contacts and about the missing X account", async () => {
    stubServer(401, false);
    await render(createElement(ArchivePipelineFollowUp, { importCount: 1, onError: vi.fn() }));
    expect(text()).toContain("All 401 contacts can take many hours.");
    expect(text()).toContain("No X account is connected, so Signals reads the public X pages one by one.");
  });

  it("offers nothing when no contact needs work", async () => {
    stubServer(0);
    await render(createElement(ArchivePipelineFollowUp, { importCount: 1, onError: vi.fn() }));
    expect(container.innerHTML).toBe("");
  });
});

describe("the gallery dialog", () => {
  const dialog = (backlogTotal: number, isWholeBacklog = false, onWholeBacklogChange = vi.fn()) =>
    createElement(ActivateDialogPipelineBacklog, {
      backlog: { backlogTotal, batchSize: 20, hasXAccount: false },
      backlogLoading: false, pipelineRunDisabled: false, pipelineBatchSize: 20, pipelineBatchMax: 50,
      isWholeBacklog, onBatchSizeChange: vi.fn(), onWholeBacklogChange,
    });

  it("offers all contacts with their number, off by default", async () => {
    const onChange = vi.fn();
    await render(dialog(450, false, onChange));
    const control = container.querySelector("#pipeline-whole-backlog");
    expect(control?.getAttribute("aria-checked")).toBe("false");
    expect(text()).toContain("Go on until all 450 are done");
    expect(text()).toContain("All 450 contacts can take many hours.");
    expect(text()).toContain("No X account is connected");
    await click(control);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("offers it only when one batch is not enough", async () => {
    await render(dialog(20));
    expect(container.querySelector("#pipeline-whole-backlog")).toBeNull();
  });

  it.each([
    ["sends the number at the switch when it is on", true, { batchSize: 20, scheduleDrain: true, maxContacts: 120 }],
    ["sends no choice and no number when it is off", false, { batchSize: 20 }],
  ])("%s", async (_case, isOn, config) => {
    let due = 120;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return json({ workflowRunId: "run-1" }, 201);
      const answer = json(url.includes("/backlog") ? { backlogTotal: due, batchSize: 20, hasXAccount: true } : {});
      due += 5; // More come due as soon as the page has counted.
      return answer;
    });
    vi.stubGlobal("fetch", fetchMock);
    await render(createElement(ActivateDialog, {
      template: {
        id: "tpl", name: "Contact profile pipeline", description: "", templateType: "enrichment",
        systemPrompt: null, targetPersona: null,
        config: JSON.stringify({ pipeline: {
          version: 2, planner: "contact_profile", steps: [{ id: "persona", executor: "llm", handler: "generate_persona" }],
        } }),
      },
      open: true, onClose: vi.fn(),
    }));
    expect(document.body.textContent).toContain("Go on until all 120 are done");

    if (isOn) await click(document.body.querySelector("#pipeline-whole-backlog"));
    await click([...document.body.querySelectorAll("button")].find((entry) => /^Run/.test(entry.textContent?.trim() ?? "")));

    const [url, init] = fetchMock.mock.calls.find(([, options]) => options?.method === "POST")!;
    expect(url).toBe("/api/workflows/templates/tpl/run");
    expect(JSON.parse(String(init!.body)).config).toEqual(config);
  });
});

describe("the page of a run", () => {
  const card = (status: string, config: Record<string, unknown>, result: unknown = {}) =>
    createElement(PipelineRunCard, {
      runId: "run-1", status,
      context: parsePipelineRunContext({
        config: JSON.stringify({
          pipeline: {}, backlogTotal: 120, batchSize: 50, chain: { batch: 1, batches: 3, total: 120 }, ...config,
        }),
        result: JSON.stringify(result),
      })!,
    });
  const result = (continuation: unknown) => ({
    processed: 50, profilesHydrated: 40, avatarsUpdated: 30, personasGenerated: 20, remainingBacklog: 70, continuation,
  });

  it("stops once, and says that it is stopping", async () => {
    const fetchMock = vi.fn(async () => json({ status: "stopping", workflowRunId: "run-1" }, 202));
    vi.stubGlobal("fetch", fetchMock);
    await render(card("running", {}));
    expect(text()).toContain("Batch 1 of 3 · Processing 50 of 120");

    await click(button("Stop"));
    expect(fetchMock).toHaveBeenCalledWith("/api/workflows/run-1/stop", { method: "POST" });
    expect(button("Stopping…")?.disabled).toBe(true);
    await click(button("Stopping…"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("still says so after the page is loaded again", async () => {
    await render(card("running", { stopRequestedAt: 1 }));
    expect(button("Stopping…")?.disabled).toBe(true);
  });

  it("opens the next batch when that one was stopped", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ status: "stopping", workflowRunId: "run-2" }, 202)));
    await render(card("running", {}));
    await click(button("Stop"));
    expect(push).toHaveBeenCalledWith("/dashboard/workflows/run-2");

    // The page of that batch shows its own state.
    await render(createElement(PipelineRunCard, {
      runId: "run-2", status: "running",
      context: parsePipelineRunContext({ config: JSON.stringify({ pipeline: {} }), result: "{}" })!,
    }));
    expect(button("Stop")?.disabled).toBe(false);
  });

  it("shows a refusal and can be pressed again", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "This run has already ended" }, 409)));
    await render(card("running", {}));
    await click(button("Stop"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("This run has already ended");
    expect(button("Stop")?.disabled).toBe(false);
  });

  it("links the next batch, or says why there is none", async () => {
    await render(card("completed", {}, result({
      outcome: "continued", remaining: 70, nextRunId: "run-2", message: "Goes on with batch 2 of 3. 70 contacts are left.",
    })));
    expect(text()).toContain("Goes on with batch 2 of 3.");
    expect(container.querySelector("a")?.getAttribute("href")).toBe("/dashboard/workflows/run-2");
    expect(button("Stop")).toBeUndefined();

    await render(card("completed", {}, result({ outcome: "stopped", remaining: 70, message: "Stopped, because X said no." })));
    expect(text()).toContain("Stopped, because X said no.");
    expect(container.querySelector("a")).toBeNull();
  });

  it("shows older runs and broken-off runs without a promise", async () => {
    await render(card("completed", { chain: undefined }, result(undefined)));
    expect(text()).toContain("Processed 50");
    expect(text()).not.toContain("Batch");
    await render(card("failed", {}));
    expect(text()).toContain("This run was to process 50 of 120.");
  });

  describe("that failed", () => {
    const page = (errors: string[], result: unknown = {}, config: unknown = { pipeline: {} }) =>
      createElement(WorkflowRunLive, {
        initialAgentThread: { state: "none", threadPath: null },
        initialRun: {
          id: "run-1", workflowType: "enrich", status: "failed", steps: [], totalItems: 50, processedItems: 2,
          successItems: 2, skippedItems: 0, errorItems: 1, inputTokens: 0, outputTokens: 0, costUsd: 0,
          config: JSON.stringify(config), errors: JSON.stringify(errors), result: JSON.stringify(result),
        } as unknown as WorkflowRunWithSteps,
      });

    // The text of the page, so without the hover text that a phone can't show.
    it("says why, and how to go on, in full", async () => {
      const message = "This batch could not start: fetch failed. 5 contacts are left. " +
        'Run this workflow again to go on. If "Go on until all are done" is shown, switch it on.';
      await render(page(["This batch could not start: fetch failed"], {
        continuation: { outcome: "stopped", remaining: 5, message },
      }));
      expect(text()).toContain(message);
    });

    it("shows an unknown error in full, and keeps it short for runs of agents", async () => {
      const error = "Personas can't be written, because no model is set for this workspace in RealTimeX. Choose one there.";
      await render(page([error]));
      expect(text()).toContain(error);
      await render(page([error], {}, {}));
      expect(text()).not.toContain(error);
    });
  });

  it("is not shown for runs of agents", () => {
    expect(parsePipelineRunContext({ config: "{}", result: "{}" })).toBeNull();
  });
});
