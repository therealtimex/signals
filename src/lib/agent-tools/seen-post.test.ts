import { beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { listAgentToolsManifest } from "@/lib/agent-tools/registry";
import { AgentToolError } from "@/lib/agent-tools/types";
import { db } from "@/lib/db/client";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { interactions } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

type SeenPostResult = {
  created: boolean;
  excerptTruncated: boolean;
  seenPost: { id: string; contactId: string; url: string; excerpt: string; seenAt: number; scope: string; platform: string | null };
};

async function toolError(input: unknown): Promise<AgentToolError> {
  try {
    await invokeAgentTool("log_seen_post", input);
  } catch (error) {
    if (error instanceof AgentToolError) return error;
    throw error;
  }
  throw new Error("log_seen_post did not throw");
}

function rows() {
  return db.select().from(interactions).all();
}

// The Human's decision 2: an excerpt of about 500 characters.
const SEEN_POST_EXCERPT_MAX = 500;
const URL = "https://www.linkedin.com/posts/lee-probe_agents-activity-7300000000000000000-abcd";

describe("log_seen_post: a post the agent saw on a contact (#593 part 2)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("is an agent tool that takes the URL, the excerpt and when it was seen", () => {
    const tool = listAgentToolsManifest().tools.find((candidate) => candidate.name === "log_seen_post");
    const properties = (tool?.parameters as { properties: Record<string, unknown> } | undefined)?.properties ?? {};

    expect(Object.keys(properties).sort()).toEqual(["contactId", "excerpt", "includeLocalOnly", "scope", "seenAt", "url"]);
  });

  it("records it privately (local_only) on the contact, with the URL, the excerpt and the time seen", async () => {
    const contact = createContact({ name: "Lee Probe" });

    const result = await invokeAgentTool("log_seen_post", {
      contactId: contact.id,
      url: URL,
      excerpt: "Shipping agents that write back to the CRM changed how our team follows up.",
      seenAt: 1_790_000_000,
    }) as SeenPostResult;

    expect(result).toMatchObject({
      created: true,
      excerptTruncated: false,
      seenPost: {
        contactId: contact.id,
        url: URL,
        excerpt: "Shipping agents that write back to the CRM changed how our team follows up.",
        seenAt: 1_790_000_000,
        scope: "local_only",
        platform: "linkedin",
      },
    });
    const [row] = rows();
    expect(row).toMatchObject({
      interactionType: "post_seen",
      summary: "Shipping agents that write back to the CRM changed how our team follows up.",
      occurredAt: 1_790_000_000,
      scope: "local_only",
      platform: "linkedin",
      source: "agent",
      isMeaningful: false,
    });
    expect(JSON.parse(row!.metadata ?? "{}")).toEqual({ url: URL });
  });

  it.each([
    ["https://lnkd.in/p/dProbe", "linkedin"],
    ["https://notlnkd.in/p/dProbe", null],
  ])("stores the platform of %s without opening it (#817)", async (url, platform) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const contact = createContact({ name: "Lee Probe" });
    const result = await invokeAgentTool("log_seen_post", { contactId: contact.id, url, excerpt: "A post." }) as SeenPostResult;
    expect(result.seenPost.platform).toBe(platform);
    expect(rows()[0]!.platform).toBe(platform);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reads the platform of a short link that was stored without one, and leaves the row alone (#817)", async () => {
    const contact = createContact({ name: "Lee Probe" });
    const call = () => invokeAgentTool("log_seen_post", {
      contactId: contact.id, url: "https://lnkd.in/p/dProbe", excerpt: "A post.", includeLocalOnly: true,
    }) as Promise<SeenPostResult>;
    await call();
    db.update(interactions).set({ platform: null }).run();
    expect(await call()).toMatchObject({ created: false, seenPost: { platform: "linkedin" } });
    expect(rows().map((row) => row.platform)).toEqual([null]);
  });

  it("does not count as an interaction with the contact", async () => {
    const contact = createContact({ name: "Quiet Contact" });

    await invokeAgentTool("log_seen_post", { contactId: contact.id, url: URL, excerpt: "A post." });

    expect(getContactById(contact.id)!.lastInteractionAt ?? null).toBeNull();
  });

  it("keeps scope: shared when asked", async () => {
    const contact = createContact({ name: "Shared Contact" });

    const result = await invokeAgentTool("log_seen_post", {
      contactId: contact.id, url: URL, excerpt: "A post.", scope: "shared",
    }) as SeenPostResult;

    expect(result.seenPost.scope).toBe("shared");
  });

  it(`caps the excerpt at ${SEEN_POST_EXCERPT_MAX} characters and says so`, async () => {
    const contact = createContact({ name: "Long Contact" });
    const excerpt = `${"word ".repeat(150)}end`;

    const result = await invokeAgentTool("log_seen_post", { contactId: contact.id, url: URL, excerpt }) as SeenPostResult;

    expect(result.excerptTruncated).toBe(true);
    expect(result.seenPost.excerpt.length).toBeLessThanOrEqual(SEEN_POST_EXCERPT_MAX);
    expect(excerpt.startsWith(result.seenPost.excerpt.replace(/…$/, ""))).toBe(true);
    expect(JSON.parse(rows()[0]!.metadata ?? "{}")).toEqual({ url: URL, excerptTruncated: true });
  });

  it("records a post once per contact: the same URL again returns the first record", async () => {
    const contact = createContact({ name: "Repeat Contact" });
    const first = await invokeAgentTool("log_seen_post", { contactId: contact.id, url: URL, excerpt: "A post." }) as SeenPostResult;

    const again = await invokeAgentTool("log_seen_post", { contactId: contact.id, url: URL, excerpt: "A post, seen again." }) as SeenPostResult;

    expect(again.created).toBe(false);
    expect(again.seenPost.id).toBe(first.seenPost.id);
    expect(rows()).toHaveLength(1);
  });

  it("answers VALIDATION_ERROR for a URL that isn't http(s) or an empty excerpt, and NOT_FOUND for an unknown contact", async () => {
    const contact = createContact({ name: "Checked Contact" });

    expect((await toolError({ contactId: contact.id, url: "javascript:alert(1)", excerpt: "A post." })).code).toBe("VALIDATION_ERROR");
    expect((await toolError({ contactId: contact.id, url: URL, excerpt: "  " })).code).toBe("VALIDATION_ERROR");
    expect((await toolError({ contactId: "missing", url: URL, excerpt: "A post." })).code).toBe("NOT_FOUND");
    expect(rows()).toHaveLength(0);
  });
});
