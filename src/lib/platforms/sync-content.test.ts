import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encrypt } from "@/lib/auth/crypto";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { assemblePersonaEvidence } from "@/lib/db/queries/persona-evidence";
import { contentItems, contentPosts, engagementMetrics, platformAccounts } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { syncMentionsFromX, syncTweetsFromX } from "./sync-content";

const account = "x-account";
const owner = { id: "100", username: "brand", name: "Brand" };
const post = { id: "456", text: "Product news", created_at: "2026-01-10T12:00:00Z" };

function contact(userId: string, active = 1) {
  const { id } = createContact({ name: "Person " + userId });
  createIdentity({ contactId: id, platform: "x", platformUserId: userId, isActive: active });
  return id;
}

function page(data: unknown[], users: unknown[] = []) {
  const request = vi.fn(async (url: string) => Response.json(
    url.includes("/users/me?") ? { data: owner } : { data, includes: { users } },
  ));
  vi.stubGlobal("fetch", request);
  return request;
}

describe("X content attribution", () => {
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

  it("links an incoming mention to its author and makes it available as persona evidence", async () => {
    const id = contact("200");
    contact(owner.id);
    page([{ ...post, author_id: "200", entities: { mentions: [owner] } }]);
    expect(await syncMentionsFromX(account)).toMatchObject({ added: 1, errors: [] });
    const item = db.select().from(contentItems).get()!;
    expect(item.contactId).toBe(id);
    const bundle = assemblePersonaEvidence(id);
    expect(bundle.provenance.contentItemIds).toEqual([item.id]);
    expect(bundle.evidence.content[0]).toMatchObject({ body: post.text, direction: "inbound" });
  });

  it("uses the timeline post's mentioned user, including IDs expanded on the same page", async () => {
    contact(owner.id);
    const id = contact("200");
    const request = page([
      { ...post, author_id: owner.id, entities: { mentions: [{ username: "Ada" }] } },
      { ...post, id: "457", author_id: owner.id, entities: { mentions: [{ id: "200" }, { id: "200" }] } },
    ], [{ id: "200", username: "ada" }]);
    expect(await syncTweetsFromX(account)).toMatchObject({ added: 2, errors: [] });
    expect(request).toHaveBeenCalledTimes(2);
    const params = new URL(request.mock.calls[1][0]).searchParams;
    expect(params.get("tweet.fields")?.split(",")).toContain("entities");
    expect(params.get("expansions")).toBe("entities.mentions.username");
    expect(db.select().from(contentItems).all().map(item => item.contactId)).toEqual([id, id]);
    expect(assemblePersonaEvidence(id).evidence.content.map(row => row.direction))
      .toEqual(["outbound", "outbound"]);
  });

  it("leaves self, inactive, unknown and ambiguous matches unlinked", async () => {
    contact(owner.id);
    contact("200");
    contact("300");
    contact("400", 0);
    const self = createContact({ name: "Other self account", isSelf: true });
    createIdentity({ contactId: self.id, platform: "x", platformUserId: "500" });
    createIdentity({ contactId: self.id, platform: "linkedin", platformUserId: "999" });
    page([["100"], ["200", "300"], ["400"], [], ["500"], ["999"]].map((ids, i) => ({
      ...post, id: String(i), text: "@ada", author_id: owner.id,
      entities: { mentions: ids.map(id => ({ id })) },
    })));
    expect(await syncTweetsFromX(account)).toMatchObject({ added: 6, errors: [] });
    page([{ ...post, author_id: "999", entities: { mentions: [{ id: "200" }] } }]);
    expect(await syncMentionsFromX(account)).toMatchObject({ added: 1, errors: [] });
    expect(db.select().from(contentItems).all().every(item => item.contactId === null)).toBe(true);
  });

  it("repairs a missing link on repeat sync without overwriting a link or duplicating the post", async () => {
    page([{ ...post, author_id: "200" }]);
    expect(await syncMentionsFromX(account)).toMatchObject({ added: 1 });
    const id = contact("200");
    expect(await syncMentionsFromX(account)).toMatchObject({ added: 0, updated: 1, skipped: 0 });
    expect(db.select().from(contentItems).get()?.contactId).toBe(id);
    const manual = contact("300");
    db.update(contentItems).set({ contactId: manual }).run();
    expect(await syncMentionsFromX(account)).toMatchObject({ added: 0, updated: 0, skipped: 1 });
    expect(db.select().from(contentItems).get()?.contactId).toBe(manual);
    expect(db.select().from(contentPosts).all()).toHaveLength(1);
    expect(db.select().from(engagementMetrics).all()).toEqual([]); // X sent no numbers
  });
});
