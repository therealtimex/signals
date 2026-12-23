// @vitest-environment happy-dom

import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { eq } from "drizzle-orm";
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

  it("says once when the numbers were read, for the selected range", async () => {
    const RULE = "Each post counts once, with the newest numbers Signals read in this time range.";
    const lastRead = (at: number) => `Last read ${new Date(at * 1000).toLocaleDateString("en-US", {
      month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
    })}.`;
    const [recent, older] = [daysAgo(2), daysAgo(20)];
    seedPost("x", "acct-x", "On X", older, { likes: 1 });
    seedPost("fb", "acct-facebook", "On Facebook", recent, { likes: 2 });

    await openContentTab("30d");
    expect(container.textContent!.split(RULE)).toHaveLength(2);
    expect(container.textContent).toContain(`${RULE} ${lastRead(recent)}`);

    db.delete(contentItems).where(eq(contentItems.id, "fb")).run();
    await selectRange("90d");
    expect(container.textContent).toContain(`${RULE} ${lastRead(older)}`);
    await selectRange("7d");
    expect(container.textContent).not.toContain("Last read");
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

  describe("when the range changes again before the first answer", () => {
    const EMPTY = "No engagement numbers were collected in this time range.";
    const isLoading = () => container.querySelector('[data-slot="skeleton"]') !== null;
    const alertText = () => container.querySelector('[role="alert"]')?.textContent ?? null;

    /** Holds each request until the test answers it, in any order. */
    function holdRequests({ honourAbort = false } = {}) {
      const held = new Map<string, { resolve: (r: Response) => void; reject: (e: Error) => void }>();
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (url: string, init?: RequestInit) =>
            new Promise<Response>((resolve, reject) => {
              held.set(url, { resolve, reject });
              if (honourAbort) {
                init?.signal?.addEventListener("abort", () =>
                  reject(new DOMException("The operation was aborted.", "AbortError"))
                );
              }
            })
        )
      );
      const url = (range: string) => `/api/analytics/content?range=${range}`;
      return {
        async answer(range: string) {
          held.get(url(range))!.resolve(await GET(new NextRequest(`http://localhost${url(range)}`)));
          await flush();
        },
        async refuse(range: string) {
          held.get(url(range))!.resolve(new Response(null, { status: 500 }));
          await flush();
        },
        async drop(range: string) {
          held.get(url(range))!.reject(new TypeError("Failed to fetch"));
          await flush();
        },
      };
    }

    // "Last 7 days" is empty, "Last 30 days" has one post and "Last 90 days" has two.
    beforeEach(async () => {
      seedPost("d20", "acct-x", "Twenty days", daysAgo(20), { likes: 2 });
      seedPost("d60", "acct-x", "Sixty days", daysAgo(60), { likes: 3 });
      await openContentTab("30d");
      expect(titles()).toEqual(["Twenty days"]);
    });

    it("keeps loading when the older answer comes first", async () => {
      const requests = holdRequests();
      await selectRange("90d");
      await selectRange("7d");

      await requests.answer("90d");
      expect(isLoading()).toBe(true);
      expect(titles()).toEqual([]);

      await requests.answer("7d");
      expect(isLoading()).toBe(false);
      expect(container.textContent).toContain(EMPTY);
    });

    it("keeps the empty message when the older answer comes last", async () => {
      const requests = holdRequests();
      await selectRange("90d");
      await selectRange("7d");

      await requests.answer("7d");
      await requests.answer("90d");
      expect(titles()).toEqual([]);
      expect(container.textContent).toContain(EMPTY);
    });

    it("keeps the table when the older, empty answer comes last", async () => {
      const requests = holdRequests();
      await selectRange("7d");
      await selectRange("90d");

      await requests.answer("90d");
      await requests.answer("7d");
      expect(titles()).toEqual(["Sixty days", "Twenty days"]);
      expect(container.textContent).not.toContain(EMPTY);
    });

    it.each(["refuse", "drop"] as const)("ignores an older failure (%s)", async (fail) => {
      const requests = holdRequests();
      await selectRange("7d");
      await selectRange("90d");

      await requests[fail]("7d");
      expect(isLoading()).toBe(true);
      expect(alertText()).toBeNull();

      await requests.answer("90d");
      expect(titles()).toEqual(["Sixty days", "Twenty days"]);
      expect(alertText()).toBeNull();
    });

    it("shows no error for the request it aborts", async () => {
      const requests = holdRequests({ honourAbort: true });
      await selectRange("7d");
      await selectRange("90d");
      expect(isLoading()).toBe(true);
      expect(alertText()).toBeNull();

      await requests.answer("90d");
      expect(titles()).toEqual(["Sixty days", "Twenty days"]);
      expect(alertText()).toBeNull();
    });

    it.each(["refuse", "drop"] as const)(
      "says that the newest range failed and drops the older numbers (%s)",
      async (fail) => {
        const requests = holdRequests();
        await selectRange("90d");
        await selectRange("7d");

        await requests[fail]("7d");
        await requests.answer("90d");
        expect(isLoading()).toBe(false);
        expect(titles()).toEqual([]);
        expect(container.textContent).not.toContain(EMPTY);
        expect(alertText()).toContain("Could not load analytics for this time range.");

        await selectRange("30d");
        expect(alertText()).toBeNull();
        await requests.answer("30d");
        expect(titles()).toEqual(["Twenty days"]);
      }
    );
  });

  it("keeps the plain empty state for all time", async () => {
    await openContentTab("all");

    expect(container.textContent).toContain("Top Posts by Engagement");
    expect(container.textContent).toContain("No data available");
  });
});
