// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EnrichCompanyButton } from "./enrich-company-button";

const idle = {
  status: "idle",
  workflowRunId: null,
  lastRunAt: null,
  fieldsUpdated: [],
  unresolvedFields: [],
  message: null,
};

describe("EnrichCompanyButton", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it.each([
    ["waits", { waiting: true }, "Waiting…", "/dashboard/workflows/run-1"],
    ["is at work", {}, "Enriching…", undefined],
  ])("says after a click when the run %s", async (_case, more, label, href) => {
    let started = false;
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        started = true;
        return new Response(JSON.stringify({ workflowRunId: "run-1" }), { status: 202 });
      }
      return new Response(JSON.stringify(
        started ? { ...idle, status: "pending", workflowRunId: "run-1", ...more } : idle,
      ));
    }));
    await act(async () => {
      root.render(createElement(EnrichCompanyButton, { orgId: "org-1" }));
      await settle();
    });
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Enrich company");

    await act(async () => { button.click(); await settle(); });
    expect(button.textContent).toBe(label);
    expect(button.disabled).toBe(true);
    expect(container.querySelector("a")?.getAttribute("href")).toBe(href);
    expect(container.textContent!.includes("waits for its turn")).toBe(href !== undefined);
  });
});
