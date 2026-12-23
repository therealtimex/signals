import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCompletePublish } from "@/lib/agent-tools/publish-handlers";
import { encrypt } from "@/lib/auth/crypto";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import {
  createContentItem,
  createContentPost,
  getContentItem,
  getContentItemDetail,
} from "@/lib/db/queries/content";
import { createIdentity } from "@/lib/db/queries/identities";
import { createMediaAsset, getMediaForContentItem, linkMediaToContent } from "@/lib/db/queries/media";
import { createPublishJob, getPublishJobById } from "@/lib/db/queries/publish-jobs";
import {
  contentActivities,
  contentItems,
  contentPosts,
  engagementMetrics,
  graphEdges,
  platformAccounts,
} from "@/lib/db/schema";
import { syncTweetsFromX } from "@/lib/platforms/sync-content";
import type { PublishJobKind } from "@/lib/publish/types";
import { resetCoreTables } from "@/test/db";

const ACCOUNT = "x-account";
const POST_ID = "1900000000000000001";
const POSTED_AT = "2026-01-10T12:00:00Z";
const text = "We shipped the new importer today";

/** Runs the ordinary X sync on a timeline that holds exactly the published post. */
async function syncPublishedPost(likes = 4, mentions: string[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    Response.json(url.includes("/users/me?")
      ? { data: { id: "100", username: "brand", name: "Brand" } }
      : {
          data: [{
            id: POST_ID, text, created_at: POSTED_AT, author_id: "100",
            public_metrics: { like_count: likes, reply_count: 2, retweet_count: 1, quote_count: 0 },
            entities: { mentions: mentions.map((id) => ({ id })) },
          }],
        })));
  return syncTweetsFromX(ACCOUNT, { maxPages: 1 });
}

function draftWithJob(opts: { kind?: PublishJobKind } = {}) {
  const item = createContentItem({
    body: text, title: "Importer launch", contentType: "post", platformTarget: "x",
    status: "draft", origin: "authored", direction: "outbound", platformAccountId: null,
  });
  const job = createPublishJob({
    contentItemId: item.id,
    payload: {
      kind: opts.kind, text, mediaAssetIds: [], platforms: ["x"], composedAt: 1,
      ...(opts.kind === "repost" ? { sourcePostId: POST_ID } : {}),
    },
    platforms: ["x"],
  });
  return { item, job };
}

const report = (jobId: string) => handleCompletePublish({
  jobId, platform: "x", success: true, handle: "@brand", platformPostId: POST_ID,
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
    expect(await syncPublishedPost(4)).toMatchObject({ added: 1, errors: [] });
    expect(items()).toHaveLength(2);

    expect(await report(job.id)).toMatchObject({ status: "completed" });

    expect(items().map((row) => row.id)).toEqual([item.id]);
    expect(posts()).toEqual([expect.objectContaining({
      contentItemId: item.id, platformAccountId: ACCOUNT, platformPostId: POST_ID,
      platformUrl: `https://x.com/brand/status/${POST_ID}`, status: "published",
      targetId: expect.any(String), publishedAt: Date.parse(POSTED_AT) / 1000,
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

  it("finishes a callback that stopped after the post was saved", async () => {
    const { item, job } = draftWithJob();
    createContentPost({
      contentItemId: item.id, platformAccountId: ACCOUNT, platformPostId: POST_ID, status: "published",
    });

    expect(await report(job.id)).toMatchObject({ status: "completed" });
    expect(posts()).toEqual([expect.objectContaining({ contentItemId: item.id, targetId: expect.any(String) })]);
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
