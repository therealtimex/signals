// @vitest-environment happy-dom

import { act, cloneElement, createElement, type ComponentProps, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/analytics/overview/route";
import { AnalyticsDashboard } from "@/app/dashboard/analytics/analytics-dashboard";
import { AreaChartCard } from "@/components/charts/area-chart-card";
import { axisCount, barNames } from "@/components/charts/axis-label";
import { BarChartCard } from "@/components/charts/bar-chart-card";
import { DonutChartCard } from "@/components/charts/donut-chart-card";
import { ChartContainer, ChartTooltipContent } from "@/components/ui/chart";
import { db } from "@/lib/db/client";
import { PLATFORMS } from "@/lib/db/platforms";
import { contactIdentities, contacts } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

// happy-dom has no layout, so the charts get a size here. Everything else of Recharts is real.
vi.mock("recharts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("recharts")>()),
  ResponsiveContainer: ({ children }: { children: ReactElement<{ width: number; height: number }> }) =>
    cloneElement(children, { width: chartWidth, height: 250 }),
}));
let chartWidth = 600;

const daysAgo = (days: number) => Math.floor(Date.now() / 1000) - days * 86_400;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetCoreTables();
  // Letters as wide as on a screen: Recharts leaves out labels that don't fit. It keeps the width of a
  // text it has measured once, so this holds from the first test on.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, (this.textContent ?? "").length * 7, 14);
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  chartWidth = 600;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

const card = (title: string) =>
  [...container.querySelectorAll<HTMLElement>('[data-slot="card"]')].find(
    (element) => element.querySelector('[data-slot="card-title"]')?.textContent === title
  )!;
const ticks = (element: HTMLElement, axis: "xAxis" | "yAxis") =>
  [...element.querySelectorAll(`.recharts-${axis} .recharts-cartesian-axis-tick-value`)].map((tick) => tick.textContent);

describe("AnalyticsDashboard Overview tab", () => {
  const requests: URL[] = [];

  async function open() {
    requests.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      const url = new URL(path, "http://localhost");
      requests.push(url);
      return GET(new NextRequest(url));
    }));
    await act(async () => root.render(createElement(AnalyticsDashboard)));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  function addContact(id: string, createdAt: number, enrichmentScore = 0) {
    db.insert(contacts).values({ id, name: `Example ${id}`, createdAt, enrichmentScore }).run();
  }

  it("labels each score range and numbers the other axis", async () => {
    [10, 30, 50, 70, 90, 95].forEach((score, index) => addContact(`c${index}`, daysAgo(1), score));

    await open();

    const distribution = card("Enrichment Score Distribution");
    expect(ticks(distribution, "xAxis")).toEqual(["0-20", "21-40", "41-60", "61-80", "81-100"]);
    expect(ticks(distribution, "yAxis")).toContain("2");
  });

  it("asks for the days of the reader and names what a point stands for", async () => {
    addContact("recent", daysAgo(1));

    await open();

    expect(requests).toHaveLength(1);
    expect(requests[0].searchParams.get("timeZone")).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(card("Contact Growth").textContent).toContain("New contacts per day");
    expect(ticks(card("Contact Growth"), "xAxis").every((label) => /^\d\d-\d\d$/.test(label ?? ""))).toBe(true);
  });

  it("keeps the year when a point stands for a month", async () => {
    addContact("old", daysAgo(900));
    vi.stubGlobal("fetch", vi.fn(async () => GET(new NextRequest("http://localhost/api/analytics/overview?range=all"))));

    await act(async () => root.render(createElement(AnalyticsDashboard)));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(card("Contact Growth").textContent).toContain("New contacts per month");
    expect(ticks(card("Contact Growth"), "xAxis").every((label) => /^\d{4}-\d\d$/.test(label ?? ""))).toBe(true);
  });

  it("names every platform once, outside the part of the card that has a fixed height", async () => {
    addContact("everywhere", daysAgo(1));
    for (const platform of PLATFORMS) {
      db.insert(contactIdentities)
        .values({ id: `identity-${platform}`, contactId: "everywhere", platform, platformUserId: `example-${platform}` })
        .run();
    }

    await open();

    const names = [...card("Platform Mix").querySelectorAll("li")].map((item) => item.textContent);
    expect([...names].sort()).toEqual([...PLATFORMS].sort());
    expect(card("Platform Mix").querySelector('[data-slot="chart"] li')).toBeNull();
  });
});

describe("chart cards", () => {
  const show = (element: ReactElement) => act(async () => root.render(element));
  const bars = (data: Record<string, unknown>[], layout?: "vertical") =>
    createElement(BarChartCard, {
      title: "Example", data, layout, xAxisKey: "name",
      dataKeys: [{ key: "value", label: "Value", color: "var(--chart-1)" }],
      yAxisFormatter: (value: number) => `${value} s`,
    });

  it("shortens only a whole date", async () => {
    await show(bars(["2026-12-31", "2026-W52", "contact-research", "0-20"].map((name) => ({ name, value: 4 }))));
    expect(ticks(container, "xAxis")).toEqual(["12-31", "2026-W52", "contact-research", "0-20"]);
    expect(ticks(container, "yAxis")).toContain("4 s");
  });

  it("names lying bars on the left and numbers them below", async () => {
    await show(bars([{ name: "agent", value: 4 }, { name: "sync", value: 2 }], "vertical"));
    expect(ticks(container, "yAxis")).toEqual(["agent", "sync"]);
    expect(ticks(container, "xAxis")).toContain("4 s");
  });

  it("shortens a long name of a lying bar in the middle and makes room for it", async () => {
    await show(bars(["example-model-large-2026-10-22", "example-model-large-2026-06-20", "twenty-letters-name-"]
      .map((name) => ({ name, value: 4 })), "vertical"));
    expect(ticks(container, "yAxis")).toEqual(["example-mo…026-10-22", "example-mo…026-06-20", "twenty-letters-name-"]);
    const left = (label: Element) => Number(label.getAttribute("x"));
    const labels = [...container.querySelectorAll(".recharts-yAxis .recharts-cartesian-axis-tick-value")];
    expect(labels.every((label) => left(label) >= 140)).toBe(true);
  });

  it("gives each name of the legend the colour of its part", async () => {
    await show(createElement(DonutChartCard, { title: "Example", data: [{ name: "x", value: 1 }, { name: "gmail", value: 2 }] }));
    const colours = [...container.querySelectorAll<HTMLElement>("li > span[aria-hidden]")].map((mark) => mark.style.backgroundColor);
    expect(colours).toEqual(["var(--chart-1)", "var(--chart-2)"]);
  });
});

describe("the tooltip of a chart", () => {
  it("shows 0 like any other number, and nothing where there is no value", async () => {
    const payload = [0, 1_200, undefined].map((value, index) => ({ name: `row-${index}`, dataKey: `row-${index}`, value, payload: {} }));
    await act(async () => root.render(createElement(
      ChartContainer,
      { config: {} } as ComponentProps<typeof ChartContainer>,
      createElement(ChartTooltipContent, { active: true, payload: [...payload, { ...payload[1], type: "none" }] }),
    )));
    expect([...container.querySelectorAll("span.font-mono")].map((number) => number.textContent)).toEqual(["0", (1_200).toLocaleString()]);
    expect(container.textContent).toContain("row-2");
  });
});

describe("the names of lying bars", () => {
  it.each([
    ["two models of one provider and day", ["anthropic:claude-opus-4-20250514", "anthropic:claude-sonnet-4-20250514"], ["claude-opus-4", "claude-sonnet-4"]],
    ["three sizes of a model", ["openai:gpt-4.1-2025-04-14", "openai:gpt-4.1-mini-2025-04-14", "openai:gpt-4.1-nano-2025-04-14"], ["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano"]],
    ["two versions of a model", ["example-model-large-2026-10-22", "example-model-large-2026-06-20"], ["example-mo…026-10-22", "example-mo…026-06-20"]],
    ["wide letters", ["GEMMA-3-27B-IT-GGUF-EXAMPLE"], ["GEMMA-…AMPLE"]],
    ["an emoji at the cut", ["abcdefgh🚀ijklmnop🚀rstuvwx"], ["abcdefgh🚀…🚀rstuvwx"]],
  ])("differ for %s", (_name, values, names) => {
    expect(values.map(barNames(values))).toEqual(names);
  });

  it("are all there for 25 bars", async () => {
    const names = Array.from({ length: 25 }, (_, i) => `kind-${i}`);
    await act(async () => root.render(createElement(BarChartCard, {
      title: "Example", xAxisKey: "name", layout: "vertical", data: names.map((name) => ({ name, value: 3 })),
      dataKeys: [{ key: "value", label: "Value", color: "var(--chart-1)" }],
    })));
    expect(ticks(container, "yAxis")).toEqual(names);
    expect(container.querySelector<HTMLElement>('[data-slot="chart"]')!.style.height).toBe("540px");
  });
});

describe("the numbers of a chart", () => {
  it("are whole below lying bars, too", () => {
    act(() => root.render(createElement(BarChartCard, {
      title: "Example", xAxisKey: "name", layout: "vertical", data: [{ name: "comment", value: 1 }],
      dataKeys: [{ key: "value", label: "Value", color: "var(--chart-1)" }],
    })));
    expect(ticks(container, "xAxis")).toEqual(["0", "1", "2", "3", "4"]);
  });

  it.each([0.006, 0.05, 0.3])("keep their $ beside a chart of up to $%d", (most) => {
    act(() => root.render(createElement(AreaChartCard, {
      title: "Example", xAxisKey: "date", data: [{ date: "2026-12-30", cost: 0 }, { date: "2026-12-31", cost: most }],
      dataKeys: [{ key: "cost", label: "Cost", color: "var(--chart-1)" }], yAxisFormatter: (value: number) => `$${value}`,
    })));
    const numbers = [...container.querySelectorAll(".recharts-yAxis .recharts-cartesian-axis-tick-value")];
    expect(numbers.length).toBeGreaterThan(3);
    // A number ends at its x and is 7 pixels wide for each character.
    expect(numbers.filter((number) => Number(number.getAttribute("x")) < number.textContent!.length * 7)).toEqual([]);
  });
});

describe("the numbers beside standing bars", () => {
  it.each([
    [14_700, ["0", "4K", "8K", "12K", "16K"]],
    [1, ["0", "1", "2", "3", "4"]],
  ])("fit and are whole for up to %d contacts", (most, numbers) => {
    act(() => root.render(createElement(BarChartCard, {
      title: "Example", xAxisKey: "name", data: [{ name: "0-20", value: most }],
      dataKeys: [{ key: "value", label: "Value", color: "var(--chart-1)" }],
    })));
    expect(ticks(container, "yAxis")).toEqual(numbers);
  });

  it("aren't rounded", () => {
    expect([0.5, 999, 1_250, 12_500, 1_750_000].map(axisCount)).toEqual(["0.5", "999", "1.25K", "12.5K", "1.75M"]);
  });
});

describe("the names below standing bars", () => {
  function draw(names: string[]) {
    // The room in a card in a window of 320 px.
    chartWidth = 222;
    act(() => root.render(createElement(BarChartCard, {
      title: "Example", xAxisKey: "name", data: names.map((name) => ({ name, value: 3 })),
      dataKeys: [{ key: "value", label: "Value", color: "var(--chart-1)" }],
    })));
    return { labels: ticks(container, "xAxis"), angle: container.querySelector(".recharts-xAxis text[transform]")?.getAttribute("transform")?.match(/rotate\((-\d+)/)?.[1] };
  }

  it("are all there on a small phone", () => {
    const scores = ["0-20", "21-40", "41-60", "61-80", "81-100"];
    expect(draw(scores)).toEqual({ labels: scores, angle: "-35" });
    const types = ["agent", "enrich", "prune", "search", "sequence", "sync"];
    expect(draw(types)).toEqual({ labels: types, angle: "-60" });
    expect(draw(["agent", "sequence"])).toEqual({ labels: ["agent", "sequence"], angle: "-60" });
  });

  it("are left out where they are days or weeks in a row", () => {
    const days = Array.from({ length: 30 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`);
    const shown = draw(days);
    expect(shown.angle).toBeUndefined();
    expect(shown.labels.length).toBeGreaterThan(1);
    expect(shown.labels.length).toBeLessThan(10);
    expect(draw(Array.from({ length: 13 }, (_, i) => `2026-W${i + 10}`)).labels.length).toBeLessThan(6);
  });
});
