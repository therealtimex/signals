import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact } from "@/lib/db/queries/contacts";
import { resetCoreTables } from "@/test/db";

beforeEach(() => resetCoreTables());
afterEach(() => vi.unstubAllGlobals());

it("caches the Bluesky avatar when the identity upsert requests auto", async () => {
  const contact = createContact({ name: "Avatar Fixture" });
  const avatar = "https://cdn.bsky.app/img/avatar/plain/test.png";
  const profile = "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=fixture.test";
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: URL | string) => {
    requests.push(String(url));
    if (String(url) === profile) return Response.json({ avatar });
    if (String(url) === avatar) return new Response("fixture image", { headers: { "Content-Type": "image/png" } });
    throw new Error("Unexpected avatar destination");
  });
  const result = await invokeAgentTool("upsert_contact_identity", {
    contactId: contact.id, platform: "bluesky", platformUserId: "fixture.test",
    handle: "fixture.test", avatarUrl: "auto",
  });
  expect(result).toMatchObject({ avatarOutcome: "cached" });
  expect(requests).toEqual([profile, avatar]);
});
