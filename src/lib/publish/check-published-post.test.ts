import { eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as invoke } from "@/app/api/agent-tools/invoke/route";
import { POST } from "@/app/api/content/[id]/check/route";
import { unsavedMessage } from "@/app/dashboard/content/[id]/check-outcome";
import ContentDetailPage from "@/app/dashboard/content/[id]/page";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { handleCompletePublish } from "@/lib/agent-tools/publish-handlers";
import { encrypt } from "@/lib/auth/crypto";
import { db } from "@/lib/db/client";
import {
  getEngagementDirectionSummary,
  getEngagementTypeBreakdown,
  getEngagementVolume,
} from "@/lib/db/queries/analytics";
import { listContactTimeline } from "@/lib/db/queries/contact-timeline";
import { createContact } from "@/lib/db/queries/contacts";
import {
  createContentItem,
  createContentPost,
  deleteContentItem,
  updateContentItem,
  upsertEngagementMetrics,
} from "@/lib/db/queries/content";
import { createMediaAsset } from "@/lib/db/queries/media";
import { createPublishJob, getPublishJobById } from "@/lib/db/queries/publish-jobs";
import { contentActivities, contentPosts, engagementMetrics, platformAccounts, publishJobs } from "@/lib/db/schema";
import type { PublishJobPayload } from "@/lib/publish/types";
import { getXCredentials } from "@/lib/platforms/x/auth";
import { resetCoreTables } from "@/test/db";
import { checkPublishedPost, listCheckablePosts, listPostChecks, type PostCheck } from "./check-published-post";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  notFound: () => { throw new Error("not found"); },
}));

const ID = "1900000000000000001";
const text = "Launch day! https://example.com/launch";
const now = () => Math.floor(Date.now() / 1000);

const signIn = (expiresIn: number) => encrypt(JSON.stringify({
  accessToken: "token", refreshToken: "refresh", expiresAt: now() + expiresIn,
}));

function connect(displayName = "@brand", more: Partial<typeof platformAccounts.$inferInsert> = {}) {
  db.insert(platformAccounts).values({
    id: `account-${displayName}`, platform: "x", displayName, authType: "oauth",
    credentialsEncrypted: signIn(7200),
    ...more,
  }).run();
}

async function publish(opts: { handle?: string; id?: string; payload?: Partial<PublishJobPayload>; contactId?: string } = {}) {
  const item = createContentItem({
    body: text, contentType: "post", platformTarget: "x", status: "draft", origin: "authored",
    direction: "outbound", platformAccountId: null, contactId: opts.contactId ?? null,
  });
  const job = createPublishJob({
    contentItemId: item.id,
    payload: { text, mediaAssetIds: [], platforms: ["x"], composedAt: 1, ...opts.payload },
    platforms: ["x"],
  });
  await handleCompletePublish({
    jobId: job.id, platform: "x", success: true, handle: opts.handle ?? "@Brand", platformPostId: opts.id ?? ID,
  });
  return { item, job };
}

const picture = () => createMediaAsset({
  filename: "launch.png", storagePath: "launch.png", mimeType: "image/png", fileSize: 10,
}).id;

const tweet = (more: Record<string, unknown> = {}) => ({
  id: ID, text: "Launch day! https://t.co/1", author_id: "100",
  entities: { urls: [{ url: "https://t.co/1", expanded_url: "https://example.com/launch" }] },
  public_metrics: {
    like_count: 7, reply_count: 2, retweet_count: 1, quote_count: 0, bookmark_count: 3, impression_count: 250,
  },
  ...more,
});

/** Stands in for X. Nothing in these tests may send a second request on its own. */
function x(body: unknown, init?: ResponseInit) {
  const mock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(body, init));
  vi.stubGlobal("fetch", mock);
  return mock;
}
const snapshots = () => db.select().from(engagementMetrics).all();
const attempts = () => db.select().from(contentActivities).all();
const check = (contentItemId: string) => checkPublishedPost({ contentItemId }, "manual");

describe("checkPublishedPost", () => {
  beforeEach(() => {
    resetCoreTables();
    db.delete(platformAccounts).run();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    // A test that fails halfway must not leave its account waiting for the next one.
    for (const name of ["__signalsUnansweredX", "__signalsPostCheckTurns"]) {
      (Reflect.get(globalThis, name) as Set<string> | undefined)?.clear();
    }
  });

  it("reads one post once and finds the text, picture, link and numbers", async () => {
    connect();
    const { item } = await publish({ payload: { mediaAssetIds: [picture()] } });
    const fetchMock = x({
      data: tweet({ attachments: { media_keys: ["3_1"] } }),
      includes: { media: [{ media_key: "3_1", type: "photo" }] },
    });

    const result = await check(item.id);

    expect(result).toMatchObject({
      read: true, askedAs: "@brand", platformPostId: ID,
      live: { state: "right" }, text: { state: "right" }, media: { state: "right" }, links: { state: "right" },
      linkTargets: [{ url: "https://example.com/launch" }],
      numbers: { likes: 7, replies: 2, reposts: 1, quotes: 0, bookmarks: 3, views: 250 },
      notReportedByX: [],
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(new URL(url).origin + new URL(url).pathname).toBe(`https://api.x.com/2/tweets/${ID}`);
    expect(init?.method ?? "GET").toBe("GET");
    expect(snapshots()).toEqual([expect.objectContaining({ likes: 7, comments: 2, impressions: 250 })]);
    expect(listPostChecks(item.id, ID)).toEqual([result]);
  });

  it("keeps a counter X left out as not reported, whatever the stored row holds", async () => {
    connect();
    const { item } = await publish();
    upsertEngagementMetrics(db.select().from(contentPosts).get()!.id, { likes: 5, bookmarks: 4 });
    x({ data: tweet({ public_metrics: { like_count: 6 } }) });

    const result = await check(item.id);

    expect(result.numbers).toEqual({
      likes: 6, replies: null, reposts: null, quotes: null, bookmarks: null, views: null,
    });
    expect(result.notReportedByX).toEqual(["replies", "reposts", "quotes", "bookmarks", "views"]);
    expect(snapshots().at(-1)).toMatchObject({ likes: 6, bookmarks: 4 });
    const html = await page(item.id);
    expect(html.match(/Not reported by X/g)).toHaveLength(5);
  });

  it("stores no numbers when X sent none", async () => {
    connect();
    const { item } = await publish();
    x({ data: tweet({ public_metrics: undefined }) });
    expect(await check(item.id)).toMatchObject({ read: true, numbers: { likes: null } });
    expect(snapshots()).toEqual([]);
  });

  it("compares with the text that was published, not with a later edit", async () => {
    connect();
    const { item } = await publish();
    updateContentItem(item.id, { body: "Edited afterwards" });
    x({ data: tweet() });
    expect((await check(item.id)).text.state).toBe("right");
  });

  it("doesn't call a post it can't see deleted", async () => {
    connect();
    const { item } = await publish();
    x({ errors: [{
      title: "Not Found Error", detail: `Could not find tweet with id: [${ID}].`,
      type: "https://api.twitter.com/2/problems/resource-not-found",
    }] });

    const result = await check(item.id);

    expect(result).toMatchObject({
      read: false, live: { state: "not_right" }, text: { state: "not_checked" }, numbers: null,
    });
    expect(result.live.detail).toContain(`X didn't show post ${ID} to @brand. Its answer: Not Found Error.`);
    expect(result.live.detail).toContain("for a protected account");
    expect(snapshots()).toEqual([]);
    expect(attempts()).toHaveLength(1);
  });

  it.each([
    ["the sign-in is refused", { title: "Unauthorized" }, { status: 401 }, "refused the sign-in"],
    ["the plan is too small", { detail: "Your plan has no access" }, { status: 403 }, "X refused to read the post: Your plan has no access"],
    ["credits are used up", { detail: "No credits left" }, { status: 402 }, "(402): No credits left"],
    ["the limit is reached", {}, { status: 429, headers: { "x-rate-limit-reset": String(now() + 590) } }, "Try again in 10 minutes"],
    ["X is down", { title: "Down" }, { status: 503 }, "(503): Down"],
    ["the answer holds no post", {}, {}, "without saying why"],
    ["the answer holds another post", { data: tweet({ id: "5" }) }, {}, "without saying why"],
  ])("sends one request and reports the reason when %s", async (_name, body, init, reason) => {
    connect();
    const { item } = await publish();
    const fetchMock = x(body, init);

    const result = await check(item.id);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ read: false, live: { state: "not_checked" }, numbers: null });
    expect(result.live.detail).toContain(reason);
    expect(snapshots()).toEqual([]);
    expect(listPostChecks(item.id, ID)).toEqual([result]);
  });

  it("asks nobody when X isn't connected or another account is", async () => {
    const fetchMock = x({ data: tweet() });
    const { item } = await publish();
    expect(await check(item.id)).toMatchObject({
      askedAs: null, live: { state: "not_checked", detail: "X isn't connected, so Signals can't read the post." },
      text: { detail: "Signals didn't ask X." },
    });

    db.update(platformAccounts).set({
      displayName: "@other", credentialsEncrypted: encrypt(JSON.stringify({ accessToken: "t", refreshToken: "r", expiresAt: now() + 7200 })),
    }).run();
    expect((await check(item.id)).live.detail).toBe(
      "The post was published by @brand, but the connected X account is @other."
    );

    db.update(platformAccounts).set({ displayName: "@brand", status: "needs_reauth" }).run();
    expect((await check(item.id)).live.detail).toBe("@brand has to be connected to X again.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(attempts()).toHaveLength(3);
  });

  it("gives two checks at once one read, one record and one row of numbers", async () => {
    connect();
    const { item } = await publish();
    const fetchMock = x({ data: tweet() });

    const [person, agent] = await Promise.all([
      check(item.id),
      invokeAgentTool("check_published_post", { contentItemId: item.id }),
    ]);

    expect(agent).toEqual(person);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(attempts()).toHaveLength(1);
    expect(snapshots()).toHaveLength(1);
  });

  it("gives the result once when it can't be saved, so that a client doesn't ask X again", async () => {
    connect();
    const { item } = await publish({ payload: { threadTexts: ["Second"] } });
    const fetchMock = x({ data: tweet() });
    db.$client.exec("CREATE TRIGGER locked BEFORE INSERT ON content_activities BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await invoke(new NextRequest("http://localhost/api/agent-tools/invoke", {
        method: "POST", headers: { host: "localhost:3999" },
        body: JSON.stringify({ tool: "check_published_post", input: { contentItemId: item.id } }),
      }));
      expect(response.status).toBe(200);
      const { result } = (await response.json()) as { result: PostCheck };
      expect(result).toMatchObject({
        read: true, text: { state: "right" }, numbers: { likes: 7 }, notSaved: true,
        note:
          "Only the first post of the thread was checked. " +
          "Signals couldn't save this result, so the content page doesn't show it.",
      });
      expect(unsavedMessage(result)).toBe(
        "Signals couldn't save this check, so it isn't shown below. Its result: Nothing wrong found"
      );
    } finally {
      db.$client.exec("DROP TRIGGER locked");
      log.mockRestore();
    }
    expect(fetchMock).toHaveBeenCalledOnce();
    expect([attempts(), snapshots()]).toEqual([[], []]);

    const saved = await check(item.id);
    expect([saved.notSaved, unsavedMessage(saved)]).toEqual([undefined, null]);
    expect(attempts()).toHaveLength(1);
  });

  it("reports an answer it can't read instead of failing", async () => {
    connect();
    const { item } = await publish();
    const fetchMock = x({ data: tweet({ entities: { urls: 5 } }) });
    expect(await check(item.id)).toMatchObject({
      read: false, askedAs: "@brand", live: { state: "not_checked", detail: "Signals couldn't read the post from X." },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("adds no second row of the same numbers in the same second, and a new one later", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    connect();
    const { item } = await publish();
    const fetchMock = x({ data: tweet() });
    await check(item.id);
    vi.setSystemTime(snapshots()[0].snapshotAt * 1000);
    await check(item.id);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(snapshots()).toHaveLength(1);
    vi.setSystemTime((snapshots()[0].snapshotAt + 60) * 1000);
    await check(item.id);
    expect(snapshots()).toHaveLength(2);
  });

  it("checks the first post of a thread and says so", async () => {
    connect();
    const { item } = await publish({ payload: { threadTexts: ["Second"] } });
    x({ data: tweet() });
    expect(await check(item.id)).toMatchObject({
      text: { state: "right" }, note: "Only the first post of the thread was checked.",
    });
  });

  it("doesn't call a thread with a picture on each post wrong", async () => {
    connect();
    const { item } = await publish({ payload: { threadTexts: ["Second"], mediaAssetIds: [picture(), picture()] } });
    x({
      data: tweet({ attachments: { media_keys: ["3_1"] } }),
      includes: { media: [{ media_key: "3_1", type: "photo" }] },
    });
    expect(await check(item.id)).toMatchObject({
      text: { state: "right" }, links: { state: "right" },
      media: { state: "not_checked", detail: expect.stringContaining("which file belongs to which post") },
    });
  });

  it("has nothing to compare for a post sent without a publish job", async () => {
    connect();
    const item = createContentItem({
      body: text, contentType: "reply", status: "published", platformData: JSON.stringify({ xUser: "@Brand" }),
    });
    createContentPost({
      contentItemId: item.id, platformAccountId: "account-@brand", platformPostId: ID, status: "published",
    });
    x({ data: tweet() });
    expect(await check(item.id)).toMatchObject({
      live: { state: "right" }, text: { state: "not_checked" }, media: { state: "not_checked" }, numbers: { likes: 7 },
    });
  });

  it("still checks a post that the same content reposted later", async () => {
    connect();
    const { item } = await publish();
    updateContentItem(item.id, { status: "draft" });
    const repost = createPublishJob({
      contentItemId: item.id,
      payload: { kind: "repost", text: "", mediaAssetIds: [], platforms: ["x"], composedAt: 1, sourcePostId: ID },
      platforms: ["x"],
    });
    // Newer than the job that sent the post, so it is the first one Signals finds.
    db.update(publishJobs).set({ createdAt: now() + 60 }).where(eq(publishJobs.id, repost.id)).run();
    expect(await handleCompletePublish({
      jobId: repost.id, platform: "x", success: true, handle: "@brand", platformPostId: ID,
    })).toMatchObject({ status: "completed" });
    x({ data: tweet() });
    expect(await check(item.id)).toMatchObject({ text: { state: "right" }, links: { state: "right" } });
  });

  it("still checks a dashboard reply that its own content reposted later, but not what else that reposts", async () => {
    connect();
    const item = createContentItem({
      body: text, contentType: "reply", status: "published", platformData: JSON.stringify({ xUser: "@brand" }),
    });
    createContentPost({
      contentItemId: item.id, platformAccountId: "account-@brand", platformPostId: ID, status: "published",
      publishedAt: now() - 60,
    });
    for (const sourcePostId of [ID, "55", "55"]) {
      const repost = createPublishJob({
        contentItemId: item.id,
        payload: { kind: "repost", text: "", mediaAssetIds: [], platforms: ["x"], composedAt: 1, sourcePostId },
        platforms: ["x"],
      });
      expect(await handleCompletePublish({
        jobId: repost.id, platform: "x", success: true, handle: "@brand", platformPostId: sourcePostId,
      })).toMatchObject({ status: "completed" });
    }
    expect(db.select().from(contentPosts).all()).toHaveLength(2);
    expect(listCheckablePosts(item.id)).toMatchObject([{ platformPostId: ID, handle: "brand", sent: null }]);
    x({ data: tweet() });
    expect(await check(item.id)).toMatchObject({ read: true, askedAs: "@brand", text: { state: "not_checked" } });
  });

  it("asks only as the user who published, also after X was connected as another one", async () => {
    connect();
    const fetchMock = x({ data: tweet() });
    const stored = (platformData: string, id: string) => {
      const item = createContentItem({ body: text, contentType: "post", status: "published", platformData });
      createContentPost({ contentItemId: item.id, platformAccountId: "account-@brand", platformPostId: id, status: "published" });
      return item.id;
    };
    const known = stored(JSON.stringify({ xUser: "@brand" }), "1");
    const unknown = stored("{}", "2");
    db.update(platformAccounts).set({ displayName: "@another" }).run();

    expect(await check(known)).toMatchObject({
      askedAs: null, live: {
        state: "not_checked", detail: "The post was published by @brand, but the connected X account is @another.",
      },
    });
    expect(await check(unknown)).toMatchObject({
      askedAs: null, live: {
        state: "not_checked",
        detail: "Signals doesn't know which X account published the post. The connected one is @another.",
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses what isn't a post published here, without asking X", async () => {
    connect();
    const fetchMock = x({ data: tweet() });
    const draft = createContentItem({ body: text, contentType: "post", status: "draft" });
    const imported = createContentItem({ body: text, contentType: "post", status: "imported" });
    createContentPost({ contentItemId: imported.id, platformAccountId: "account-@brand", platformPostId: "5", status: "imported" });
    const repost = await publish({ payload: { kind: "repost", text: "", sourcePostId: ID } });
    for (const item of [draft, imported, repost.item]) {
      await expect(invokeAgentTool("check_published_post", { contentItemId: item.id })).rejects
        .toMatchObject({ code: "VALIDATION_ERROR" });
      expect(await page(item.id)).not.toContain("Post check");
    }
    await expect(invokeAgentTool("check_published_post", { contentItemId: "missing" })).rejects
      .toMatchObject({ code: "NOT_FOUND" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(attempts()).toEqual([]);
  });

  it("gives up on a silent X, so the next check can run", async () => {
    connect();
    const { item } = await publish();
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
    })));
    const silent = check(item.id);
    limit.abort(new DOMException("timed out", "TimeoutError"));
    expect((await silent).live).toEqual({ state: "not_checked", detail: "X didn't answer within 30 seconds." });
    expect(timeout).toHaveBeenCalledWith(30_000);
    timeout.mockRestore();
    x({ data: tweet() });
    expect((await check(item.id)).read).toBe(true);
  });

  it("says nobody asked while X's read limit is known to be used up", async () => {
    connect("@brand", {
      rateLimitState: JSON.stringify({ "/tweets/:id": { limit: 1, remaining: 0, resetsAt: now() + 590 } }),
    });
    const { item } = await publish();
    const fetchMock = x({ data: tweet() });
    const nobody = { state: "not_checked", detail: "Signals didn't ask X." };
    expect(await check(item.id)).toMatchObject({
      read: false, askedAs: null, text: nobody, media: nobody, links: nobody,
      live: { state: "not_checked", detail: "X's limit for reading posts is reached. Try again in 10 minutes." },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("while X doesn't answer the renewal of the sign-in", () => {
    const requests: string[] = [];
    let answerRenewal: (response: Response) => void;

    beforeEach(() => {
      vi.stubEnv("X_CLIENT_ID", "client");
      vi.stubEnv("X_CLIENT_SECRET", "secret");
      vi.useFakeTimers();
      // Node's own timeout signal doesn't follow the test's clock.
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const limit = new AbortController();
        setTimeout(() => limit.abort(new DOMException("timed out", "TimeoutError")), ms);
        return limit.signal;
      });
      requests.length = 0;
      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
        if (init?.signal?.aborted) return Promise.reject(init.signal.reason);
        const { pathname } = new URL(url);
        requests.push(pathname);
        if (pathname === "/2/oauth2/token") return new Promise((resolve) => { answerRenewal = resolve; });
        return Promise.resolve(Response.json({ data: tweet() }));
      }));
      connect("@brand", { credentialsEncrypted: signIn(60) });
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

    /** Start a check and let the 30 seconds pass. */
    async function giveUp(contentItemId: string) {
      const silent = check(contentItemId);
      await vi.advanceTimersByTimeAsync(30_000);
      return silent;
    }
    async function renew() {
      answerRenewal(Response.json({ access_token: "new", refresh_token: "next", expires_in: 7200 }));
      await vi.advanceTimersByTimeAsync(0);
    }

    it("ends the check after 30 seconds and keeps the attempt", async () => {
      const { item } = await publish();
      const result = await giveUp(item.id);
      expect(result).toMatchObject({
        read: false, live: { state: "not_checked", detail: "X didn't answer within 30 seconds." },
      });
      expect(listPostChecks(item.id, ID)).toEqual([result]);
      await renew();
    });

    it("sends no second renewal for the same or another post", async () => {
      const { item } = await publish();
      const { item: other } = await publish({ id: "77" });
      await giveUp(item.id);
      for (const contentItemId of [item.id, other.id]) {
        expect(await check(contentItemId)).toMatchObject({
          askedAs: null,
          live: {
            state: "not_checked",
            detail: "X still hasn't answered an earlier check. Try again in a few minutes.",
          },
          text: { detail: "Signals didn't ask X." },
        });
      }
      expect(requests).toEqual(["/2/oauth2/token"]);
      await renew();
    });

    it("saves a late sign-in, sends no late read, and reads the post in the next check", async () => {
      const { item } = await publish();
      await giveUp(item.id);
      await renew();
      expect(getXCredentials("account-@brand")).toMatchObject({ accessToken: "new", refreshToken: "next" });
      expect(requests).toEqual(["/2/oauth2/token"]);
      expect(await check(item.id)).toMatchObject({ read: true, askedAs: "@brand" });
      expect(requests).toEqual(["/2/oauth2/token", `/2/tweets/${ID}`]);
    });

    it("asks again after X refused the late renewal and the account was connected again", async () => {
      const { item } = await publish();
      await giveUp(item.id);
      answerRenewal(Response.json({ error: "invalid_request" }, { status: 400 }));
      await vi.advanceTimersByTimeAsync(0);
      expect((await check(item.id)).live.detail).toBe("@brand has to be connected to X again.");
      db.update(platformAccounts).set({ status: "active", credentialsEncrypted: signIn(7200) }).run();
      expect((await check(item.id)).read).toBe(true);
    });

    it("ends a check that waits for the silent one, without a second renewal", async () => {
      const { item } = await publish();
      const { item: other } = await publish({ id: "77" });
      const waiting = Promise.all([check(item.id), check(other.id)]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await waiting).map((result) => result.live.detail)).toEqual([
        "X didn't answer within 30 seconds.",
        "X still hasn't answered an earlier check. Try again in a few minutes.",
      ]);
      expect(requests).toEqual(["/2/oauth2/token"]);
      await renew();
      expect((await check(other.id)).askedAs).toBe("@brand");
    });
  });

  describe("two checks at once with a sign-in that has run out", () => {
    const used: (string | null)[] = [];
    let refuse: boolean;
    let lose: boolean;

    beforeEach(() => {
      vi.stubEnv("X_CLIENT_ID", "client");
      vi.stubEnv("X_CLIENT_SECRET", "secret");
      used.length = 0;
      refuse = false;
      lose = false;
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        const { pathname } = new URL(url);
        if (pathname !== "/2/oauth2/token") {
          expect(new Headers(init?.headers).get("authorization")).toBe("Bearer new");
          return Response.json({ data: tweet({ id: pathname.split("/").at(-1) }) });
        }
        // Like X: a refresh token works once.
        const token = new URLSearchParams(init?.body as URLSearchParams).get("refresh_token");
        const again = used.includes(token);
        used.push(token);
        if (lose) throw new TypeError("fetch failed");
        return again || refuse
          ? Response.json({ error: "invalid_request" }, { status: 400 })
          : Response.json({ access_token: "new", refresh_token: "next", expires_in: 7200 });
      }));
      connect("@brand", { credentialsEncrypted: signIn(-60) });
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    async function both() {
      const { item } = await publish();
      const { item: other } = await publish({ id: "77" });
      const results = await Promise.all([check(item.id), check(other.id)]);
      expect(listPostChecks(item.id, ID)).toEqual([results[0]]);
      expect(listPostChecks(other.id, "77")).toEqual([results[1]]);
      return results.map((result) => result.live);
    }

    it("renews it once and reads both posts", async () => {
      expect(await both()).toEqual(Array(2).fill({ state: "right", detail: "X shows the post to @brand." }));
      expect(used).toEqual(["refresh"]);
      expect(db.select().from(platformAccounts).get()?.status).toBe("active");
      expect(getXCredentials("account-@brand")).toMatchObject({ accessToken: "new", refreshToken: "next" });
    });

    it("sends no second renewal after X refused the first", async () => {
      refuse = true;
      expect((await both()).map((live) => live.detail)).toEqual([
        "X refused the sign-in of the connected account. Connect X again in Settings if this stays.",
        "@brand has to be connected to X again.",
      ]);
      expect(used).toEqual(["refresh"]);
    });

    it("sends no second renewal behind one that got no answer, but does so for a later check", async () => {
      lose = true;
      const ids = [];
      for (const id of [ID, "77", "78"]) ids.push((await publish({ id })).item.id);
      const results = await Promise.all(ids.map(check));
      const waited = "The check before this one got no answer when it renewed the sign-in. Try again in a minute.";
      expect(results.map((result) => [result.askedAs, result.live.detail])).toEqual([
        ["@brand", "Signals couldn't read the post from X."], [null, waited], [null, waited],
      ]);
      expect(used).toEqual(["refresh"]);

      lose = false;
      used.length = 0;
      expect((await check(ids[1])).read).toBe(true);
      expect(used).toEqual(["refresh"]);
    });
  });

  it("says that X wasn't asked when the stored sign-in can't be used", async () => {
    vi.stubEnv("X_CLIENT_ID", "");
    vi.stubEnv("X_CLIENT_SECRET", "");
    connect("@brand", { credentialsEncrypted: signIn(-60) });
    const { item } = await publish();
    const fetchMock = x({ data: tweet() });
    const nobody = { askedAs: null, read: false, text: { detail: "Signals didn't ask X." } };
    expect(await check(item.id)).toMatchObject({
      ...nobody, live: { state: "not_checked", detail: expect.stringContaining("X client ID and secret for that are missing") },
    });
    db.update(platformAccounts).set({ credentialsEncrypted: "unreadable" }).run();
    expect(await check(item.id)).toMatchObject({
      ...nobody, live: { state: "not_checked", detail: "Signals can't use the stored sign-in of @brand. Connect X again in Settings." },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lets a check wait 30 seconds for its turn, and another account not at all", async () => {
    vi.useFakeTimers();
    const started: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      const id = new URL(url).pathname.split("/").at(-1)!;
      started.push(id);
      return new Promise((resolve) => {
        setTimeout(() => resolve(Response.json({ data: tweet({ id }) })), 20_000);
      });
    }));
    connect();
    connect("@other");
    const start = async (id: string, handle?: string) => check((await publish({ id, handle })).item.id);
    const checks = [start("1"), start("2"), start("3"), start("4", "@other")];

    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(["1", "4"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(started).toEqual(["1", "4", "2"]);
    expect(await checks[2]).toMatchObject({
      read: false, askedAs: null, text: { detail: "Signals didn't ask X." },
      live: {
        state: "not_checked",
        detail: "Other checks with this X account are still running. Try again in a minute.",
      },
    });

    // The third gave up, but the second is still being read: a new check waits for it.
    const next = start("5");
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(["1", "4", "2"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(started).toEqual(["1", "4", "2", "5"]);
    expect((await Promise.all([checks[0], checks[1], checks[3], next])).map((result) => result.read))
      .toEqual([true, true, true, true]);
  });

  describe("two checks at once end before the command-line client gives up", () => {
    const CLIENT_LIMIT = 60_000;
    let requests: string[];

    /** X answers the first read after this time, if at all, and no other one. */
    function silentX(firstAnswerAfter?: number) {
      vi.useFakeTimers();
      // Node's own timeout signal doesn't follow the test's clock.
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const limit = new AbortController();
        setTimeout(() => limit.abort(new DOMException("timed out", "TimeoutError")), ms);
        return limit.signal;
      });
      requests = [];
      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => new Promise((resolve, reject) => {
        const id = new URL(url).pathname.split("/").at(-1)!;
        requests.push(id);
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        if (requests.length === 1 && firstAnswerAfter) {
          setTimeout(() => resolve(Response.json({ data: tweet({ id }) })), firstAnswerAfter);
        }
      })));
      connect();
    }
    afterEach(() => { vi.restoreAllMocks(); });

    /** The results of the checks, and after how many milliseconds each was there. */
    async function together(ids: string[]) {
      const items = [];
      for (const id of ids) items.push((await publish({ id })).item.id);
      const start = Date.now();
      const all = Promise.all(items.map((id) => check(id).then((result) => ({ result, after: Date.now() - start }))));
      await vi.advanceTimersByTimeAsync(2 * CLIENT_LIMIT);
      return all;
    }

    it("with one read when X is silent", async () => {
      silentX();
      const checks = await together(["1", "2", "3"]);
      expect(requests).toEqual(["1"]);
      for (const { after } of checks) expect(after).toBeLessThanOrEqual(30_000);
      expect(checks[0].result.live.detail).toBe("X didn't answer within 30 seconds.");
      for (const { result } of checks.slice(1)) {
        expect(result).toMatchObject({ read: false, askedAs: null, text: { detail: "Signals didn't ask X." } });
      }
      // Nothing is left behind for a check that starts later.
      x({ data: tweet({ id: "2" }) });
      expect((await checkPublishedPost({ contentItemId: checks[1].result.contentItemId }, "manual")).read).toBe(true);
    });

    it("also when the second had to wait long before X went silent", async () => {
      silentX(25_000);
      const [first, second] = await together(["1", "2"]);
      expect(requests).toEqual(["1", "2"]);
      expect(first.result.read).toBe(true);
      expect(second.result).toMatchObject({
        read: false, askedAs: "@brand", live: { detail: "X didn't answer within 25 seconds." },
      });
      expect(second.after).toBeLessThanOrEqual(50_000);
    });
  });

  it("is not counted as engagement in Analytics", async () => {
    connect();
    const { item } = await publish();
    db.insert(contentActivities).values({
      id: "like", activityType: "like", direction: "inbound", occurredAt: now(), source: "test", contentItemId: item.id,
    }).run();
    const charts = () => [getEngagementVolume(0), getEngagementDirectionSummary(0), getEngagementTypeBreakdown(0)];
    const before = charts();
    expect(before[2]).toEqual([{ type: "like", count: 1 }]);
    x({ data: tweet() });
    await check(item.id);
    expect(attempts()).toHaveLength(2);
    expect(charts()).toEqual(before);
  });

  it("never changes the publish job", async () => {
    connect();
    const { item, job } = await publish();
    const before = getPublishJobById(job.id);
    x({}, { status: 503 });
    await check(item.id);
    expect(getPublishJobById(job.id)).toEqual(before);
  });

  it("stays off a contact's timeline and goes when the post is deleted", async () => {
    connect();
    const contact = createContact({ name: "Ada Lovelace" });
    const { item } = await publish({ contactId: contact.id });
    x({ data: tweet() });
    await check(item.id);
    expect(listContactTimeline(contact.id).data).toEqual([]);
    expect(deleteContentItem(item.id)).toBe(true);
    expect(attempts()).toEqual([]);
  });
});

async function page(id: string) {
  return renderToStaticMarkup(await ContentDetailPage({ params: Promise.resolve({ id }) }));
}

describe("the content page and its button", () => {
  beforeEach(() => {
    resetCoreTables();
    db.delete(platformAccounts).run();
    connect();
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  const press = (id: string, body: unknown = {}) =>
    POST(new NextRequest(`http://localhost/api/content/${id}/check`, { method: "POST", body: JSON.stringify(body) }), {
      params: Promise.resolve({ id }),
    });

  it("shows the last result and the earlier ones", async () => {
    const { item } = await publish();
    expect(await page(item.id)).toContain("Not checked yet.");
    expect(await page(item.id)).toContain("Each check reads one post");

    x({}, { status: 503 });
    expect((await press(item.id)).status).toBe(200);
    x({ data: tweet({ text: "Launch night! https://t.co/1" }) });
    const response = await press(item.id, { platformPostId: ID });
    const { check } = (await response.json()) as { check: PostCheck };
    expect(check.text.state).toBe("not_right");

    const html = await page(item.id);
    expect(html).toContain("first at character 8");
    expect(html).toContain("Not right");
    expect(html).toContain("Earlier checks (1)");
    expect(html).toContain("(503)");
  });

  it("answers a wrong request with the reason", async () => {
    expect((await press("missing")).status).toBe(404);
    const { item } = await publish();
    expect((await press(item.id, { platformPostId: "5" })).status).toBe(400);
    expect((await press(item.id, { platformPostId: 5 })).status).toBe(400);
  });
});
