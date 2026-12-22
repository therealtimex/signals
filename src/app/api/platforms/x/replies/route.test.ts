import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db } from "@/lib/db/client";
import { getEngagementByPlatformId } from "@/lib/db/queries/engagements";
import { contentItems, contentPosts, platformAccounts } from "@/lib/db/schema";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { createPlatformAccount } from "@/lib/db/queries/platform-accounts";
import { resetCoreTables } from "@/test/db";
import { POST } from "./route";
import { POST as engage } from "../engage/route";
import { replyToTweet, XApiRequestError } from "@/lib/platforms/x/client";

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
    ...fields, action: "begin", contentItemId: "missing", sourcePostUrl: "https://x.com/author/status/123",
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

it("requires per-reply evidence, exact approval, a materialized draft and matching parent", async () => {
  const input = browserReply();
  for (const change of [
    { approval: undefined }, { approval: { ...input.approval, by: "policy" } },
    { contentItemId: undefined }, { sourcePostUrl: "https://x.com/person/status/999" },
  ]) {
    expect((await POST(command({ ...input, ...change }))).status).toBe(400);
  }
  // The full approved-draft HTTP path is covered by writing-intent-pipeline.test.ts.
  const missing = await POST(command(input));
  expect(missing.status).toBe(409);
  expect((await missing.json()).error).toContain("Expected a standalone");
  vi.stubEnv("SIGNALS_INSTANCE", "dev");
  expect((await POST(command(input))).status).toBe(403);
  expect(db.select().from(contentItems).all()).toHaveLength(0);
});

it("requires the dashboard decision before calling X and writes the same reply history", async () => {
  const account = createPlatformAccount({
    platform: "x", displayName: "@brand", authType: "oauth", credentialsEncrypted: "fixture",
  });
  const body = { action: "reply", ...fields, targetId: account.id, contentPostId: null };
  expect((await engage(command(body))).status).toBe(400);
  expect(replyToTweet).not.toHaveBeenCalled();
  const approval = { by: "user", at: 10, ...fields, targetId: account.id,
    evidence: { kind: "ui", route: "/dashboard/content/test" } };
  const send = () => engage(command({ ...body, approval }));
  expect((await engage(command({ ...body, approval, workflowRunId: "forged" }))).status).toBe(409);
  vi.mocked(replyToTweet).mockRejectedValueOnce(new XApiRequestError(400, "rejected"));
  const rejected = await send();
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({ error: "rejected" });
  expect(db.select().from(contentItems).get()?.status).toBe("failed");
  expect((await send()).status).toBe(200);
  expect((await send()).status).toBe(409);
  expect(replyToTweet).toHaveBeenCalledTimes(2);
  expect(db.select().from(contentPosts).get()?.platformPostId).toBe("456");
  const record = getEngagementByPlatformId("456")!;
  expect(record.source).toBe("manual");
  expect(JSON.parse(record.platformData!).approval).toEqual(approval);
});

it("keeps an uncertain dashboard attempt reserved", async () => {
  const account = createPlatformAccount({
    platform: "x", displayName: "@brand", authType: "oauth", credentialsEncrypted: "fixture",
  });
  const targetId = account.id;
  const send = () => engage(command({ ...fields, action: "reply", targetId,
    approval: { by: "user", at: 10, ...fields, targetId, evidence: { kind: "ui", route: "/dashboard/content/test" } },
  }));
  vi.mocked(replyToTweet).mockRejectedValueOnce(new Error("timeout"));
  expect((await send()).status).toBe(500);
  expect((await send()).status).toBe(409);
  expect(replyToTweet).toHaveBeenCalledTimes(1);
  expect(getEngagementByPlatformId("456")).toBeUndefined();
  expect(db.select().from(contentItems).get()?.status).toBe("publishing");
});
