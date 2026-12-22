// @vitest-environment happy-dom

import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/analytics/content/route";
import { AnalyticsDashboard } from "@/app/dashboard/analytics/analytics-dashboard";
import { db } from "@/lib/db/client";
import {
  contentItems,
  contentPosts,
  engagementMetrics,
  platformAccounts,
} from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

// The Radix select can't be driven in happy-dom; a native one keeps the dashboard's own state and
// requests real.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: { value: string; onValueChange: (v: string) => void; children: ReactNode }) =>
    createElement("select", { value, onChange: (e: { target: { value: string } }) => onValueChange(e.target.value) }, children),
  SelectContent: ({ children }: { children: ReactNode }) => createElement(Fragment, null, children),
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => createElement("option", { value }, children),
  SelectTrigger: () => null,
  SelectValue: () => null,
}));
// Recharts needs a layout; the ranked tables and stat cards under test don't.
vi.mock("@/components/charts/area-chart-card", () => ({ AreaChartCard: () => null }));
vi.mock("@/components/charts/bar-chart-card", () => ({ BarChartCard: () => null }));
vi.mock("@/components/charts/donut-chart-card", () => ({ DonutChartCard: () => null }));

const daysAgo = (days: number) => Math.floor(Date.now() / 1000) - days * 86_400;

type Counters = Partial<
  Record<"likes" | "comments" | "shares" | "retweets" | "quotes" | "impressions", number>
>;

function seedPost(id: string, accountId: string, title: string, snapshotAt: number, counters: Counters) {
  db.insert(contentItems).values({ id, title, contentType: "post", status: "published" }).run();
  db.insert(contentPosts)
    .values({ id: `${id}-post`, contentItemId: id, platformAccountId: accountId, status: "published" })
    .run();
  db.insert(engagementMetrics)
    .values({ id: `${id}-metric`, contentPostId: `${id}-post`, snapshotAt, ...counters })
    .run();
}

describe("AnalyticsDashboard Content tab", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetCoreTables();
    db.delete(platformAccounts).run();
    for (const platform of ["x", "facebook"] as const) {
      db.insert(platformAccounts)
        .values({ id: `acct-${platform}`, platform, displayName: platform, authType: "oauth" })
        .run();
    }
    // The Content tab gets what the real route answers; the other tabs stay empty.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.startsWith("/api/analytics/content")
          ? GET(new NextRequest(`http://localhost${url}`))
          : new Response(null, { status: 404 })
      )
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  const flush = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  async function selectRange(range: "7d" | "30d" | "90d" | "all") {
    const select = container.querySelector("select")!;
    await act(async () => {
      select.value = range;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
  }

  async function openContentTab(range: "7d" | "30d" | "90d" | "all") {
    await act(async () => {
      root.render(createElement(AnalyticsDashboard));
    });
    const tab = [...container.querySelectorAll('[role="tab"]')].find(
      (element) => element.textContent === "Content"
    )!;
    await act(async () => {
      tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await flush();
    await selectRange(range);
  }

  /** Every ranked row as a record keyed by the column headings a reader sees. */
  function rows(): Record<string, string>[] {
    return [...container.querySelectorAll("table")].flatMap((table) => {
      const headings = [...table.querySelectorAll("th")].map((th) => th.textContent ?? "");
      return [...table.querySelectorAll("tbody tr")].map((tr) =>
        Object.fromEntries(
          [...tr.querySelectorAll("td")].map((td, index) => [headings[index], td.textContent ?? ""])
        )
      );
    });
  }
  const titles = () => rows().map((row) => row.Title);

  it("ranks by engagement and keeps views in a column of their own", async () => {
    seedPost("seen", "acct-x", "Widely seen", daysAgo(1), {
      likes: 92, comments: 14, retweets: 27, quotes: 5, impressions: 4210,
    });
    seedPost("liked", "acct-x", "Well liked", daysAgo(1), {
      likes: 300, comments: 40, retweets: 50, quotes: 10, impressions: 900,
    });

    await openContentTab("30d");

    expect(rows()).toEqual([
      { "#": "1", Title: "Well liked", Likes: "300", Replies: "40", Retweets: "50", Quotes: "10", Engagement: "400", Views: "900" },
      { "#": "2", Title: "Widely seen", Likes: "92", Replies: "14", Retweets: "27", Quotes: "5", Engagement: "138", Views: "4210" },
    ]);
    const bars = [...container.querySelectorAll<HTMLElement>("tbody [style]")];
    expect(bars.map((bar) => Math.round(parseFloat(bar.style.width)))).toEqual([100, 35]);
  });

  it("follows the range picker", async () => {
    seedPost("d2", "acct-x", "Two days", daysAgo(2), { likes: 1 });
    seedPost("d20", "acct-x", "Twenty days", daysAgo(20), { likes: 2 });
    seedPost("d60", "acct-x", "Sixty days", daysAgo(60), { likes: 3 });
    seedPost("d400", "acct-x", "Last year", daysAgo(400), { likes: 4 });

    await openContentTab("7d");
    expect(titles()).toEqual(["Two days"]);
    await selectRange("30d");
    expect(titles()).toEqual(["Twenty days", "Two days"]);
    await selectRange("90d");
    expect(titles()).toEqual(["Sixty days", "Twenty days", "Two days"]);
    await selectRange("all");
    expect(titles()).toEqual(["Last year", "Sixty days", "Twenty days", "Two days"]);
  });

  it("says in one sentence that a short range has no numbers", async () => {
    seedPost("old", "acct-facebook", "Old post", daysAgo(60), { likes: 9 });

    await openContentTab("7d");

    expect(titles()).toEqual([]);
    expect(container.textContent).toContain("Top Posts by Engagement");
    expect(container.textContent).toContain("No engagement numbers were collected in this time range.");
    expect(container.textContent).not.toContain("No data available");

    await selectRange("all");
    expect(titles()).toEqual(["Old post"]);
  });

  it("keeps the plain empty state for all time", async () => {
    await openContentTab("all");

    expect(container.textContent).toContain("Top Posts by Engagement");
    expect(container.textContent).toContain("No data available");
  });
});
