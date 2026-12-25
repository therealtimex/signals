import { existsSync, rmSync, utimesSync } from "node:fs";
import Database from "better-sqlite3";
import { unavatarCooldownPath } from "@/lib/avatars/unavatar-cooldown";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { listScheduledJobs, updateScheduledJob } from "@/lib/db/queries/scheduled-jobs";
import { executeScheduledJob } from "@/lib/scheduler/runner";
import { AVATAR_THROTTLE_COOLDOWN_SECONDS } from "@/lib/db/queries/profile-pipeline-backlog";
import { createContact } from "@/lib/db/queries/contacts";
import * as identityQueries from "@/lib/db/queries/identities";
import { AVATAR_CACHE_SWEEP_JOB_TYPE, planAvatarCacheSweep, runAvatarCacheSweep } from "@/lib/db/avatar-cache-sweep";
import { resetCoreTables } from "@/test/db";
import { eq } from "drizzle-orm";
import { db, sqlite } from "@/lib/db/client";
import { contactChannels } from "@/lib/db/schema";
import { isAutoLookupUrl } from "@/lib/workflows/pipeline/handlers/enrich-contact-avatars";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";

const { listIdentitiesByContact } = identityQueries;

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

it("keeps an avatar URL written while the auto lookup is pending", async () => {
  const contactId = createContact({ name: "Pending overwrite fixture" }).id;
  const identity = { contactId, platform: "x", platformUserId: "fixture", platformHandle: "fixture" };
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const fetch = vi.fn(() => pending);
  vi.stubGlobal("fetch", fetch);
  let start!: () => Promise<void>;
  expect(await invokeAgentTool("upsert_contact_identity",
    { ...identity, avatarUrl: "auto" },
    { afterResponse: work => { start = work; } },
  )).toMatchObject({ avatarOutcome: "queued" });
  const work = start();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const manual = "https://pbs.twimg.com/manual.png";
  await invokeAgentTool("upsert_contact_identity", { ...identity, avatarUrl: manual });
  finish(new Response("image", { headers: { "content-type": "image/png" } }));
  await work;
  expect(listIdentitiesByContact(contactId)[0]?.avatarUrl).toBe(manual);
});

it("does not store a source after the identity account changes while pending", async () => {
  const contactId = createContact({ name: "Changed account fixture" }).id;
  const identity = { contactId, platform: "x", platformUserId: "fixture", platformHandle: "fixture" };
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const fetch = vi.fn(() => pending);
  vi.stubGlobal("fetch", fetch);
  let start!: () => Promise<void>;
  expect(await invokeAgentTool("upsert_contact_identity",
    { ...identity, avatarUrl: "auto" },
    { afterResponse: work => { start = work; } },
  )).toMatchObject({ avatarOutcome: "queued" });
  const work = start();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const stored = listIdentitiesByContact(contactId)[0]!;
  await invokeAgentTool("upsert_contact_identity", {
    id: stored.id, contactId, platform: "x",
    platformUserId: "newaccount", platformHandle: "newaccount",
  });
  finish(new Response("image", { headers: { "content-type": "image/png" } }));
  await work;
  expect(listIdentitiesByContact(contactId)[0]?.avatarUrl).toBeNull();
});

it.each(["url", "account", "data"] as const)("preserves a competing %s committed before the provenance write", async mode => {
  const contactId = createContact({ name: "Competing provenance write" }).id;
  vi.stubGlobal("fetch", async () => new Response("image", { headers: { "content-type": "image/png" } }));
  let start!: () => Promise<void>;
  expect(await invokeAgentTool("upsert_contact_identity", {
    contactId, platform: "x", platformUserId: "fixture", platformHandle: "fixture", avatarUrl: "auto",
  }, { afterResponse: work => { start = work; } })).toMatchObject({ avatarOutcome: "queued" });

  const update = identityQueries.updateIdentity;
  let changed = 0;
  vi.spyOn(identityQueries, "updateIdentity").mockImplementationOnce(function (id, data) {
    const other = new Database(sqlite.name);
    try {
      const set = {
        url: "avatar_url = 'https://pbs.twimg.com/manual.png'",
        account: "platform_handle = 'other'",
        data: `platform_data = '{"competing":1}'`,
      }[mode];
      changed = other.prepare(`UPDATE contact_identities SET ${set} WHERE id = ?`).run(id).changes;
    } finally {
      other.close();
    }
    return Reflect.apply(update, null, Array.from(arguments));
  });

  await start();
  expect(changed).toBe(1);
  const row = listIdentitiesByContact(contactId)[0];
  if (mode === "url") {
    expect(row?.avatarUrl).toBe("https://pbs.twimg.com/manual.png");
  } else if (mode === "data") {
    expect(row?.platformData).toBe('{"competing":1}');
    expect(row?.avatarUrl).toBeNull();
  } else {
    expect(row?.platformHandle).toBe("other");
    expect(row?.avatarUrl).toBeNull();
  }
});

it("sends nothing for a contact without an account, though it has an email address", async () => {
  const fetch = vi.fn(async () => new Response("image", { headers: { "content-type": "image/png" } }));
  vi.stubGlobal("fetch", fetch);
  const result = await invokeAndFlush("create_contact", {
    name: "Email Fixture", email: "fixture@example.test", avatarUrl: "auto",
  }) as { id: string };
  expect(result).toMatchObject({ avatarOutcome: "not_found" });
  expect(fetch).not.toHaveBeenCalled();
  expect(listScheduledJobs({ enabled: true })).toEqual([]);
});

it("reports no candidate without issuing a request", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await invokeAndFlush("create_contact", { name: "Empty Fixture", avatarUrl: "auto" }))
    .toMatchObject({ avatarOutcome: "not_found" });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["network", "timeout"])("keeps the identity and observes cooldown after %s", async failure => {
  const contact = createContact({ name: "Fixture" });
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => nativeTimeout(10));
  let observed: unknown;
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const saved = await invokeAgentTool("get_contact", { contactId: contact.id });
    observed = saved;
    if (failure === "timeout" && !init.signal?.aborted) {
      await new Promise(resolve => init.signal?.addEventListener("abort", resolve, { once: true }));
    }
    throw new Error(failure);
  });
  vi.stubGlobal("fetch", fetch);
  const input = { contactId: contact.id, platform: "x", platformUserId: "fixture",
    platformHandle: "fixture", avatarUrl: "auto" };
  for (let i = 0; i < 2; i++) {
    expect(await invokeAndFlush("upsert_contact_identity", input)).toMatchObject({ avatarOutcome: "queued" });
  }
  await vi.waitFor(() => expect(listScheduledJobs({ enabled: true })).toHaveLength(1));
  expect(observed).toMatchObject({ identities: [expect.objectContaining({ platformUserId: "fixture" })] });
  expect(deadline).toHaveBeenCalledWith(10_000);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([429, 503])("shares the unavatar cooldown across contacts after HTTP %i", async status => {
  const fetch = vi.fn(async () => new Response(null, { status }));
  vi.stubGlobal("fetch", fetch);
  for (const handle of ["firstuser", "seconduser"]) {
    const result = await invokeAndFlush("create_contact", {
      name: handle, platform: "x", platformHandle: handle, platformUserId: handle, avatarUrl: "auto",
    });
    expect(result).toMatchObject({ avatarOutcome: "queued" });
  }
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("observes a sweep refusal and resumes after the install cooldown expires", async () => {
  const identity = { platform: "x", platformHandle: "sweepfixture", platformUserId: "sweepfixture" };
  await invokeAndFlush("create_contact", { name: "Sweep fixture", ...identity });
  const refusal = vi.fn(async () => new Response(null, { status: 429 }));
  await runAvatarCacheSweep({ fetchImpl: refusal });
  expect(refusal).toHaveBeenCalledTimes(1);

  const image = vi.fn(async () => new Response("image", { headers: { "content-type": "image/png" } }));
  vi.stubGlobal("fetch", image);
  const request = (handle: string) => invokeAndFlush("create_contact", {
    name: handle, platform: "x", platformHandle: handle, platformUserId: handle, avatarUrl: "auto",
  });
  expect(await request("whilelimited")).toMatchObject({ avatarOutcome: "queued" });
  expect(image).not.toHaveBeenCalled();
  utimesSync(unavatarCooldownPath(), 0, 0);
  expect(await request("afterexpiry")).toMatchObject({ avatarOutcome: "queued" });
  expect(image).toHaveBeenCalledTimes(1);
});

it("arms an idle sweep and replaces an early run when all requested avatars are cooling down", async () => {
  const clock = vi.spyOn(Date, "now");
  const start = Math.floor(Date.now() / 1000);
  clock.mockReturnValue(start * 1000);
  const fetch = vi.fn(async () => { throw new Error("offline"); });
  vi.stubGlobal("fetch", fetch);
  const result = await invokeAndFlush("create_contact", {
    name: "Queued Fixture", email: "cooldown@example.test", platform: "gmail", platformUserId: "cooldown", avatarUrl: "auto",
  }) as { id: string };
  expect(result).toMatchObject({ avatarOutcome: "queued" });
  const pending = () => listScheduledJobs({ enabled: true }).filter(job =>
    job.jobType === AVATAR_CACHE_SWEEP_JOB_TYPE && job.status === "pending");
  const retryAt = start + AVATAR_THROTTLE_COOLDOWN_SECONDS + 1;
  expect(pending()).toMatchObject([{ runAt: retryAt }]);

  // An already-armed sweep for other work can become due before this cooldown expires.
  const first = pending()[0]!;
  updateScheduledJob(first.id, { runAt: start });
  executeScheduledJob(first.id);
  await vi.waitFor(() => expect(pending()).toMatchObject([{ runAt: retryAt }]));
  expect(fetch).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(retryAt * 1000);
  vi.stubGlobal("fetch", async () => new Response("image", { headers: { "content-type": "image/png" } }));
  executeScheduledJob(pending()[0]!.id);
  await vi.waitFor(async () => {
    expect(await invokeAndFlush("get_contact", { contactId: result.id }))
      .toMatchObject({ resolvedAvatarUrl: expect.stringMatching(/^\/api\/media\//) });
    expect(pending()).toHaveLength(0);
  });
});

it.each(["create_contact", "upsert_contact_identity"] as const)(
  "%s responds before a slow avatar fetch and before that fetch starts", async tool => {
    let release!: (response: Response) => void;
    const blocked = new Promise<Response>(resolve => { release = resolve; });
    const fetch = vi.fn(() => blocked);
    vi.stubGlobal("fetch", fetch);
    const owner = tool === "create_contact" ? { name: "No wait" }
      : { contactId: createContact({ name: "No wait" }).id };
    const call = invokeAgentTool(tool, { ...owner, platform: "x", platformUserId: "fixture", platformHandle: "fixture", avatarUrl: "auto" });
    try {
      const result = await Promise.race([call, new Promise(resolve => setTimeout(() => resolve("blocked"), 100))]);
      expect(result).toMatchObject({ avatarOutcome: "queued" });
      expect(fetch).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    } finally {
      release(new Response(null, { status: 404 }));
      await call;
      await new Promise(resolve => setImmediate(resolve));
    }
  },
);

it.each([
  ["linkedin", "https://media.licdn.com/image.png"],
  ["x", "https://pbs.twimg.com/image.png"],
  ["facebook", "https://images.fbcdn.net/image.png"],
  ["instagram", "https://images.cdninstagram.com/image.png"],
  ["threads", "https://images.cdninstagram.com/image.png"],
])(
  "defers stored %s CDN images to the existing sweep", async (platform, avatarUrl) => {
    const contactId = createContact({ name: "Slow sweep" }).id;
    const identity = { contactId, platform, platformUserId: "fixture", platformHandle: "fixture" };
    const fetch = vi.fn(async () => new Response("fixture", { headers: { "content-type": "image/png" } }));
    vi.stubGlobal("fetch", fetch);
    await invokeAgentTool("upsert_contact_identity", { ...identity, avatarUrl });
    expect(await invokeAgentTool("upsert_contact_identity", { ...identity, avatarUrl: "auto" }))
      .toMatchObject({ avatarOutcome: "queued" });
    await new Promise(resolve => setImmediate(resolve));
    expect(fetch).not.toHaveBeenCalled();
    expect(listScheduledJobs({ enabled: true })).toEqual([expect.objectContaining({ jobType: AVATAR_CACHE_SWEEP_JOB_TYPE })]);
    const sweep = await runAvatarCacheSweep({ fetchImpl: fetch });
    expect(sweep.cached).toBe(1);
    expect(await invokeAgentTool("upsert_contact_identity", { ...identity, avatarUrl: "auto" }))
      .toMatchObject({ avatarOutcome: "cached" });
    expect(fetch).toHaveBeenCalledOnce();
  },
);

it("leaves lookup to the HTTP after-response callback", async () => {
  const fetch = vi.fn(async () => new Response("image", { headers: { "content-type": "image/png" } }));
  vi.stubGlobal("fetch", fetch);
  const afterResponse = vi.fn< (work: () => Promise<void>) => void >();
  const input = {
    name: "Callback fixture", email: "callback@example.test", platform: "gmail", platformUserId: "callback", avatarUrl: "auto",
  };
  expect(await invokeAgentTool("create_contact", input, { afterResponse }))
    .toMatchObject({ avatarOutcome: "queued" });
  await new Promise(resolve => setImmediate(resolve));
  expect(fetch).not.toHaveBeenCalled();
  expect(afterResponse).toHaveBeenCalledOnce();
  await afterResponse.mock.calls[0]![0]();
  expect(fetch).toHaveBeenCalledOnce();
  expect(await invokeAgentTool("create_contact", input, { afterResponse }))
    .toMatchObject({ avatarOutcome: "cached" });
  expect(afterResponse).toHaveBeenCalledOnce();
});

it("rearms a deferred X image after a sweep 503 on an idle installation", async () => {
  const start = Math.floor(Date.now() / 1000);
  const clock = vi.spyOn(Date, "now").mockReturnValue(start * 1000);
  const contactId = createContact({ name: "Deferred fixture" }).id;
  const identity = { contactId, platform: "x", platformUserId: "fixture", platformHandle: "fixture" };
  const avatarUrl = "https://pbs.twimg.com/image.png";
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response("image", { headers: { "content-type": "image/png" } }));
  vi.stubGlobal("fetch", fetch);
  await invokeAgentTool("upsert_contact_identity", { ...identity, avatarUrl });
  expect(await invokeAgentTool("upsert_contact_identity", { ...identity, avatarUrl: "auto" }))
    .toMatchObject({ avatarOutcome: "queued" });
  const pending = () => listScheduledJobs({ enabled: true }).filter(job =>
    job.jobType === AVATAR_CACHE_SWEEP_JOB_TYPE && job.status === "pending");
  expect(pending()).toHaveLength(1);
  expect(fetch).not.toHaveBeenCalled();
  executeScheduledJob(pending()[0]!.id);
  const retryAt = start + AVATAR_THROTTLE_COOLDOWN_SECONDS + 1;
  await vi.waitFor(() => expect(pending()).toMatchObject([{ runAt: retryAt }]));
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([avatarUrl]);
  clock.mockReturnValue(retryAt * 1000);
  executeScheduledJob(pending()[0]!.id);
  await vi.waitFor(async () => {
    expect(await invokeAgentTool("get_contact", { contactId })).toMatchObject({
      resolvedAvatarUrl: expect.stringMatching(/^\/api\/media\//),
    });
    expect(pending()).toHaveLength(0);
  });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([avatarUrl, avatarUrl]);
});

it("drops a requested contact from the backlog once no avatar source remains", async () => {
  const start = Math.floor(Date.now() / 1000);
  const clock = vi.spyOn(Date, "now").mockReturnValue(start * 1000);
  vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
  const { id } = await invokeAndFlush("create_contact", {
    name: "Removed source", email: "removed@example.test", platform: "gmail", platformUserId: "removed", avatarUrl: "auto",
  }) as { id: string };
  await vi.waitFor(() => expect(listScheduledJobs({ enabled: true })).toHaveLength(1));
  db.delete(contactChannels).where(eq(contactChannels.contactId, id)).run();

  clock.mockReturnValue((start + AVATAR_THROTTLE_COOLDOWN_SECONDS + 1) * 1000);
  const fetch = vi.fn();
  expect(planAvatarCacheSweep().contactIds).toEqual([id]);
  await runAvatarCacheSweep({ fetchImpl: fetch });
  expect(planAvatarCacheSweep(1).backlogTotal).toBe(0);
  expect((await runAvatarCacheSweep({ fetchImpl: fetch })).selected).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["create_contact", "upsert_contact_identity"] as const)(
  "%s describes auto as returning without waiting for a download", tool => {
    const parameters = AGENT_TOOLS[tool].parameters as { properties: { avatarUrl: { description: string } } };
    const description = parameters.properties.avatarUrl.description;
    expect(description).toMatch(/^Pass auto to request an avatar; the tool returns without waiting for a download/);
    expect(description).not.toContain("after the response");
  },
);

it("does not start the resolver cooldown for a deadline spent on an earlier candidate", async () => {
  const contactId = createContact({ name: "Deadline fixture" }).id;
  const identity = { contactId, platform: "linkedin", platformUserId: "slowperson", platformHandle: "slowperson" };
  await invokeAgentTool("upsert_contact_identity", identity);
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => nativeTimeout(10));
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push(String(url));
    if (init.signal?.aborted) throw init.signal.reason;
    await new Promise(resolve => setTimeout(resolve, 30));
    return new Response(null, { status: 404 });
  });
  expect(await invokeAgentTool("upsert_contact_identity", { ...identity, avatarUrl: "auto" }))
    .toMatchObject({ avatarOutcome: "queued" });
  await vi.waitFor(() => expect(listScheduledJobs({ enabled: true })).toHaveLength(1));
  expect(requests).toEqual(["https://unavatar.io/linkedin/user:slowperson"]);
  expect(existsSync(unavatarCooldownPath())).toBe(false);
});

it.each([
  ["linkedin", "http://media.licdn.com/image.png"],
  ["x", "http://pbs.twimg.com/image.png"],
])("defers a stored http %s CDN image to the existing sweep", async (platform, avatarUrl) => {
  const contactId = createContact({ name: "Http CDN" }).id;
  const identity = { contactId, platform, platformUserId: "fixture", platformHandle: "fixture" };
  const fetch = vi.fn(async (_url: RequestInfo | URL) => new Response("fixture", { headers: { "content-type": "image/png" } }));
  vi.stubGlobal("fetch", fetch);
  await invokeAgentTool("upsert_contact_identity", { ...identity, avatarUrl });
  expect(await invokeAgentTool("upsert_contact_identity", { ...identity, avatarUrl: "auto" }))
    .toMatchObject({ avatarOutcome: "queued" });
  await new Promise(resolve => setImmediate(resolve));
  expect(fetch).not.toHaveBeenCalled();
  expect(listScheduledJobs({ enabled: true })).toEqual([expect.objectContaining({ jobType: AVATAR_CACHE_SWEEP_JOB_TYPE })]);
  expect((await runAvatarCacheSweep({ fetchImpl: fetch })).cached).toBe(1);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([avatarUrl]);
});

describe.each([
  ["an archived contact", "metadata = json_set(coalesce(metadata, '{}'), '$.archived', 1)"],
  ["the user's own contact", "is_self = 1"],
  ["a platform account", "metadata = json_set(coalesce(metadata, '{}'), '$.platformActor', 1)"],
])("%s", (_who, change) => {
  const account = { platform: "x", platformUserId: "fixture", platformHandle: "fixture" };
  const exclude = (id: string) => sqlite.prepare(`UPDATE contacts SET ${change} WHERE id = ?`).run(id);

  it("isn't looked up: not_found, and no request to any service", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const contactId = createContact({ name: "Nobody to look up", email: "nobody@example.test" }).id;
    exclude(contactId);
    expect(await invokeAndFlush("upsert_contact_identity", { contactId, ...account, avatarUrl: "auto" }))
      .toMatchObject({ avatarOutcome: "not_found" });
    expect(fetch).not.toHaveBeenCalled();
    expect(listScheduledJobs({ enabled: true })).toEqual([]);
  });

  it("isn't looked up either when it becomes one between the answer and the first request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const contactId = createContact({ name: "Changed after the answer" }).id;
    let start!: () => Promise<void>;
    expect(await invokeAgentTool("upsert_contact_identity", { contactId, ...account, avatarUrl: "auto" },
      { afterResponse: work => { start = work; } })).toMatchObject({ avatarOutcome: "queued" });
    exclude(contactId);
    await start();
    expect(fetch).not.toHaveBeenCalled();
    expect(listScheduledJobs({ enabled: true })).toEqual([]);
  });
});

it.each([
  ["only a name", ["someone"]],
  ["a name and a word", ["someone", "word"]],
  ["only a word", ["", "word"]],
])("takes no address with %s before the host", (_what, parts) => {
  const before = `${parts.join(":")}@`;
  expect(isAutoLookupUrl(`https://${before}unavatar.io/x/fixture`)).toBe(false);
});

it("takes an address only on the usual port, of a listed host, and with a known scheme", () => {
  expect(isAutoLookupUrl("https://unavatar.io/x/fixture")).toBe(true);
  expect(isAutoLookupUrl("https://unavatar.io:443/x/fixture")).toBe(true);
  expect(isAutoLookupUrl("https://unavatar.io:8443/x/fixture")).toBe(false);
  expect(isAutoLookupUrl("http://unavatar.io/x/fixture")).toBe(false);
  expect(isAutoLookupUrl("https://unavatar.io.example.test/x/fixture")).toBe(false);
  expect(isAutoLookupUrl("https://example.test/unavatar.io/")).toBe(false);
  expect(isAutoLookupUrl("no address")).toBe(false);
  expect(isAutoLookupUrl("https://pbs.twimg.com/image.png")).toBe(false);
});
