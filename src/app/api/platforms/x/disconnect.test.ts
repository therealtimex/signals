import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db } from "@/lib/db/client";
import { contentItems, contentPosts, engagementMetrics, platformAccounts } from "@/lib/db/schema";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { getPlatformAccountById, updatePlatformAccount } from "@/lib/db/queries/platform-accounts";
import { listSyncCursors } from "@/lib/db/queries/sync";
import { isOAuthConnected, validatePlatformBrowserSession } from "@/lib/platforms/browser-connection";
import { syncMentionsFromX } from "@/lib/platforms/sync-content";
import { importXArchiveTweets, resolveXImportAccount } from "@/lib/platforms/x/archive-import";
import { refreshXTokenAsync } from "@/lib/platforms/x/auth";
import { savePkceState } from "@/lib/platforms/x/pkce-store";
import { resetCoreTables } from "@/test/db";
import { GET as connect } from "./callback/route";
import { DELETE as disconnectBrowser } from "./browser-session/route";
import { DELETE } from "./route";

vi.mock("@/lib/browser/session", () => ({
  clearSession: vi.fn(), validateSession: async () => true, loadSession: () => null,
}));

const owner = { id: "100", username: "brand", name: "Brand" };
const archive = [{
  idStr: "456", fullText: "Archive", createdAt: "2026-01-10T12:00:00Z",
  favoriteCount: 1, retweetCount: 2, isReply: false,
}];

beforeEach(() => {
  resetCoreTables();
  db.delete(platformAccounts).run();
  vi.stubEnv("X_CLIENT_ID", "fixture");
  vi.stubEnv("X_CLIENT_SECRET", "fixture");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("/token")) return Response.json({
      access_token: "fixture", refresh_token: "fixture", expires_in: 3600,
    });
    if (url.includes("/users/me?")) return Response.json({ data: owner });
    if (url.includes("/mentions?")) return Response.json({ data: [{
      id: "789", text: "Hello", author_id: "200", created_at: archive[0].createdAt,
      public_metrics: { like_count: 1 },
    }] });
    if (url.endsWith("/revoke")) throw new Error("Offline");
    throw new Error("Unexpected call");
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function reconnect() {
  savePkceState("fixture", "fixture");
  const response = await connect(new NextRequest("http://localhost/api/platforms/x/callback?code=test&state=fixture"));
  expect(response.headers.get("location")).toContain("connected=x");
}

it("keeps archive, linked mentions, metrics and cursors across OAuth disconnect and reconnect", async () => {
  const { id } = resolveXImportAccount(null);
  expect(importXArchiveTweets(archive, id, owner.id).added).toBe(1);
  await reconnect();
  const contact = createContact({ name: "Ada" });
  createIdentity({ contactId: contact.id, platform: "x", platformUserId: "200" });
  expect(await syncMentionsFromX(id)).toMatchObject({ added: 1, errors: [] });
  const history = () => ({
    items: db.select().from(contentItems).all(), posts: db.select().from(contentPosts).all(),
    metrics: db.select().from(engagementMetrics).all(), cursors: listSyncCursors(id),
  });
  const before = history();
  expect(before.items.some(item => item.contactId === contact.id)).toBe(true);
  expect(before.posts).toHaveLength(2);
  expect(before.metrics).toHaveLength(2);
  expect(before.cursors.length).toBeGreaterThan(0);
  expect((await DELETE()).status).toBe(200);
  expect(getPlatformAccountById(id)).toMatchObject({ status: "paused", credentialsEncrypted: null });
  expect(isOAuthConnected(getPlatformAccountById(id))).toBe(false);
  expect((await DELETE()).status).toBe(404);
  expect(history()).toEqual(before);
  await reconnect();
  expect(getPlatformAccountById(id)?.status).toBe("active");
  expect(isOAuthConnected(getPlatformAccountById(id))).toBe(true);
  expect(importXArchiveTweets(archive, id, owner.id).skipped).toBe(1);
  expect(history()).toEqual(before);
});

it("reactivates the same X row after OAuth disconnect and successful browser validation", async () => {
  await reconnect();
  const { id } = resolveXImportAccount(null);
  expect((await DELETE()).status).toBe(200);
  expect(getPlatformAccountById(id)).toMatchObject({ authType: "session", status: "paused" });
  expect((await validatePlatformBrowserSession("x", {})).isValid).toBe(true);
  expect(getPlatformAccountById(id)).toMatchObject({
    authType: "session", status: "active", credentialsEncrypted: null,
  });
});

it("preserves X archive data when the browser connection is cleared", async () => {
  const { id } = resolveXImportAccount(null);
  importXArchiveTweets(archive, id, owner.id);
  updatePlatformAccount(id, { status: "active", lastSyncedAt: 123 });
  expect((await disconnectBrowser()).status).toBe(200);
  expect(getPlatformAccountById(id)).toMatchObject({ status: "paused" });
  expect(db.select().from(contentPosts).get()?.platformAccountId).toBe(id);
});

it("does not reactivate the retained row when an earlier refresh finishes late", async () => {
  await reconnect();
  const { id } = resolveXImportAccount(null);
  const pending = Promise.withResolvers<Response>();
  vi.mocked(fetch).mockReturnValueOnce(pending.promise);
  const refresh = refreshXTokenAsync(id);
  expect((await DELETE()).status).toBe(200);
  pending.resolve(Response.json({ access_token: "stale", expires_in: 3600 }));
  await expect(refresh).rejects.toThrow();
  expect(getPlatformAccountById(id)).toMatchObject({ status: "paused", credentialsEncrypted: null });
});
