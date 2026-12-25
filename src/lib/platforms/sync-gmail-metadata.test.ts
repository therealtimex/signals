import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { syncGmailMetadata } from "@/lib/platforms/sync-gmail-metadata";
import { db } from "@/lib/db/client";
import { interactions, platformAccounts } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

vi.mock("@/lib/platforms/gmail/client", () => ({
  getGmailMessagesByContact: vi.fn(),
  getGmailMessageMetadata: vi.fn(),
}));

import {
  getGmailMessagesByContact,
  getGmailMessageMetadata,
} from "@/lib/platforms/gmail/client";

describe("syncGmailMetadata", () => {
  beforeEach(() => {
    resetCoreTables();
    db.delete(interactions).run();
    db.delete(platformAccounts).run();
    vi.clearAllMocks();

    vi.mocked(getGmailMessagesByContact).mockImplementation(async (_accountId, _email, opts) => {
      if (opts?.maxResults === 1) {
        return { messages: [{ id: "latest-msg", threadId: "thread-1" }] };
      }
      return { messages: [{ id: "count-msg", threadId: "thread-1" }] };
    });
    vi.mocked(getGmailMessageMetadata).mockResolvedValue({
      id: "latest-msg",
      threadId: "thread-1",
      internalDate: String(1_700_000_000_000),
    });
  });

  it("logs Gmail interactions as local_only by default", async () => {
    const accountId = nanoid();
    db.insert(platformAccounts)
      .values({
        id: accountId,
        platform: "gmail",
        displayName: "Test Gmail",
        authType: "oauth",
      })
      .run();

    const contact = createContact({
      name: "Mailbox",
      email: "mailbox@example.com",
      platform: "gmail",
      platformUserId: "g1",
    });

    await syncGmailMetadata(accountId, { maxContacts: 1 });

    const interaction = db
      .select()
      .from(interactions)
      .where(eq(interactions.contactId, contact.id))
      .get();

    expect(interaction).toBeTruthy();
    expect(interaction?.scope).toBe("local_only");
    expect(interaction?.source).toBe("sync:gmail");
  });

  it("leaves out contacts that share an email address, keeps their last numbers and says how many", async () => {
    const accountId = nanoid();
    db.insert(platformAccounts).values({ id: accountId, platform: "gmail", displayName: "Test Gmail", authType: "oauth" }).run();
    const metadata = JSON.stringify({ messageFrequency: { sent30d: 7, received30d: 7, lastMessageAt: 1 } });
    const alice = createContact({ name: "Alice Hill", email: "home@example.com", metadata });
    const bob = createContact({ name: "Bob Hill", email: "home@example.com" });
    const carl = createContact({ name: "Carl Hill", email: "carl@example.com" });
    createContact({ name: "Carl H.", email: "carl@example.com", metadata: JSON.stringify({ archived: 1 }) });

    const result = await syncGmailMetadata(accountId);

    expect(result).toMatchObject({ skipped: 3, uncountedContacts: 2, errors: [] });
    expect(vi.mocked(getGmailMessagesByContact).mock.calls.every(([, email]) => email === "carl@example.com")).toBe(true);
    expect(getContactById(alice.id)!.metadata).toBe(metadata);
    expect(getContactById(bob.id)!.metadata).not.toContain("messageFrequency");
    expect(JSON.parse(getContactById(carl.id)!.metadata!)).toMatchObject({ messageFrequency: { sent30d: 1, received30d: 1 } });
  });
});
