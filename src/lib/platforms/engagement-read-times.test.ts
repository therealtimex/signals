import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as readItem } from "@/app/api/content/[id]/route";
import { POST as compose } from "@/app/api/platforms/x/compose/route";
import ContentDetailPage from "@/app/dashboard/content/[id]/page";
import { ContentListClient } from "@/app/dashboard/content/content-list-client";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { encrypt } from "@/lib/auth/crypto";
import { db, dbPath } from "@/lib/db/client";
import { getAverageEngagementMetrics, getTopPostsByEngagement } from "@/lib/db/queries/analytics";
import { createContentItem, createContentPost, listContentItems, upsertEngagementMetrics } from "@/lib/db/queries/content";
import { contentItems, contentPosts, engagementMetrics, platformAccounts } from "@/lib/db/schema";
import { importXArchiveTweets } from "@/lib/platforms/x/archive-import";
import { checkPublishedPost } from "@/lib/publish/check-published-post";
import { resetCoreTables } from "@/test/db";
import { syncTweetsFromX } from "./sync-content";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  notFound: () => { throw new Error("not found"); },
}));

const MONDAY = Date.UTC(2026, 0, 12, 12) / 1000, TUESDAY = MONDAY + 86_400, WEDNESDAY = TUESDAY + 86_400;
const onDay = (unix: number) => vi.setSystemTime(unix * 1000);
const said = (unix: number) => new Date(unix * 1000).toLocaleDateString("en-US", {
  weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
});
const ALL = { like_count: 5, reply_count: 2, retweet_count: 3, quote_count: 1 };
const ZEROS = JSON.stringify({ likes: 0, replies: 0, retweets: 0, quotes: 0 });

/** X answers every read of the post with these numbers. */
function answer(public_metrics?: Record<string, number>) {
  const post = { id: "456", text: "Hello", created_at: "2026-01-10T12:00:00Z", author_id: "100", public_metrics };
  let nextId = 456;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/users/me")) return Response.json({ data: { id: "100", username: "brand", name: "Brand" } });
    if (init?.method === "POST") return Response.json({ data: { id: String(nextId++), text: "Hello" } });
    return Response.json({ data: /\/tweets\/456/.test(url) ? post : [post] });
  }));
}
const sync = async (metrics?: Record<string, number>) => { answer(metrics); await syncTweetsFromX("x-account"); };

/** A post published here, and what is stored with it. */
function publish(engagementSnapshot?: string | null, status: "published" | "imported" = "published") {
  const item = createContentItem({
    body: "Hello", contentType: "post", status, origin: "authored", direction: "outbound", platformAccountId: "x-account",
    platformData: JSON.stringify({ xUser: "brand" }),
  });
  return createContentPost({
    contentItemId: item.id, platformAccountId: "x-account", platformPostId: "456", status, publishedAt: MONDAY,
    platformUrl: "https://x.com/brand/status/456", engagementSnapshot,
  });
}
const post = () => db.select().from(contentPosts).get()!;
/** A row as Signals 0.2.47 adds it: without a word about times. */
const rowOfOlderVersion = (snapshotAt: number, counters = {}) =>
  db.insert(engagementMetrics).values({ id: `older-${Math.random()}`, contentPostId: post().id, snapshotAt, likes: 12, ...counters }).run();

const words = (html: string) => ({
  numbers: [...html.matchAll(/aria-label="((?:Likes|Replies|Comments|Retweets|Quotes|Shares|Views): [^"]+)"/g)].map((match) => match[1]),
  reading: /Numbers (?:read|saved) [^<]+/.exec(html)?.[0] ?? null,
});
const html = async () => renderToStaticMarkup(await ContentDetailPage({ params: Promise.resolve({ id: post().contentItemId }) }));
const page = async () => words(await html());
const list = () => renderToStaticMarkup(createElement(ContentListClient, { content: listContentItems().data, total: 1, page: 1, pageSize: 25 }));
type Numbers = { likes: number; readAt: Record<string, number | null> | null };
const tool = async () => (await invokeAgentTool("get_content", { contentItemId: post().contentItemId, includeMetrics: true })) as {
  latestMetrics: Numbers | null; posts: { platform: string; latestMetrics: Numbers | null }[];
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onDay(MONDAY);
  resetCoreTables();
  db.delete(platformAccounts).run();
  const credentialsEncrypted = encrypt(JSON.stringify({ accessToken: "test", expiresAt: 4_000_000_000 }));
  db.insert(platformAccounts).values([
    { id: "x-account", platform: "x", displayName: "@brand", authType: "oauth", credentialsEncrypted },
    { id: "linkedin-account", platform: "linkedin", displayName: "Brand", authType: "oauth" },
  ]).run();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe.each([
  ["a sync", sync],
  ["a check of the post", async (metrics?: Record<string, number>) => {
    answer(metrics);
    await checkPublishedPost({ contentItemId: post().contentItemId }, "manual");
  }],
])("%s that reads only some numbers", (_name, read) => {
  it("keeps the others with the time they were read", async () => {
    publish();
    await read(ALL);
    expect(await page()).toEqual({
      numbers: ["Likes: 5", "Replies: 2", "Retweets: 3", "Quotes: 1"], reading: `Numbers read ${said(MONDAY)}`,
    });
    onDay(TUESDAY);
    await read({ like_count: 9, reply_count: 4 });
    expect(await page()).toEqual({
      numbers: ["Likes: 9", "Replies: 4", "Retweets: 3", "Quotes: 1"],
      reading: `Numbers read ${said(TUESDAY)} · Retweets, Quotes read ${said(MONDAY)}`,
    });
    const times = { likes: TUESDAY, comments: TUESDAY, retweets: MONDAY, shares: MONDAY, quotes: MONDAY };
    const { latestMetrics, posts } = await tool();
    expect(latestMetrics).toMatchObject({ likes: 9, snapshotAt: TUESDAY, readAt: times });
    expect(latestMetrics!.readAt).toEqual(times);
    expect(posts).toMatchObject([{ platform: "x", latestMetrics }]);
    const { item } = await (await readItem(new NextRequest("http://localhost"), { params: Promise.resolve({ id: post().contentItemId }) })).json();
    expect(item.metrics).toEqual(latestMetrics);
  });

  it("shows a number that was never read as such", async () => {
    publish();
    await read({ like_count: 5 });
    const numbers = ["Likes: 5", "Replies: not read", "Retweets: not read", "Quotes: not read"];
    expect(await page()).toEqual({ numbers, reading: `Numbers read ${said(MONDAY)}` });
    expect(words(list()).numbers).toEqual(numbers);
    expect((await tool()).latestMetrics!.readAt).toEqual({ likes: MONDAY });
    // The row itself has no place for that.
    expect(db.select().from(engagementMetrics).get()).toMatchObject({ likes: 5, comments: 0, quotes: 0 });
    onDay(TUESDAY);
    await read({ like_count: 6 });
    expect((await page()).numbers).toEqual(["Likes: 6", ...numbers.slice(1)]);
  });

  it("has the newest numbers, also when the computer's clock was set back", async () => {
    publish();
    await read({ like_count: 5 });
    const earlier = MONDAY - 3600, others = ["Replies: not read", "Retweets: not read", "Quotes: not read"];
    onDay(earlier);
    await read({ like_count: 6 });
    expect(await page()).toEqual({ numbers: ["Likes: 6", ...others], reading: `Numbers read ${said(earlier)}` });
    expect((await tool()).latestMetrics).toMatchObject({ likes: 6, snapshotAt: MONDAY, readAt: { likes: earlier } });
    onDay(TUESDAY);
    await read({ like_count: 7 });
    expect(await page()).toEqual({ numbers: ["Likes: 7", ...others], reading: `Numbers read ${said(TUESDAY)}` });
  });

  it("gives the time when the same numbers were saved without one in the same second", async () => {
    publish();
    upsertEngagementMetrics(post().id, { likes: 5 });
    expect((await page()).reading).toBe(`Numbers saved ${said(MONDAY)}`);
    await read({ like_count: 5 });
    expect((await page()).reading).toBe(`Numbers read ${said(MONDAY)}`);
  });
});

describe("numbers whose time isn't known", () => {
  it("are saved, not read, also after an earlier version added a row", async () => {
    publish();
    rowOfOlderVersion(MONDAY);
    expect(await page()).toEqual({
      numbers: ["Likes: 12", "Replies: 0", "Retweets: 0", "Quotes: 0"], reading: `Numbers saved ${said(MONDAY)}`,
    });
    onDay(TUESDAY);
    await sync({ like_count: 13 });
    const mixed = `Numbers read ${said(TUESDAY)} · Replies, Retweets, Quotes: no time of reading known`;
    expect((await page()).reading).toBe(mixed);

    // Back to the earlier version for a while, and the update again.
    rowOfOlderVersion(WEDNESDAY);
    expect((await page()).reading).toBe(`Numbers saved ${said(WEDNESDAY)}`);
    expect((await tool()).latestMetrics!.readAt).toBeNull();
    onDay(WEDNESDAY + 86_400);
    await sync(ALL);
    expect((await page()).reading).toBe(`Numbers read ${said(WEDNESDAY + 86_400)}`);
  });

  it("aren't taken for those of another row of the same second", async () => {
    publish();
    await sync(ALL);
    rowOfOlderVersion(MONDAY);
    expect(await page()).toMatchObject({ numbers: expect.arrayContaining(["Likes: 12"]), reading: `Numbers saved ${said(MONDAY)}` });
    await sync(ALL);
    expect(await page()).toMatchObject({ numbers: expect.arrayContaining(["Likes: 5"]), reading: `Numbers read ${said(MONDAY)}` });
  });

  it("come from an X archive", async () => {
    importXArchiveTweets([{
      idStr: "456", fullText: "Hello", createdAt: "2026-01-10T12:00:00Z", favoriteCount: 5, retweetCount: 3, isReply: false,
    }], "x-account", "100");
    expect(await page()).toEqual({
      numbers: ["Likes: 5", "Replies: not read", "Retweets: 3", "Quotes: not read"], reading: `Numbers saved ${said(MONDAY)}`,
    });
  });
});

describe("the numbers stored with a post", () => {
  it("keep every other key as it is", async () => {
    publish('{"big":12345678901234567890,"likes":3,"note":{"a":[1.0,null]}}');
    await sync({ reply_count: 4 });
    expect(post().engagementSnapshot).toMatch(/^\{"big":12345678901234567890,"likes":3,"note":\{"a":\[1\.0,null\]\},"readAt":\{/);
    expect((await tool()).latestMetrics).toMatchObject({ likes: 3, readAt: { likes: null, comments: MONDAY } });
  });

  it.each(["not JSON", "[1]", "7"])("don't stop a sync when they are %s", async (stored) => {
    publish(stored);
    await sync(ALL);
    expect(post().engagementSnapshot).toBe(stored);
    expect(await page()).toMatchObject({ numbers: expect.arrayContaining(["Likes: 5"]), reading: `Numbers saved ${said(MONDAY)}` });
  });

  it("take the row back when they can't be written", async () => {
    publish();
    db.$client.exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE ON content_posts BEGIN SELECT RAISE(ABORT, 'no'); END");
    await sync(ALL);
    db.$client.exec("DROP TRIGGER refuse");
    expect(db.select().from(engagementMetrics).all()).toEqual([]);
  });

  it("are read and written while no other process writes", () => {
    const { id } = publish();
    const other = new Database(dbPath, { timeout: 0 });
    const write = () => {
      try { return other.prepare("UPDATE content_posts SET status = status").run().changes; }
      catch (error) { return (error as { code: string }).code; }
    };
    const tries: unknown[] = [];
    upsertEngagementMetrics(id, { get likes() { tries.push(write()); return 5; } });
    // The first one comes before the new row is written.
    expect([tries[0], write()]).toEqual(["SQLITE_BUSY", 1]);
    other.close();
  });

  it.each([[null], [""], ["{}"], [ZEROS]])("say that a published post with %s was never read", async (stored) => {
    publish(stored);
    expect(await page()).toEqual({
      numbers: ["Likes: not read", "Replies: not read", "Retweets: not read", "Quotes: not read"], reading: null,
    });
    // One dash for all of them.
    expect(list()).toMatch(/<span aria-hidden="true">—<\/span><span class="sr-only">not read<\/span>/);
    expect(words(list()).numbers).toEqual([]);
    await sync({ like_count: 5 });
    expect((await page()).numbers).toEqual(["Likes: 5", "Replies: not read", "Retweets: not read", "Quotes: not read"]);
  });

  it("are zeros that X sent when the post was imported", async () => {
    publish(ZEROS, "imported");
    expect((await page()).numbers).toEqual(["Likes: 0", "Replies: 0", "Retweets: 0", "Quotes: 0"]);
  });

  it.each([["a post", ["Hello"]], ["a thread", ["Hello", "again"]]])("are none after Compose published %s", async (_name, tweets) => {
    answer();
    const response = await compose(new NextRequest("http://localhost/api", { method: "POST", body: JSON.stringify({ tweets }) }));
    expect(await response.json()).toMatchObject({ success: true });
    expect(db.select().from(contentPosts).all().map((one) => one.engagementSnapshot)).toEqual(tweets.map(() => "{}"));
    expect((await page()).numbers).toContain("Likes: not read");
  });
});

describe("the views of a post", () => {
  it.each([[900, "Views: 900"], [0, "Views: 0"]])("are on its page when X sent %d", async (impression_count, shown) => {
    publish();
    await sync({ ...ALL, impression_count });
    expect((await page()).numbers.at(-1)).toBe(shown);
  });
  it("are left out when nobody read them", async () => {
    publish();
    await sync(ALL);
    expect((await page()).numbers).toHaveLength(4);
    rowOfOlderVersion(TUESDAY);
    expect((await page()).numbers).toHaveLength(4);
    rowOfOlderVersion(WEDNESDAY, { impressions: 900 });
    expect((await page()).numbers.at(-1)).toBe("Views: 900");
  });
});

it("tells the numbers of several posts apart", async () => {
  const onX = publish();
  await sync(ALL);
  onDay(TUESDAY);
  const onLinkedIn = createContentPost({
    contentItemId: onX.contentItemId, platformAccountId: "linkedin-account", platformPostId: "li-1", status: "published",
    publishedAt: TUESDAY, platformUrl: "https://www.linkedin.com/feed/update/li-1",
  });
  upsertEngagementMetrics(onLinkedIn.id, { likes: 70, comments: 8 }, { readNow: true });

  const shown = await html();
  expect(words(shown).numbers).toEqual([
    "Likes: 70", "Comments: 8", "Shares: not read", "Likes: 5", "Replies: 2", "Retweets: 3", "Quotes: 1",
  ]);
  expect(shown).toMatch(/<a href="[^"]*update\/li-1"[^>]*>LinkedIn<\/a>.*Likes: 70.*Numbers read .*<a href="[^"]*status\/456"[^>]*>X<\/a>.*Likes: 5/s);
  expect(list()).toMatch(/<p>LinkedIn<\/p>.*Likes: 70.*Comments: 8/s);
  const { posts } = await tool();
  expect(posts).toMatchObject([
    { id: onLinkedIn.id, platform: "linkedin", platformPostId: "li-1", platformUrl: onLinkedIn.platformUrl, latestMetrics: { likes: 70 } },
    { id: onX.id, platform: "x", platformPostId: "456", platformUrl: onX.platformUrl, latestMetrics: { likes: 5 } },
  ]);
  expect(Object.keys(posts[0]).sort()).toEqual(["id", "latestMetrics", "platform", "platformPostId", "platformUrl"]);
});

it("names the platform of a post without an address", async () => {
  const { contentItemId } = publish();
  const other = createContentPost({ contentItemId, platformAccountId: "linkedin-account", status: "published", publishedAt: TUESDAY });
  upsertEngagementMetrics(other.id, { likes: 70 }, { readNow: true });
  expect(await html()).toMatch(/<p [^>]*>LinkedIn<\/p>.*Likes: 70/s);
});

it.each([["earlier", MONDAY, "Likes: 5"], ["later", WEDNESDAY, "Likes: 70"]])("shows the post published last everywhere, when the one stored last is %s", async (_when, publishedAt, likes) => {
  const first = publish();
  db.update(contentPosts).set({ publishedAt: TUESDAY }).run();
  upsertEngagementMetrics(first.id, { likes: 5 }, { readNow: true });
  const second = createContentPost({
    contentItemId: first.contentItemId, platformAccountId: "linkedin-account", platformPostId: "li-1", status: "published", publishedAt,
  });
  upsertEngagementMetrics(second.id, { likes: 70 }, { readNow: true });
  const { latestMetrics, posts } = await tool();
  expect([words(list()).numbers[0], (await page()).numbers[0], `Likes: ${latestMetrics!.likes}`, `Likes: ${posts[0].latestMetrics!.likes}`])
    .toEqual([likes, likes, likes, likes]);
});

it("doesn't change what Analytics counts", async () => {
  publish();
  await sync(ALL);
  const counted = () => [getTopPostsByEngagement(0), getAverageEngagementMetrics(0)];
  const withTimes = counted();
  db.update(contentPosts).set({ engagementSnapshot: "{}" }).where(eq(contentPosts.id, post().id)).run();
  expect(counted()).toEqual(withTimes);
  expect(withTimes[0]).toMatchObject([{ likes: 5 }]);
  expect(db.select().from(contentItems).all()).toHaveLength(1);
});
