import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ContentDetailPage from "@/app/dashboard/content/[id]/page";
import { ContentListClient } from "@/app/dashboard/content/content-list-client";
import { encrypt } from "@/lib/auth/crypto";
import { db } from "@/lib/db/client";
import { getAverageEngagementMetrics, getTopPostsByEngagement } from "@/lib/db/queries/analytics";
import { createContact } from "@/lib/db/queries/contacts";
import {
  createContentItem,
  createContentPost,
  getContentItemDetail,
  listContentItems,
} from "@/lib/db/queries/content";
import { createIdentity } from "@/lib/db/queries/identities";
import { getSyncCursor, updateSyncCursor } from "@/lib/db/queries/sync";
import { contentItems, contentPosts, engagementMetrics, platformAccounts } from "@/lib/db/schema";
import { importXArchiveTweets } from "@/lib/platforms/x/archive-import";
import { resetCoreTables } from "@/test/db";
import { syncMentionsFromX, syncTweetsFromX } from "./sync-content";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  notFound: () => { throw new Error("not found"); },
}));

const account = "x-account";
const owner = { id: "100", username: "brand", name: "Brand" };
const PAGE_SIZE = 10;

type Metrics = Record<string, number | null>;
type Post = {
  id: string; text: string; created_at: string; author_id: string;
  public_metrics?: Metrics; entities?: { mentions: { id: string }[] };
};

const numbers = (likes: number, more: Metrics = {}): Metrics => ({
  like_count: likes, reply_count: 2, retweet_count: 3, quote_count: 1, ...more,
});
const post = (id: string, metrics?: Metrics, more: Partial<Post> = {}): Post => ({
  id, text: `Post ${id}`, created_at: "2026-01-10T12:00:00Z", author_id: owner.id,
  ...(metrics ? { public_metrics: metrics } : {}), ...more,
});

/** Answers one page with exactly these posts, like an account with a short timeline. */
function answer(...data: Post[]) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    Response.json(url.includes("/users/me?") ? { data: owner } : { data })));
}

/**
 * An account with a long timeline, newest first. Like X, a page token stands for a position in the
 * timeline, so posts published later don't move it.
 */
function timeline(ids: number[]) {
  const state = { ids, likes: 1, fail: null as string | null, tokens: [] as (string | null)[] };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("/users/me?")) return Response.json({ data: owner });
    const token = new URL(url).searchParams.get("pagination_token");
    state.tokens.push(token);
    if (token !== null && token === state.fail) return Response.json({ title: "Down" }, { status: 503 });
    const rest = state.ids.filter((id) => token === null || id < Number(token));
    const ids = rest.slice(0, PAGE_SIZE);
    const more = rest.length > PAGE_SIZE;
    return Response.json({
      data: ids.map((id) => post(String(id), numbers(state.likes))),
      meta: { result_count: ids.length, ...(more ? { next_token: String(ids.at(-1)) } : {}) },
    });
  }));
  return {
    state,
    async sync(run = syncTweetsFromX, maxPages = 3) {
      state.tokens = [];
      const result = await run(account, { maxPages });
      return { result, tokens: state.tokens };
    },
  };
}

const range = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i);
const storedIds = () => db.select({ id: contentPosts.platformPostId }).from(contentPosts).all()
  .map((row) => Number(row.id)).sort((a, b) => b - a);

/** A post's snapshots in the order Signals wrote them. */
function snapshots(platformPostId: string) {
  return db.select().from(engagementMetrics)
    .innerJoin(contentPosts, eq(contentPosts.id, engagementMetrics.contentPostId))
    .where(eq(contentPosts.platformPostId, platformPostId))
    .orderBy(asc(sql`engagement_metrics.rowid`)).all().map((row) => row.engagement_metrics);
}

const likesIn = (html: string) => /aria-label="Likes: (\d+)"/.exec(html)?.[1] ?? null;
async function contentPage(id: string) {
  return renderToStaticMarkup(await ContentDetailPage({ params: Promise.resolve({ id }) }));
}
function contentList(id: string) {
  const content = listContentItems().data.filter((item) => item.id === id);
  return renderToStaticMarkup(createElement(ContentListClient, { content, total: 1, page: 1, pageSize: 25 }));
}

/** The likes every reader shows for the only post in the database. */
async function shownLikes() {
  const { id } = db.select().from(contentItems).get()!;
  const top = getTopPostsByEngagement(0);
  const averages = getAverageEngagementMetrics(0);
  expect(top).toHaveLength(1);
  expect(averages).toHaveLength(1);
  return {
    page: Number(likesIn(await contentPage(id))),
    list: Number(likesIn(contentList(id))),
    tool: getContentItemDetail(id)!.latestMetrics?.likes,
    top: top[0].likes,
    average: averages[0].avgLikes,
  };
}
const everywhere = (likes: number) => ({ page: likes, list: likes, tool: likes, top: likes, average: likes });

beforeEach(() => {
  resetCoreTables();
  db.delete(platformAccounts).run();
  db.insert(platformAccounts).values({
    id: account, platform: "x", displayName: owner.name, authType: "oauth",
    credentialsEncrypted: encrypt(JSON.stringify({
      accessToken: "test", expiresAt: Math.floor(Date.now() / 1000) + 3600,
    })),
  }).run();
});
afterEach(() => { vi.unstubAllGlobals(); });

/** A post published through Signals, with X ID 456. */
function publish(postData: { engagementSnapshot?: string }) {
  const item = createContentItem({
    body: "Published here", contentType: "post", status: "published", origin: "authored",
    direction: "outbound", platformAccountId: account,
  });
  createContentPost({
    contentItemId: item.id, platformAccountId: account, platformPostId: "456",
    status: "published", publishedAt: 1_768_046_400, ...postData,
  });
}

describe("numbers of a post Signals already knows", () => {
  const known: [string, () => unknown, typeof syncTweetsFromX][] = [
    ["an own post", async () => { answer(post("456", numbers(5))); await syncTweetsFromX(account); }, syncTweetsFromX],
    ["a mention", async () => { answer(post("456", numbers(5), { author_id: "200" })); await syncMentionsFromX(account); }, syncMentionsFromX],
    ["a post published from Compose", () => publish({
      engagementSnapshot: JSON.stringify({ likes: 0, replies: 0, retweets: 0, quotes: 0 }),
    }), syncTweetsFromX],
    ["a post published by an agent", () => publish({}), syncTweetsFromX],
    ["a post from the archive", () => importXArchiveTweets([{
      idStr: "456", fullText: "Archive", createdAt: "2026-01-10T12:00:00Z",
      favoriteCount: 5, retweetCount: 3, isReply: false,
    }], account, owner.id), syncTweetsFromX],
  ];

  it.each(known)("updates %s everywhere, on each sync", async (_name, make, sync) => {
    await make();
    const before = snapshots("456").length;

    answer(post("456", numbers(20)));
    expect(await sync(account)).toMatchObject({ added: 0, updated: 1, skipped: 0, errors: [], total: 1 });
    expect(await shownLikes()).toEqual(everywhere(20));

    answer(post("456", numbers(31, { reply_count: 7 })));
    expect(await sync(account)).toMatchObject({ added: 0, updated: 1, skipped: 0, errors: [], total: 1 });
    expect(await shownLikes()).toEqual(everywhere(31));
    expect(await contentPage(db.select().from(contentItems).get()!.id)).toContain('aria-label="Replies: 7"');

    expect(snapshots("456").slice(before).map((row) => row.likes)).toEqual([20, 31]);
    expect(db.select().from(contentPosts).all()).toHaveLength(1);
  });

  it("takes a snapshot when no number changed", async () => {
    answer(post("456", numbers(5)));
    await syncTweetsFromX(account);
    expect(await syncTweetsFromX(account)).toMatchObject({ added: 0, updated: 1, skipped: 0 });
    expect(snapshots("456").map((row) => row.likes)).toEqual([5, 5]);
  });

  it("shows the later of two snapshots taken in the same second", async () => {
    // Snapshot ids are random. Whichever way they sort, the later sync wins.
    for (const ids of [["a", "z"], ["z", "a"]]) {
      db.delete(contentItems).run();
      for (const likes of [40, 8]) {
        answer(post("456", numbers(likes)));
        await syncTweetsFromX(account);
      }
      snapshots("456").forEach((row, index) => {
        db.update(engagementMetrics).set({ id: ids[index], snapshotAt: 1_768_100_000 })
          .where(eq(engagementMetrics.id, row.id)).run();
      });
      expect(await shownLikes()).toEqual(everywhere(8));
    }
  });

  it("tells on the content page when the numbers were read", async () => {
    answer(post("456", numbers(5)));
    await syncTweetsFromX(account);
    await syncTweetsFromX(account);
    const [first, second] = snapshots("456");
    const at = 1_768_200_000;
    db.update(engagementMetrics).set({ snapshotAt: at - 86_400 }).where(eq(engagementMetrics.id, first.id)).run();
    db.update(engagementMetrics).set({ snapshotAt: at }).where(eq(engagementMetrics.id, second.id)).run();
    const read = new Date(at * 1000).toLocaleDateString("en-US", {
      weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
    });
    expect(await contentPage(db.select().from(contentItems).get()!.id)).toContain(`Numbers read ${read}`);
  });

  it("claims no reading time for a post whose numbers were never read", async () => {
    publish({ engagementSnapshot: JSON.stringify({ likes: 0, replies: 0, retweets: 0, quotes: 0 }) });
    const html = await contentPage(db.select().from(contentItems).get()!.id);
    expect(likesIn(html)).toBe("0");
    expect(html).not.toContain("Numbers read");
  });

  it("keeps showing the numbers stored with a post until its first snapshot", async () => {
    publish({ engagementSnapshot: JSON.stringify({ likes: 12, replies: 3, retweets: 0, quotes: 0 }) });
    const { id } = db.select().from(contentItems).get()!;
    expect(likesIn(await contentPage(id))).toBe("12");
    expect(likesIn(contentList(id))).toBe("12");
    answer(post("456", numbers(20)));
    await syncTweetsFromX(account);
    expect(await shownLikes()).toEqual(everywhere(20));
  });

  it("links a known mention to its contact in the sync that takes the snapshot", async () => {
    answer(post("456", numbers(5), { author_id: "200" }));
    await syncMentionsFromX(account);
    const contact = createContact({ name: "Ada" });
    createIdentity({ contactId: contact.id, platform: "x", platformUserId: "200" });

    answer(post("456", numbers(9), { author_id: "200" }));
    expect(await syncMentionsFromX(account)).toMatchObject({ added: 0, updated: 1, skipped: 0, total: 1 });
    expect(db.select().from(contentItems).get()?.contactId).toBe(contact.id);
    expect(snapshots("456").map((row) => row.likes)).toEqual([5, 9]);

    // A link the user chose stays, and the numbers still move.
    const chosen = createContact({ name: "Grace" });
    db.update(contentItems).set({ contactId: chosen.id }).run();
    answer(post("456", numbers(10), { author_id: "200" }));
    await syncMentionsFromX(account);
    expect(db.select().from(contentItems).get()?.contactId).toBe(chosen.id);
    expect(snapshots("456").map((row) => row.likes)).toEqual([5, 9, 10]);
  });

  it("still links a known post when X sends no numbers", async () => {
    answer(post("456", numbers(5), { author_id: "200" }));
    await syncMentionsFromX(account);
    const contact = createContact({ name: "Ada" });
    createIdentity({ contactId: contact.id, platform: "x", platformUserId: "200" });
    answer(post("456", undefined, { author_id: "200" }));
    expect(await syncMentionsFromX(account)).toMatchObject({ added: 0, updated: 1, skipped: 0 });
    expect(db.select().from(contentItems).get()?.contactId).toBe(contact.id);
    expect(snapshots("456")).toHaveLength(1);
  });
});

describe("the content list", () => {
  it("reads the newest numbers of all its posts with one query", async () => {
    answer(post("1", numbers(1)), post("2", numbers(2)), post("3", numbers(3)), post("4"));
    await syncTweetsFromX(account);
    answer(post("1", numbers(10)), post("2", numbers(20)));
    await syncTweetsFromX(account);
    // Post 1: both in the same second, the later one wins. Post 2: the older row was read later.
    const rows = { one: snapshots("1"), two: snapshots("2") };
    const readAt = (id: string, snapshotAt: number) =>
      db.update(engagementMetrics).set({ snapshotAt }).where(eq(engagementMetrics.id, id)).run();
    rows.one.forEach((row) => readAt(row.id, 1_768_100_000));
    readAt(rows.two[0].id, 1_768_100_001);
    readAt(rows.two[1].id, 1_768_100_000);

    const prepare = vi.spyOn(db.$client, "prepare");
    const { data } = listContentItems();
    const queries = prepare.mock.calls.filter(([query]) => query.includes("engagement_metrics"));
    prepare.mockRestore();

    expect(Object.fromEntries(data.map((item) => [item.post?.platformPostId, item.metrics?.likes])))
      .toEqual({ 1: 10, 2: 2, 3: 3, 4: undefined });
    expect(queries).toHaveLength(1);
  });
});

describe("numbers X does not send", () => {
  it.each([["no public_metrics", undefined], ["an empty public_metrics", {}], ["only nulls", { like_count: null }]])(
    "writes no snapshot for %s",
    async (_name, metrics) => {
      answer(post("456", metrics));
      expect(await syncTweetsFromX(account)).toMatchObject({ added: 1, errors: [] });
      const { id } = db.select().from(contentItems).get()!;
      expect(snapshots("456")).toEqual([]);
      expect(likesIn(await contentPage(id))).toBeNull();
      expect(likesIn(contentList(id))).toBeNull();

      answer(post("456", numbers(5)));
      await syncTweetsFromX(account);
      answer(post("456", metrics));
      expect(await syncTweetsFromX(account)).toMatchObject({ added: 0, updated: 0, skipped: 1, errors: [] });
      expect(snapshots("456").map((row) => row.likes)).toEqual([5]);
      expect(await shownLikes()).toEqual(everywhere(5));
    }
  );

  it("keeps the last value of a missing counter", async () => {
    answer(post("456", numbers(5, { impression_count: 900, bookmark_count: 4 })));
    await syncTweetsFromX(account);
    db.update(engagementMetrics).set({ clicks: 6 }).run();
    answer(post("456", { like_count: 0, retweet_count: null }));
    expect(await syncTweetsFromX(account)).toMatchObject({ updated: 1 });
    expect(snapshots("456")[1]).toMatchObject({
      likes: 0, comments: 2, retweets: 3, shares: 3, quotes: 1, impressions: 900, bookmarks: 4, clicks: 6,
    });
  });

  it("leaves a counter that was never sent at its default", async () => {
    answer(post("456", { like_count: 5 }));
    await syncTweetsFromX(account);
    expect(snapshots("456")).toMatchObject([
      { likes: 5, comments: 0, retweets: 0, shares: 0, quotes: 0, impressions: 0, bookmarks: 0, clicks: 0 },
    ]);
  });

  it.each([
    ["an X post", { likes: 12, replies: 3, retweets: 4, quotes: 2 },
      { comments: 3, retweets: 4, shares: 4, quotes: 2, impressions: 0 }],
    ["a post with the names of other platforms", { likes: 12, comments: 7, shares: 5, impressions: 900 },
      { comments: 7, retweets: 0, shares: 5, quotes: 0, impressions: 900 }],
    ["zeros written when the post was published", { likes: 0, replies: 0, retweets: 0, quotes: 0 },
      { comments: 0, retweets: 0, shares: 0, quotes: 0, impressions: 0 }],
    ["values that are no numbers", { replies: "3", retweets: null },
      { comments: 0, retweets: 0, shares: 0, quotes: 0, impressions: 0 }],
  ])("takes a missing counter of the first snapshot from the numbers stored with %s", async (_name, stored, kept) => {
    publish({ engagementSnapshot: JSON.stringify(stored) });
    answer(post("456", { like_count: 20 }));
    expect(await syncTweetsFromX(account)).toMatchObject({ updated: 1, errors: [] });
    expect(snapshots("456")).toMatchObject([{ likes: 20, bookmarks: 0, clicks: 0, ...kept }]);

    // From then on the last snapshot counts, not the older numbers.
    answer(post("456", { like_count: 21, reply_count: 9 }));
    await syncTweetsFromX(account);
    answer(post("456", { like_count: 22 }));
    await syncTweetsFromX(account);
    expect(snapshots("456").at(-1)).toMatchObject({ likes: 22, ...kept, comments: 9 });
  });

  it("stores the views and bookmarks X sends", async () => {
    answer(post("456", numbers(5, { impression_count: 900, bookmark_count: 4 })));
    await syncTweetsFromX(account);
    expect(snapshots("456")).toMatchObject([{ impressions: 900, bookmarks: 4 }]);
    expect(getTopPostsByEngagement(0)).toMatchObject([{ impressions: 900 }]);
    const url = new URL(String(vi.mocked(fetch).mock.calls[1][0]));
    expect(url.searchParams.get("tweet.fields")).toBe("created_at,public_metrics,author_id,entities");
  });
});

describe("an account with more posts than one sync reads", () => {
  it.each([["own posts", syncTweetsFromX], ["mentions", syncMentionsFromX]])(
    "refreshes the newest page on each sync and brings in all older %s once",
    async (_name, run) => {
      const x = timeline(range(175, 101));
      let added = 0;
      for (let round = 1; round <= 4; round++) {
        x.state.likes = round;
        const { result, tokens } = await x.sync(run);
        expect(result.errors).toEqual([]);
        expect(tokens[0]).toBeNull();
        expect(tokens.length).toBeLessThanOrEqual(3);
        expect(snapshots("175").at(-1)?.likes).toBe(round);
        expect(snapshots("175")).toHaveLength(round);
        added += result.added;
      }
      expect(added).toBe(75);
      expect(storedIds()).toEqual(range(175, 101));
      expect(getSyncCursor(account, run === syncTweetsFromX ? "tweets" : "mentions"))
        .toMatchObject({ cursor: null, totalItemsSynced: 75, syncStatus: "completed" });
    }
  );

  it("brings in every post published while older ones are still arriving", async () => {
    const x = timeline(range(175, 101));
    await x.sync();
    x.state.ids = range(200, 101); // 25 new posts: more than the newest page holds
    let added = 30;
    for (let round = 0; round < 8; round++) added += (await x.sync()).result.added;
    expect(added).toBe(100);
    expect(storedIds()).toEqual(range(200, 101));
  });

  it("goes on after the stored page turns out empty", async () => {
    const x = timeline(range(120, 101));
    updateSyncCursor(getSyncCursor(account, "tweets").id, { cursor: "101" });
    expect((await x.sync()).tokens).toEqual([null, "101"]);
    expect(getSyncCursor(account, "tweets").cursor).toBeNull();
    await x.sync();
    expect(storedIds()).toEqual(range(120, 101));
  });

  it("handles a post once when both parts of a sync return it", async () => {
    const x = timeline(range(115, 101));
    updateSyncCursor(getSyncCursor(account, "tweets").id, { cursor: "110" }); // newer posts were deleted
    const { result } = await x.sync();
    expect(result).toMatchObject({ added: 15, updated: 0, skipped: 0, total: 15 });
    expect(snapshots("108")).toHaveLength(1);
  });

  it("keeps its place when the older page fails, with the newest page already refreshed", async () => {
    const x = timeline(range(175, 101));
    const stored = (await x.sync()).result && getSyncCursor(account, "tweets").cursor;
    expect(stored).toBe("146");
    x.state.fail = stored;
    x.state.likes = 2;
    const { result } = await x.sync();
    expect(result.errors).toHaveLength(1);
    expect(snapshots("175").at(-1)?.likes).toBe(2);
    // It refreshed posts, so it is not a failed sync, whether or not it added one.
    expect(result).toMatchObject({ added: 0, updated: 10 });
    expect(getSyncCursor(account, "tweets")).toMatchObject({
      cursor: "146", syncStatus: "completed", lastError: expect.stringContaining("Down"),
    });
    x.state.fail = null;
    for (let round = 0; round < 3; round++) await x.sync();
    expect(storedIds()).toEqual(range(175, 101));
  });

  it("says failed when a sync did nothing before the failure", async () => {
    const x = timeline(range(175, 101));
    updateSyncCursor(getSyncCursor(account, "tweets").id, { cursor: "146" });
    x.state.fail = "146";
    const { result, tokens } = await x.sync(syncTweetsFromX, 1);
    expect(tokens).toEqual(["146"]);
    expect(result).toMatchObject({ added: 0, updated: 0, skipped: 0, total: 0 });
    expect(getSyncCursor(account, "tweets")).toMatchObject({
      cursor: "146", syncStatus: "failed", lastError: expect.stringContaining("Down"),
    });
  });

  it("still reaches the older posts with one page per sync", async () => {
    const x = timeline(range(125, 101));
    for (let round = 0; round < 3; round++) expect((await x.sync(syncTweetsFromX, 1)).tokens).toHaveLength(1);
    expect(storedIds()).toEqual(range(125, 101));
    expect((await x.sync(syncTweetsFromX, 1)).tokens).toEqual([null]);
  });

  it("needs one call when all posts fit on the newest page", async () => {
    const x = timeline(range(110, 101));
    for (let round = 0; round < 3; round++) expect((await x.sync(syncTweetsFromX, 5)).tokens).toEqual([null]);
    expect(storedIds()).toEqual(range(110, 101));
  });

  it("reads a short timeline with as many calls as before", async () => {
    const x = timeline(range(125, 101));
    for (let round = 0; round < 2; round++) {
      expect((await x.sync(syncTweetsFromX, 5)).tokens).toEqual([null, "116", "106"]);
    }
  });
});
