import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact } from "@/lib/db/queries/contacts";
import { resetCoreTables } from "@/test/db";

beforeEach(() => resetCoreTables());
afterEach(() => vi.unstubAllGlobals());

it.each(["upsert_contact_identity", "create_contact"] as const)(
  "%s preserves avatar URL, absent, empty and null behavior", async tool => {
    const fetch = vi.fn(() => { throw new Error("Unexpected fetch"); });
    vi.stubGlobal("fetch", fetch);
    for (const [index, avatarUrl] of [undefined, "", "https://example.com/avatar.jpg", null].entries()) {
      const base = tool === "create_contact"
        ? { name: "Fixture " + index }
        : { contactId: createContact({ name: "Fixture " + index }).id };
      const input = { ...base, platform: "x", platformUserId: "fixture" + index,
        ...(avatarUrl === undefined ? {} : { avatarUrl }) };
      const result = invokeAgentTool(tool, input);
      if (avatarUrl === null) {
        await expect(result).rejects.toThrow();
      } else {
        const row = await result as { id: string; contactId?: string };
        expect(row).not.toHaveProperty("avatarOutcome");
        const contact = await invokeAgentTool("get_contact", { contactId: row.contactId ?? row.id });
        expect(contact).toMatchObject({ identities: [expect.objectContaining({ avatarUrl: avatarUrl || null })] });
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  },
);
