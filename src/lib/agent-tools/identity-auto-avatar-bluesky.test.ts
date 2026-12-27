import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { unavatarCooldownPath } from "@/lib/avatars/unavatar-cooldown";
import { AVATAR_CACHE_SWEEP_JOB_TYPE, planAvatarCacheSweep, runAvatarCacheSweep } from "@/lib/db/avatar-cache-sweep";
import { sqlite } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { listIdentitiesByContact } from "@/lib/db/queries/identities";
import { AVATAR_ENRICH_RETRY_SECONDS, AVATAR_THROTTLE_COOLDOWN_SECONDS } from "@/lib/db/queries/profile-pipeline-backlog";
import { listScheduledJobs } from "@/lib/db/queries/scheduled-jobs";
import { resetCoreTables } from "@/test/db";

beforeEach(() => resetCoreTables());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(unavatarCooldownPath(), { force: true });
});

// Observe the completed background turn for tests that inspect fake fetches and cache state.
async function invokeAndFlush(tool: string, input: object) {
  const result = await invokeAgentTool(tool, input);
  await new Promise(resolve => setImmediate(resolve));
  return result;
}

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
  const result = await invokeAndFlush("upsert_contact_identity", {
    contactId: contact.id, platform: "bluesky", platformUserId: "fixture.test",
    platformHandle: "fixture.test", avatarUrl: "auto",
  });
  expect(result).toMatchObject({ avatarOutcome: "queued" });
  expect(requests).toEqual([profile, avatar]);
});

it("stores a discovered Bluesky avatar URL on the identity it came from", async () => {
  const contact = createContact({ name: "Avatar Source Fixture" });
  const avatar = "https://cdn.bsky.app/img/avatar/plain/source-fixture.png";
  const profile = "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=source.test";
  vi.stubGlobal("fetch", async (url: URL | string) => {
    if (String(url) === profile) return Response.json({ avatar });
    if (String(url) === avatar) return new Response("fixture image", { headers: { "Content-Type": "image/png" } });
    throw new Error("Unexpected avatar destination");
  });
  expect(await invokeAndFlush("upsert_contact_identity", {
    contactId: contact.id, platform: "bluesky", platformUserId: "source.test", avatarUrl: "auto",
  })).toMatchObject({ avatarOutcome: "queued" });
  await vi.waitFor(async () => expect(await invokeAgentTool("get_contact", { contactId: contact.id }))
    .toMatchObject({ resolvedAvatarUrl: expect.stringMatching(/^\/api\/media\//) }));
  expect(listIdentitiesByContact(contact.id)).toEqual([
    expect.objectContaining({ platformUserId: "source.test", avatarUrl: avatar }),
  ]);
});

it.each(["http://cdn.bsky.app/test", "https://example.test/photo", "https://unavatar.io/x/somebody"])(
  "leaves an invalid Bluesky image for the sweep without fetching it (%s)", async avatar => {
    const fetch = vi.fn(async () => Response.json({ avatar }));
    vi.stubGlobal("fetch", fetch);
    const result = await invokeAndFlush("create_contact", {
      name: "Fixture", platform: "bluesky", platformUserId: "fixture.test", avatarUrl: "auto",
    }) as { id: string };
    expect(result).toMatchObject({ avatarOutcome: "queued" });
    expect(planAvatarCacheSweep().contactIds).not.toContain(result.id);
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it.each([200, 404, 503])("handles a stored Bluesky image returning HTTP %i", async status => {
  const contact = createContact({ name: "Bluesky fixture" });
  const oldImage = "https://cdn.bsky.app/img/avatar/plain/old.png";
  const newImage = "https://cdn.bsky.app/img/avatar/plain/current.png";
  const profile = "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=fixture.test";
  const identity = { contactId: contact.id, platform: "bluesky", platformUserId: "fixture.test" };
  await invokeAndFlush("upsert_contact_identity", { ...identity, avatarUrl: oldImage });

  const requests: string[] = [];
  const image = () => new Response("fixture image", { headers: { "content-type": "image/png" } });
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    if (url === oldImage) return status === 200 ? image() : new Response(null, { status });
    if (url === profile) return Response.json({ avatar: newImage });
    if (url === newImage) return image();
    throw new Error("Unexpected avatar destination");
  });
  const result = await invokeAndFlush("upsert_contact_identity", { ...identity, avatarUrl: "auto" });
  expect(requests).toEqual(status === 404 ? [oldImage, profile, newImage] : [oldImage]);
  expect(result).toMatchObject({ avatarOutcome: "queued" });
  if (status === 503) {
    expect(listScheduledJobs({ enabled: true })).toEqual([
      expect.objectContaining({ jobType: AVATAR_CACHE_SWEEP_JOB_TYPE, status: "pending" }),
    ]);
  } else {
    expect(await invokeAndFlush("get_contact", { contactId: contact.id }))
      .toMatchObject({ resolvedAvatarUrl: expect.stringMatching(/^\/api\/media\//) });
  }
});

const blueskyProfile = (actor: string) =>
  "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=" + actor;

it.each([
  ["a later identity has the avatar", false],
  ["the first identity caches", true],
])("looks up each Bluesky identity until one caches (%s)", async (_case, firstHasAvatar) => {
  const contactId = createContact({ name: "Two Bluesky" }).id;
  const first = { contactId, platform: "bluesky", platformUserId: "first.test", platformHandle: "first.test", isPrimary: true };
  const second = { contactId, platform: "bluesky", platformUserId: "second.test", platformHandle: "second.test" };
  await invokeAgentTool("upsert_contact_identity", first);
  await invokeAgentTool("upsert_contact_identity", second);
  const avatar = (actor: string) => `https://cdn.bsky.app/img/avatar/plain/${actor}.png`;
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    if (url === blueskyProfile("first.test")) return Response.json(firstHasAvatar ? { avatar: avatar("first") } : {});
    if (url === blueskyProfile("second.test")) return Response.json({ avatar: avatar("second") });
    if (url.startsWith("https://cdn.bsky.app/")) return new Response("image", { headers: { "content-type": "image/png" } });
    throw new Error("Unexpected avatar destination");
  });
  expect(await invokeAgentTool("upsert_contact_identity", { ...first, avatarUrl: "auto" }))
    .toMatchObject({ avatarOutcome: "queued" });
  await vi.waitFor(async () => expect(await invokeAgentTool("get_contact", { contactId }))
    .toMatchObject({ resolvedAvatarUrl: expect.stringMatching(/^\/api\/media\//) }));
  expect(requests).toEqual(firstHasAvatar
    ? [blueskyProfile("first.test"), avatar("first")]
    : [blueskyProfile("first.test"), blueskyProfile("second.test"), avatar("second")]);
  const rows = listIdentitiesByContact(contactId);
  const owner = firstHasAvatar ? "first.test" : "second.test";
  const other = firstHasAvatar ? "second.test" : "first.test";
  expect(rows.find(identity => identity.platformUserId === owner)?.avatarUrl)
    .toBe(avatar(firstHasAvatar ? "first" : "second"));
  expect(rows.find(identity => identity.platformUserId === other)?.avatarUrl).toBeNull();
});

it("tries the primary Bluesky account's stored image before a secondary profile lookup", async () => {
  const contactId = createContact({ name: "Primary image" }).id;
  const primaryImage = "https://cdn.bsky.app/img/avatar/plain/primary.png";
  const primary = { contactId, platform: "bluesky", platformUserId: "primary.test", platformHandle: "primary.test", isPrimary: true };
  const secondary = { contactId, platform: "bluesky", platformUserId: "secondary.test", platformHandle: "secondary.test" };
  await invokeAgentTool("upsert_contact_identity", { ...primary, avatarUrl: primaryImage });
  await invokeAgentTool("upsert_contact_identity", secondary);
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    if (url === primaryImage) return new Response("image", { headers: { "content-type": "image/png" } });
    if (url === blueskyProfile("secondary.test")) return new Response(null, { status: 503 });
    throw new Error("Unexpected avatar destination");
  });
  expect(await invokeAgentTool("upsert_contact_identity", { ...secondary, avatarUrl: "auto" }))
    .toMatchObject({ avatarOutcome: "queued" });
  await vi.waitFor(async () => expect(await invokeAgentTool("get_contact", { contactId }))
    .toMatchObject({ resolvedAvatarUrl: expect.stringMatching(/^\/api\/media\//) }));
  expect(requests).toEqual([primaryImage]);
});

it("tries every Bluesky account's stored image before any profile lookup", async () => {
  const contactId = createContact({ name: "Two stored images" }).id;
  const image = (actor: string) => `https://cdn.bsky.app/img/avatar/plain/${actor}.png`;
  const first = { contactId, platform: "bluesky", platformUserId: "first.test", platformHandle: "first.test", isPrimary: true };
  const second = { contactId, platform: "bluesky", platformUserId: "second.test", platformHandle: "second.test" };
  await invokeAgentTool("upsert_contact_identity", { ...first, avatarUrl: image("first") });
  await invokeAgentTool("upsert_contact_identity", { ...second, avatarUrl: image("second") });
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    if (url === image("first")) return new Response(null, { status: 404 });
    if (url === image("second")) return new Response("image", { headers: { "content-type": "image/png" } });
    if (url.startsWith("https://public.api.bsky.app/")) return Response.json({});
    throw new Error("Unexpected avatar destination");
  });
  expect(await invokeAgentTool("upsert_contact_identity", { ...first, avatarUrl: "auto" }))
    .toMatchObject({ avatarOutcome: "queued" });
  await vi.waitFor(async () => expect(await invokeAgentTool("get_contact", { contactId }))
    .toMatchObject({ resolvedAvatarUrl: expect.stringMatching(/^\/api\/media\//) }));
  expect(requests).toEqual([image("first"), image("second")]);
});

it("asks Bluesky in a sweep only for a contact an agent asked for, and not again after an answer", async () => {
  const start = 1_800_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start * 1000);
  const add = (actor: string, extra = {}) => invokeAndFlush("create_contact", {
    name: actor, platform: "bluesky", platformUserId: actor, platformHandle: actor, ...extra,
  });
  const requests: string[] = [];
  let status = 503;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    requests.push(String(url));
    expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
    return status === 503 ? new Response(null, { status }) : Response.json({});
  });
  await add("ordinary.test");
  await add("asked.test", { avatarUrl: "auto" });
  expect(requests).toEqual([blueskyProfile("asked.test")]);

  requests.length = 0;
  status = 200;
  clock.mockReturnValue((start + AVATAR_THROTTLE_COOLDOWN_SECONDS + 1) * 1000);
  await runAvatarCacheSweep();
  expect(requests).toEqual([blueskyProfile("asked.test")]);

  requests.length = 0;
  clock.mockReturnValue((start + 2 * AVATAR_ENRICH_RETRY_SECONDS) * 1000);
  expect(planAvatarCacheSweep().contactIds).toHaveLength(2);
  await runAvatarCacheSweep();
  expect(requests).toEqual([]);
});

it("sends no credentials to Bluesky, follows no redirect and stores nothing but the picture", async () => {
  const avatar = "https://cdn.bsky.app/img/avatar/plain/fixture.png";
  const options: (RequestInit | undefined)[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    options.push(init);
    return String(url) === avatar
      ? new Response("image", { headers: { "content-type": "image/png" } })
      : Response.json({ avatar, displayName: "Name on Bluesky", description: "Bio on Bluesky", followersCount: 7 });
  });
  const contactId = createContact({ name: "Only the picture" }).id;
  await invokeAndFlush("upsert_contact_identity", {
    contactId, platform: "bluesky", platformUserId: "fixture.test", avatarUrl: "auto",
  });
  await vi.waitFor(() => expect(listIdentitiesByContact(contactId)[0]?.avatarUrl).toBe(avatar));
  expect(options).toHaveLength(2);
  for (const init of options) {
    expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
    expect(init?.headers).toBeUndefined();
  }
  expect(listIdentitiesByContact(contactId)[0]).toMatchObject({ displayName: null, bio: null });
  expect(JSON.stringify(listIdentitiesByContact(contactId))).not.toContain("on Bluesky");
});

it("loads a stored LinkedIn picture before it asks Bluesky", async () => {
  const photo = "https://media.licdn.com/dms/image/photo.png";
  const contactId = createContact({ name: "Photo first" }).id;
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    return String(url).startsWith("https://public.api") ? Response.json({ avatar: "https://cdn.bsky.app/img/a.png" })
      : new Response("image", { headers: { "content-type": "image/png" } });
  });
  await invokeAgentTool("upsert_contact_identity", {
    contactId, platform: "linkedin", platformUserId: "photo-first", platformHandle: "photo-first", avatarUrl: photo, isPrimary: true,
  });
  expect(await invokeAndFlush("upsert_contact_identity", {
    contactId, platform: "bluesky", platformUserId: "first.test", platformHandle: "first.test", avatarUrl: "auto",
  })).toMatchObject({ avatarOutcome: "queued" });
  expect(requests).toEqual([]);
  expect((await runAvatarCacheSweep()).cached).toBe(1);
  expect(requests).toEqual([photo]);
});

it("doesn't ask Bluesky again for the same request while another source refuses", async () => {
  const start = 1_800_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start * 1000);
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    return String(url).startsWith("https://public.api") ? Response.json({}) : new Response(null, { status: 503 });
  });
  const account = { platform: "x", platformUserId: "both", platformHandle: "both" };
  const { id: contactId } = await invokeAgentTool("create_contact", {
    name: "Both", platform: "bluesky", platformUserId: "both.test", platformHandle: "both.test",
  }) as { id: string };
  await invokeAndFlush("upsert_contact_identity", { contactId, ...account, avatarUrl: "auto" });
  const wait = AVATAR_THROTTLE_COOLDOWN_SECONDS + 1;
  for (let sweep = 1; sweep <= 4; sweep++) {
    clock.mockReturnValue((start + sweep * wait) * 1000);
    await runAvatarCacheSweep();
  }
  const profile = blueskyProfile("both.test");
  expect(requests.filter((url) => url === profile)).toHaveLength(1);
  expect(requests).toHaveLength(6);

  // A new request asks again.
  clock.mockReturnValue((start + 5 * wait) * 1000);
  await invokeAndFlush("upsert_contact_identity", { contactId, ...account, avatarUrl: "auto" });
  await vi.waitFor(() => expect(requests.filter((url) => url === profile)).toHaveLength(2));
});

it("asks Bluesky for a request that comes in while an ordinary sweep is at the contact", async () => {
  const requests: string[] = [];
  let letGo!: () => void;
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    if (String(url).startsWith("https://unavatar.io/")) await new Promise<void>((resolve) => { letGo = resolve; });
    return new Response(null, { status: 404 });
  });
  const account = { platform: "x", platformUserId: "both", platformHandle: "both" };
  const { id: contactId } = await invokeAgentTool("create_contact", {
    name: "Both", platform: "bluesky", platformUserId: "both.test", platformHandle: "both.test",
  }) as { id: string };
  await invokeAgentTool("upsert_contact_identity", { contactId, ...account });
  const sweep = runAvatarCacheSweep();
  await vi.waitFor(() => expect(requests).toEqual(["https://unavatar.io/x/both"]));
  await invokeAndFlush("upsert_contact_identity", { contactId, ...account, avatarUrl: "auto" });
  letGo();
  await sweep;
  await vi.waitFor(() => expect(requests).toEqual(["https://unavatar.io/x/both", blueskyProfile("both.test")]));
});

it("doesn't load the picture of a contact that was archived after its profile was read", async () => {
  const requests: string[] = [];
  let contactId = "";
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    await invokeAgentTool("archive_contact", { contactId, reason: "fixture" });
    return Response.json({ avatar: "https://cdn.bsky.app/img/a.png" });
  });
  contactId = createContact({ name: "Archived" }).id;
  await invokeAndFlush("upsert_contact_identity", {
    contactId, platform: "bluesky", platformUserId: "gone.test", platformHandle: "gone.test", avatarUrl: "auto",
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(requests).toEqual([blueskyProfile("gone.test")]);
});

it.each(["gets another account", "is merged"])("doesn't ask Bluesky again for the same request when the contact %s after the answer", async (change) => {
  const requests: string[] = [];
  let letGo: (() => void) | undefined;
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    if (String(url) === "https://unavatar.io/x/both" && !letGo) await new Promise<void>((resolve) => { letGo = resolve; });
    return String(url).startsWith("https://public.api") ? Response.json({}) : new Response(null, { status: 404 });
  });
  const kept = createContact({ name: "Both" }).id;
  const { id: contactId } = await invokeAgentTool("create_contact", {
    name: "Both", platform: "bluesky", platformUserId: "both.test", platformHandle: "both.test",
  }) as { id: string };
  await invokeAndFlush("upsert_contact_identity", { contactId, platform: "x", platformUserId: "both", platformHandle: "both", avatarUrl: "auto" });
  await vi.waitFor(() => expect(letGo).toBeDefined());
  if (change === "is merged") await invokeAgentTool("merge_contacts", { primaryContactId: kept, secondaryContactIds: [contactId] });
  else await invokeAgentTool("upsert_contact_identity", { contactId, platform: "linkedin", platformUserId: "both-two", platformHandle: "both-two" });
  letGo!();
  const profile = blueskyProfile("both.test");
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(requests).toEqual([profile, "https://unavatar.io/x/both"]);
  await runAvatarCacheSweep();
  expect(requests.length).toBeGreaterThan(2);
  expect(requests.filter((url) => url === profile)).toHaveLength(1);
});

it("doesn't ask Bluesky again for the kept contact when another one is merged into it during its lookup", async () => {
  const requests: string[] = [];
  let kept = "";
  let merged = "";
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    if (String(url) === blueskyProfile("merged.test")) {
      await invokeAgentTool("merge_contacts", { primaryContactId: kept, secondaryContactIds: [merged] });
    }
    return String(url).startsWith("https://public.api") ? Response.json({}) : new Response(null, { status: 503 });
  });
  kept = createContact({ name: "Kept" }).id;
  merged = createContact({ name: "Merged" }).id;
  await invokeAgentTool("upsert_contact_identity", { contactId: kept, platform: "x", platformUserId: "kept", platformHandle: "kept" });
  await invokeAndFlush("upsert_contact_identity", { contactId: kept, platform: "bluesky", platformUserId: "kept.test", platformHandle: "kept.test", avatarUrl: "auto" });
  await vi.waitFor(() => expect(requests).toEqual([blueskyProfile("kept.test"), "https://unavatar.io/x/kept"]));
  await new Promise(resolve => setTimeout(resolve, 20));
  await invokeAndFlush("upsert_contact_identity", { contactId: merged, platform: "bluesky", platformUserId: "merged.test", platformHandle: "merged.test", avatarUrl: "auto" });
  await vi.waitFor(() => expect(requests).toContain(blueskyProfile("merged.test")));
  await new Promise(resolve => setTimeout(resolve, 20));

  // The wait after the refusal is over.
  sqlite.prepare("UPDATE contacts SET metadata = json_remove(metadata, '$.avatarEnrich.throttledAt') WHERE id = ?").run(kept);
  requests.length = 0;
  await runAvatarCacheSweep();

  expect(requests).toEqual(["https://unavatar.io/x/kept"]);
});
