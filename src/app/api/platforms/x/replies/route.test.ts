import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db } from "@/lib/db/client";
import { contentItems, contentPosts, engagements, platformAccounts } from "@/lib/db/schema";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { createPlatformAccount } from "@/lib/db/queries/platform-accounts";
import { resetCoreTables } from "@/test/db";
import { POST } from "./route";
import { POST as engage } from "../engage/route";
import { replyToTweet } from "@/lib/platforms/x/client";

vi.mock("@/lib/platforms/x/client", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/platforms/x/client")>(),
  replyToTweet: vi.fn(async () => ({ id: "456" })),
}));

function command(body: object) {
  return new NextRequest("http://localhost/api/platforms/x/replies", {
    method: "POST", headers: { host: "localhost" }, body: JSON.stringify(body),
  });
}

let targetId: string;
const fields = { text: "An exact answer", tweetId: "123" };
function browserReply() {
  return {
    ...fields, action: "begin", sourcePostUrl: "https://x.com/author/status/123",
    targetId, browserHandle: "@brand",
    approval: { by: "user", at: 100, ...fields, targetId,
      evidence: { kind: "thread_message", workspaceSlug: "signals", threadSlug: "test" } },
  };
}

beforeEach(() => {
  resetCoreTables();
  db.delete(platformAccounts).run();
  targetId = registerPlatformTarget({
    connectionId: ensureBrowserConnection({ sessionName: "test" }).id,
    platform: "x", kind: "account", name: "test", handle: "@brand",
    capabilities: ["publish"], source: "test",
  }).id;
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

it("requires per-reply evidence, exact approval, an active target and matching parent", async () => {
  const input = browserReply();
  for (const change of [
    { approval: undefined }, { approval: { ...input.approval, by: "policy" } },
    { text: "changed" }, { targetId: "other" }, { browserHandle: "@other" },
    { sourcePostUrl: "https://x.com/person/status/999" }, { workflowRunId: "missing" },
  ]) {
    expect((await POST(command({ ...input, ...change }))).ok).toBe(false);
  }
  vi.stubEnv("SIGNALS_INSTANCE", "dev");
  expect((await POST(command(input))).status).toBe(403);
  expect(db.select().from(contentItems).all()).toHaveLength(0);
});

it("reserves a browser reply once and records only a confirmed new X post", async () => {
  const input = browserReply();
  const response = await POST(command(input));
  expect(response.status).toBe(200);
  const { contentItemId } = await response.json();
  expect((await POST(command(input))).status).toBe(409);
  expect(db.select().from(engagements).all()).toHaveLength(0);
  const confirm = (platformPostId: string) => POST(command({ action: "confirm", contentItemId, platformPostId }));
  expect((await confirm("123")).ok).toBe(false);
  expect((await confirm("456")).ok).toBe(true);
  expect((await confirm("456")).ok).toBe(false);
  expect(db.select().from(engagements).all()).toMatchObject([{
    platformEngagementId: "456", direction: "outbound", source: "agent", content: fields.text,
  }]);
  expect(db.select().from(contentPosts).get()).toMatchObject({ contentItemId, targetId, platformPostId: "456" });
  expect(db.select().from(contentItems).get()?.status).toBe("published");
});

it("requires the dashboard decision before calling X and writes the same reply history", async () => {
  const account = createPlatformAccount({
    platform: "x", displayName: "@brand", authType: "oauth", credentialsEncrypted: "fixture",
  });
  const body = { action: "reply", ...fields, targetId: account.id, contentPostId: null };
  expect((await engage(command(body))).ok).toBe(false);
  expect(replyToTweet).not.toHaveBeenCalled();
  const approval = { by: "user", at: 10, ...fields, targetId: account.id,
    evidence: { kind: "ui", route: "/dashboard/content/test" } };
  const send = () => engage(command({ ...body, approval }));
  expect((await send()).ok).toBe(true);
  expect((await send()).ok).toBe(false);
  expect(replyToTweet).toHaveBeenCalledTimes(1);
  expect(db.select().from(contentPosts).get()?.platformPostId).toBe("456");
  const record = db.select().from(engagements).get()!;
  expect(record.source).toBe("manual");
  expect(JSON.parse(record.platformData!).approval).toEqual(approval);
});
