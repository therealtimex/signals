import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCompletePublish } from "@/lib/agent-tools/publish-handlers";
import { encrypt } from "@/lib/auth/crypto";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import {
  createContentItem,
  createContentPost,
  deleteContentItem,
  getContentItem,
  getContentItemDetail,
  updateContentItem,
} from "@/lib/db/queries/content";
import { upsertLaunch } from "@/lib/db/queries/launches";
import { createIdentity } from "@/lib/db/queries/identities";
import { createMediaAsset, getMediaForContentItem, linkMediaToContent } from "@/lib/db/queries/media";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { createPublishJob, getPublishJobById } from "@/lib/db/queries/publish-jobs";
import {
  contentActivities,
  contentItems,
  contentPosts,
  engagementMetrics,
  graphEdges,
  launches,
  platformAccounts,
  platformTargets,
  variants,
} from "@/lib/db/schema";
import { syncMentionsFromX, syncTweetsFromX } from "@/lib/platforms/sync-content";
import { importXArchiveTweets } from "@/lib/platforms/x/archive-import";
import type { PublishJobKind } from "@/lib/publish/types";
import { resetCoreTables } from "@/test/db";

const ACCOUNT = "x-account";
const POST_ID = "1900000000000000001";
const now = Math.floor(Date.now() / 1000);
const text = "We shipped the new importer today";
const at = (seconds: number) => new Date(seconds * 1000).toISOString();

/** Runs the ordinary X sync on a timeline that holds exactly the published post. */
async function syncPublishedPost(
  likes = 4,
  mentions: string[] = [],
  post: Record<string, unknown> = {},
  sync: typeof syncTweetsFromX = syncTweetsFromX,
  username = "brand"
) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("/users/me?")) return Response.json({ data: { id: "100", username, name: "Brand" } });
    const full: Record<string, unknown> = {
      created_at: at(now), author_id: "100",
      public_metrics: { like_count: likes, reply_count: 2, retweet_count: 1, quote_count: 0 },
      entities: { mentions: mentions.map((id) => ({ id })) },
      ...post,
    };
    // Like X: beside the ID and the text a post has only the fields that were asked for.
    const asked = new URL(url).searchParams.get("tweet.fields")!.split(",");
    return Response.json({
      data: [{ id: POST_ID, text: post.text ?? text, ...Object.fromEntries(asked.map((name) => [name, full[name]])) }],
    });
  }));
  return sync(ACCOUNT, { maxPages: 1 });
}

function draftWithJob(opts: { kind?: PublishJobKind; text?: string } = {}) {
  const item = createContentItem({
    body: text, title: "Importer launch", contentType: "post", platformTarget: "x",
    status: "draft", origin: "authored", direction: "outbound", platformAccountId: null,
  });
  const job = createPublishJob({
    contentItemId: item.id,
    payload: {
      kind: opts.kind, text: opts.text ?? text, mediaAssetIds: [], platforms: ["x"], composedAt: 1,
      ...(opts.kind === "repost" ? { sourcePostId: POST_ID } : {}),
    },
    platforms: ["x"],
  });
  return { item, job };
}

const report = (jobId: string, handle = "@brand") => handleCompletePublish({
  jobId, platform: "x", success: true, handle, platformPostId: POST_ID,
  platformUrl: `https://x.com/brand/status/${POST_ID}`,
});
const items = () => db.select().from(contentItems).all();
const posts = () => db.select().from(contentPosts).all();

describe("complete_publish after a sync already imported the post", () => {
  beforeEach(() => {
    resetCoreTables();
    db.delete(platformAccounts).run();
    db.insert(platformAccounts).values({
      id: ACCOUNT, platform: "x", displayName: "@brand", authType: "oauth",
      credentialsEncrypted: encrypt(JSON.stringify({
        accessToken: "token", refreshToken: "refresh", expiresAt: Math.floor(Date.now() / 1000) + 7200,
      })),
    }).run();
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("keeps one post with the draft, the job, the media and the numbers of both", async () => {
    const { item, job } = draftWithJob();
    const asset = createMediaAsset({
      filename: "launch.png", storagePath: "launch.png", mimeType: "image/png", fileSize: 10,
    });
    linkMediaToContent(asset.id, item.id);
    updateContentItem(item.id, { status: "queued" }); // Every send does this when it creates the job.
    expect(await syncPublishedPost(4)).toMatchObject({ added: 1, errors: [] });
    expect(items()).toHaveLength(2);

    expect(await report(job.id)).toMatchObject({ status: "completed" });

    expect(items().map((row) => row.id)).toEqual([item.id]);
    expect(posts()).toEqual([expect.objectContaining({
      contentItemId: item.id, platformAccountId: ACCOUNT, platformPostId: POST_ID,
      platformUrl: `https://x.com/brand/status/${POST_ID}`, status: "published",
      targetId: expect.any(String), publishedAt: now,
    })]);
    expect(getContentItem(item.id)).toMatchObject({ status: "published", title: "Importer launch" });
    expect(getMediaForContentItem(item.id).map((row) => row.id)).toEqual([asset.id]);
    expect(getContentItemDetail(item.id)?.latestMetrics).toMatchObject({ likes: 4, comments: 2 });
    expect(getPublishJobById(job.id)).toMatchObject({ status: "completed", contentItemId: item.id });
  });

  it("answers a repeated callback without another post, and later syncs add numbers to it", async () => {
    const { item, job } = draftWithJob();
    await syncPublishedPost(4);
    await report(job.id);

    expect(await report(job.id)).toMatchObject({ idempotent: true });
    expect(await syncPublishedPost(9)).toMatchObject({ added: 0, updated: 1, errors: [] });

    expect(posts()).toHaveLength(1);
    expect(items()).toHaveLength(1);
    expect(getContentItemDetail(item.id)?.latestMetrics?.likes).toBe(9);
    expect(db.select().from(engagementMetrics).all()).toHaveLength(2);
  });

  it("keeps what was already linked to the imported post", async () => {
    const { item, job } = draftWithJob();
    const contact = createContact({ name: "Ada Lovelace" });
    createIdentity({ contactId: contact.id, platform: "x", platformUserId: "200", platformHandle: "ada" });
    await syncPublishedPost(4, ["200"]);
    const imported = items().find((row) => row.id !== item.id)!;
    expect(imported.contactId).toBe(contact.id);
    const picture = createMediaAsset({
      filename: "seen.png", storagePath: "seen.png", mimeType: "image/png", fileSize: 10,
    });
    linkMediaToContent(picture.id, imported.id);
    db.insert(contentActivities).values({
      id: "activity", activityType: "like", occurredAt: 1, source: "test", contentItemId: imported.id,
      contentPostId: posts()[0].id,
    }).run();
    db.insert(graphEdges).values({
      id: "edge", srcType: "contact", srcId: contact.id, dstType: "content", dstId: imported.id,
      edgeType: "engaged_with",
    }).run();
    db.insert(contentItems).values({
      id: "answer", contentType: "reply", status: "imported", origin: "received", parentItemId: imported.id,
    }).run();

    expect(await report(job.id)).toMatchObject({ status: "completed" });

    expect(getContentItem(imported.id)).toBeUndefined();
    expect(getContentItem(item.id)?.contactId).toBe(contact.id);
    expect(getMediaForContentItem(item.id).map((row) => row.id)).toEqual([picture.id]);
    expect(db.select().from(contentActivities).get()).toMatchObject({ contentItemId: item.id });
    expect(db.select().from(graphEdges).all()).toEqual([expect.objectContaining({ dstId: item.id })]);
    expect(getContentItem("answer")?.parentItemId).toBe(item.id);
  });

  it.each([
    ["a link and a picture", "Read https://example.com/a?b=1.", {
      text: "Read https://t.co/1. https://t.co/2",
      entities: { urls: [
        { url: "https://t.co/1", expanded_url: "https://example.com/a?b=1" },
        { url: "https://t.co/2", expanded_url: `https://x.com/brand/status/${POST_ID}/photo/1` },
      ] },
    }],
    ["a long text that X cuts short in a timeline", "Our news & more. ".repeat(40), {
      text: `${"Our news &amp; more. ".repeat(12)}Our… https://t.co/3`,
      entities: { urls: [{ url: "https://t.co/3", expanded_url: `https://twitter.com/i/web/status/${POST_ID}` }] },
    }],
    ["a clock that differs a little", text, { created_at: at(now - 120) }],
    ["a link to someone else's video", "Look https://x.com/bob/status/55/video/1", {
      text: "Look https://t.co/1",
      entities: { urls: [{ url: "https://t.co/1", expanded_url: "https://x.com/bob/status/55/video/1", media_key: "7_1" }] },
    }],
  ])("joins the copy of a post with %s", async (_name, sent, post) => {
    const { item, job } = draftWithJob({ text: sent });
    await syncPublishedPost(4, [], post);

    expect(await report(job.id)).toMatchObject({ status: "completed" });
    expect(items().map((row) => row.id)).toEqual([item.id]);
  });

  it("joins an own post that names its author, when the mentions were synced first", async () => {
    const { item, job } = draftWithJob({ text: "Follow @brand today: https://example.com/a" });
    await syncPublishedPost(4, [], {
      text: "Follow @brand today: https://t.co/1",
      entities: {
        mentions: [{ id: "100" }], urls: [{ url: "https://t.co/1", expanded_url: "https://example.com/a" }],
      },
    }, syncMentionsFromX);
    expect(items().find((row) => row.id !== item.id)).toMatchObject({ origin: "received", status: "imported" });
    expect(await report(job.id)).toMatchObject({ status: "completed" });
    expect(items()).toEqual([expect.objectContaining({ id: item.id, origin: "authored", direction: "outbound" })]);
  });

  it("joins a post of a user who took another name on X after connecting", async () => {
    const { item, job } = draftWithJob();
    await syncPublishedPost(4, [], {}, syncTweetsFromX, "brand_new");
    expect(await report(job.id, "@brand_new")).toMatchObject({ status: "completed" });
    expect(items().map((row) => row.id)).toEqual([item.id]);
  });

  it("moves writing that draws on the imported copy", async () => {
    const { item, job } = draftWithJob();
    await syncPublishedPost(4);
    const imported = items().find((row) => row.id !== item.id)!;
    const source = {
      id: "src_launch1", kind: "content_item", contentItemId: imported.id,
      sensitivity: { level: "public", reason: "public_default" },
    };
    const launch = upsertLaunch({
      name: "Follow-up", metadata: { writing: { schemaVersion: 1, sources: [source] } },
    });
    db.insert(variants).values({
      id: "variant", launchId: launch.id,
      metadata: JSON.stringify({ writing: { lineage: { adaptedFromContentItemId: imported.id, sourceIds: [] } } }),
    }).run();

    expect(await report(job.id)).toMatchObject({ status: "completed" });

    expect(JSON.stringify([db.select().from(launches).all(), db.select().from(variants).all()])).not.toContain(imported.id);
    expect(JSON.parse(db.select().from(variants).get()!.metadata!).writing.lineage.adaptedFromContentItemId).toBe(item.id);
    // Saving the launch reads its sources again and fails when one is gone.
    expect(() => upsertLaunch({
      id: launch.id, name: launch.name, metadata: { writing: { runs: [] } },
    })).not.toThrow();
  });

  describe("refuses to join a post that isn't the job's, and changes nothing", () => {
    const everything = () => ({
      items: items(), posts: posts(), metrics: db.select().from(engagementMetrics).all(),
      targets: db.select().from(platformTargets).all(),
    });

    async function refused(jobId: string, reason: string, handle?: string) {
      const before = everything();
      expect(before.items).toHaveLength(2);
      expect(await report(jobId, handle)).toEqual({ error: expect.stringContaining(reason) });
      expect(everything()).toEqual(before);
      expect(getPublishJobById(jobId)).toMatchObject({ status: "queued", targetsParsed: [{ status: "pending" }] });
    }

    it("a mention by someone else", async () => {
      const { job } = draftWithJob();
      await syncPublishedPost(4, [], { author_id: "200" }, syncMentionsFromX);
      await refused(job.id, "someone else wrote it");
    });

    it("an older post with the same text", async () => {
      const { job } = draftWithJob();
      await syncPublishedPost(4, [], { created_at: at(now - 3600) });
      await refused(job.id, "published before this publish job was created");
    });

    it("a post without a date", async () => {
      const { job } = draftWithJob();
      await syncPublishedPost(4, [], { created_at: undefined });
      await refused(job.id, "doesn't know when it was published");
    });

    it("a post of another account than the one that published", async () => {
      const { job } = draftWithJob();
      await syncPublishedPost();
      await refused(job.id, "It is a post of @brand, and this job publishes as @second.", "@second");
    });

    it("a post of the user X was connected as before", async () => {
      const { job } = draftWithJob();
      db.update(platformAccounts).set({ displayName: "@old" }).run();
      await syncPublishedPost(4, [], {}, syncTweetsFromX, "old");
      db.update(platformAccounts).set({ displayName: "@brand" }).run();
      await refused(job.id, "It is a post of @old, and this job publishes as @brand.");
    });

    it("a post imported before Signals stored who wrote it, until that entry is deleted", async () => {
      const { item, job } = draftWithJob();
      await syncPublishedPost();
      db.update(contentItems).set({ platformData: JSON.stringify({ authorId: "100" }) })
        .where(eq(contentItems.status, "imported")).run();
      await refused(job.id, "or by an earlier version");

      deleteContentItem(items().find((row) => row.id !== item.id)!.id);
      expect(await report(job.id)).toMatchObject({ status: "completed" });
    });

    it("a post imported from an X archive, until that entry is deleted", async () => {
      const { item, job } = draftWithJob();
      importXArchiveTweets([{
        idStr: POST_ID, fullText: text, createdAt: at(now), favoriteCount: 0, retweetCount: 0, isReply: false,
      }], ACCOUNT, "100");
      await refused(job.id, "or it was imported from an X archive");

      deleteContentItem(items().find((row) => row.id !== item.id)!.id);
      expect(await report(job.id)).toMatchObject({ status: "completed" });
    });

    it("a post with another text", async () => {
      const { job } = draftWithJob();
      await syncPublishedPost(4, [], { text: "Something else we wrote today" });
      await refused(job.id, "text isn't the text");
    });

    it("a post with another link", async () => {
      const { job } = draftWithJob({ text: "Read https://example.com/a" });
      await syncPublishedPost(4, [], {
        text: "Read https://t.co/1",
        entities: { urls: [{ url: "https://t.co/1", expanded_url: "https://example.com/b" }] },
      });
      await refused(job.id, "text isn't the text");
    });

    it("a long post with another beginning", async () => {
      const { job } = draftWithJob({ text: "Our news and more. ".repeat(40) });
      await syncPublishedPost(4, [], {
        text: `${"Your news and more. ".repeat(12)}Your… https://t.co/3`,
        entities: { urls: [{ url: "https://t.co/3", expanded_url: `https://x.com/i/web/status/${POST_ID}` }] },
      });
      await refused(job.id, "text isn't the text");
    });
  });

  it("finishes a callback that stopped after the post was saved", async () => {
    const { item, job } = draftWithJob();
    createContentPost({
      contentItemId: item.id, platformAccountId: ACCOUNT, platformPostId: POST_ID, status: "published",
    });

    expect(await report(job.id)).toMatchObject({ status: "completed" });
    expect(posts()).toEqual([expect.objectContaining({ contentItemId: item.id, targetId: expect.any(String) })]);
  });

  describe("when the content is published again", () => {
    function nextJob(contentItemId: string, kind?: PublishJobKind) {
      updateContentItem(contentItemId, { status: "draft", body: "New text" });
      return createPublishJob({
        contentItemId,
        payload: { kind, text: "New text", mediaAssetIds: [], platforms: ["x"], composedAt: 1, sourcePostId: POST_ID },
        platforms: ["x"],
      });
    }
    const state = (contentItemId: string) => ({ item: getContentItem(contentItemId), posts: posts() });

    it("refuses the post of the earlier job, still answers that job, and then takes the new post", async () => {
      const { item, job } = draftWithJob();
      await report(job.id);
      const next = nextJob(item.id);
      const before = state(item.id);

      expect(await report(next.id)).toEqual({
        error: expect.stringContaining("An earlier publish job of this content already reported it."),
      });
      expect(state(item.id)).toEqual(before);
      expect(getPublishJobById(next.id)).toMatchObject({ status: "queued", targetsParsed: [{ status: "pending" }] });
      expect(await report(job.id)).toMatchObject({ idempotent: true });

      expect(await handleCompletePublish({
        jobId: next.id, platform: "x", success: true, handle: "@brand", platformPostId: "1900000000000000002",
      })).toMatchObject({ status: "completed" });
      expect(posts()).toHaveLength(2);
    });

    it("refuses an older post that no job reported", async () => {
      const { item, job } = draftWithJob();
      createContentPost({
        contentItemId: item.id, platformAccountId: ACCOUNT, platformPostId: POST_ID, status: "published",
        publishedAt: now - 3600,
      });
      const before = state(item.id);
      expect(await report(job.id)).toEqual({ error: expect.stringContaining("before this publish job was created") });
      expect(state(item.id)).toEqual(before);
    });

    it("takes the earlier post when the new job reposted it", async () => {
      const { item, job } = draftWithJob();
      await report(job.id);
      const before = posts();
      expect(await report(nextJob(item.id, "repost").id)).toMatchObject({ status: "completed" });
      expect(posts()).toEqual(before);
    });
  });

  describe("with two profiles in one job", () => {
    function jobForTwoProfiles(kind?: PublishJobKind) {
      const connection = ensureBrowserConnection({ sessionName: "signals-publish" });
      const [first, second] = ["@brand", "@second"].map((handle) => registerPlatformTarget({
        connectionId: connection.id, platform: "x", kind: "profile", name: handle, handle,
        platformAccountId: ACCOUNT, source: "test",
      }).id);
      const { item } = draftWithJob();
      const job = createPublishJob({
        contentItemId: item.id,
        payload: { kind, text, mediaAssetIds: [], platforms: ["x"], composedAt: 1, sourcePostId: POST_ID },
        platforms: ["x"],
        targets: [first, second].map((targetId) => ({ platform: "x", targetId, status: "pending" })),
      });
      const reportFor = (targetId: string, handle: string, platformPostId = POST_ID) =>
        handleCompletePublish({ jobId: job.id, platform: "x", targetId, success: true, handle, platformPostId });
      const states = () => getPublishJobById(job.id)?.targetsParsed.map((target) => target.status);
      return { first, second, reportFor, states };
    }

    it("refuses the post of the first one for the second, and then takes the right one", async () => {
      const { first, second, reportFor, states } = jobForTwoProfiles();
      await reportFor(first, "@brand");
      const before = posts();

      expect(await reportFor(second, "@second")).toEqual({
        error: expect.stringContaining("already reported for another profile"),
      });
      expect(posts()).toEqual(before);
      expect(states()).toEqual(["published", "pending"]);

      expect(await reportFor(second, "@second", "1900000000000000002")).toMatchObject({ status: "completed" });
      expect(posts().map((post) => post.targetId)).toEqual([first, second]);
    });

    it("takes the same post for both when they reposted it", async () => {
      const { first, second, reportFor, states } = jobForTwoProfiles("repost");
      await reportFor(first, "@brand");
      await reportFor(second, "@second");
      expect(states()).toEqual(["published", "published"]);
    });

    it("takes a repeated report for the same profile", async () => {
      const { first, reportFor, states } = jobForTwoProfiles();
      const [{ id: contentItemId }] = items();
      createContentPost({
        contentItemId, platformAccountId: ACCOUNT, targetId: first, platformPostId: POST_ID, status: "published",
      });
      await reportFor(first, "@brand");
      expect(states()).toEqual(["published", "pending"]);
      expect(posts()).toHaveLength(1);
    });
  });

  it("leaves the original alone when the job was a repost of it", async () => {
    await syncPublishedPost(4);
    const [original] = items();
    const { item, job } = draftWithJob({ kind: "repost" });

    expect(await report(job.id)).toMatchObject({ status: "completed" });

    expect(posts()).toEqual([expect.objectContaining({ contentItemId: original.id, status: "imported" })]);
    expect(getContentItem(original.id)).toMatchObject({ status: "imported" });
    expect(getContentItem(item.id)).toMatchObject({ status: "published" });
  });

  it("refuses a post that another published item owns, and changes neither", async () => {
    const first = draftWithJob();
    await report(first.job.id);
    const second = draftWithJob();
    const before = { items: items(), posts: posts() };

    expect(await report(second.job.id)).toMatchObject({
      error: expect.stringContaining("already belongs to another content item"),
    });

    expect({ items: items(), posts: posts() }).toEqual(before);
    expect(getPublishJobById(second.job.id)?.targetsParsed[0].status).toBe("pending");
  });
});
