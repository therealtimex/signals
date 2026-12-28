/**
 * The whole way of an X archive (#183): the zip goes through the real import route, the seeded
 * Contact profile pipeline runs with its real steps, and the contacts come out with names and
 * pictures. Only the network is simulated: X, its picture server and RealTimeX.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";

vi.mock("@/lib/rtx/cli-provisioning", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rtx/cli-provisioning")>()),
  ensureRtxWorkspace: vi.fn(async () => "signals"),
}));
vi.mock("@/lib/rtx/template-thread", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rtx/template-thread")>()),
  getOrCreateTemplateThread: vi.fn(async () => ({ threadSlug: "pipeline" })),
}));
vi.mock("@/lib/platforms/x/anon-browser-resolver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platforms/x/anon-browser-resolver")>()),
  createAnonHandleResolver: vi.fn(),
}));

import { POST as importArchive } from "@/app/api/platforms/x/import/route";
import { encrypt } from "@/lib/auth/crypto";
import {
  AVATAR_CACHE_SWEEP_JOB_TYPE,
  ensureAvatarCacheSweepJob,
  planAvatarCacheSweep,
} from "@/lib/db/avatar-cache-sweep";
import { db } from "@/lib/db/client";
import {
  getPendingProfilePipelineDrainJobId,
  runProfilePipelineUntilCaughtUp,
} from "@/lib/db/profile-pipeline-drain";
import { loadContactAvatarUploadAssetId } from "@/lib/db/queries/contact-dto";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, updateIdentity } from "@/lib/db/queries/identities";
import { getActivePersona } from "@/lib/db/queries/personas";
import { createPlatformAccount, updatePlatformAccount } from "@/lib/db/queries/platform-accounts";
import {
  AVATAR_THROTTLE_COOLDOWN_SECONDS,
  planProfilePipelineRun,
  type ProfilePipelineRunInput,
} from "@/lib/db/queries/profile-pipeline-backlog";
import { getDueJobs, getScheduledJob } from "@/lib/db/queries/scheduled-jobs";
import { getSystemTemplateByName, getTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, listWorkflowSteps } from "@/lib/db/queries/workflows";
import { contactIdentities, platformAccounts, scheduledJobs, workflowRuns } from "@/lib/db/schema";
import { CONTACT_PROFILE_PIPELINE_TEMPLATE_NAME, seedTemplates } from "@/lib/db/seed-templates";
import { createAnonHandleResolver } from "@/lib/platforms/x/anon-browser-resolver";
import { resetXAnonWebCooldownForTests } from "@/lib/platforms/x/anon-web-transport";
import { executeScheduledJob } from "@/lib/scheduler/runner";
import { executePipelineRun, runPipelineTemplate } from "@/lib/workflows/pipeline/run-pipeline-template";
import type { PipelineRunResult } from "@/lib/workflows/pipeline/types";
import { getValidatedPipelineFromTemplate } from "@/lib/workflows/pipeline/validate-pipeline-config";
import { resetCoreTables } from "@/test/db";
import {
  seedActiveIdentity,
  seedCachedAvatar,
  seedSharedPersona,
  setContactOrdering,
} from "@/test/profile-pipeline-fixture";

const RTX_ENV = { RTX_APP_ID: "app-1", RTX_API_BASE_URL: "http://127.0.0.1:3001" };
const DAY = 24 * 60 * 60;
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PERSONA = {
  archetype: "Tech Founder", tone: "Direct", summary: "Builds in public",
  description: "Shares what they learn", interests: ["startups"], conversionTriggers: ["case studies"],
  engagementFormats: ["threads"], confidence: 0.5,
};

/** What X knows. Any other id does not exist. */
const suspended = new Set<string>();
const missing = new Set<string>();
/** The ids of every lookup X got, one list for each request. */
let lookups: string[][] = [];
let refuse: ((request: number) => Response | undefined) | undefined;
/** Whether unavatar.io has a picture of everybody. */
let hasUnavatar = false;
/** The HTTP status that unavatar.io and Gravatar answer with, by host. */
let pictureAnswers: Record<string, number> = {};
let refusePictures = false;
/** The HTTP status that X's picture server refuses with, or 0. */
let xPictureRefusal = 0;
/** Requests to unavatar.io and Gravatar, which know no picture unless they refuse. */
let pictureRequests: string[] = [];
/** Without it, no persona can be written. */
let hasPersonaAgent = true;
let threadMessages: string[] = [];
let unexpected: string[] = [];

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json", ...headers },
  });
}

function xAnswer(ids: string[]): Response {
  const found = ids.filter((id) => !suspended.has(id) && !missing.has(id));
  const errors = ids.filter((id) => !found.includes(id)).map((id) => ({
    value: id, resource_id: id, parameter: "ids", resource_type: "user",
    title: suspended.has(id) ? "Forbidden" : "Not Found Error",
    detail: suspended.has(id)
      ? `User has been suspended: [${id}].` : `Could not find user with ids: [${id}].`,
    type: "https://api.twitter.com/2/problems/resource-not-found",
  }));
  return json({
    ...(found.length > 0 ? { data: found.map((id) => ({
      id, name: `Person ${id}`, username: `person${id}`, description: `Bio ${id}`,
      profile_image_url: `https://pbs.twimg.com/profile_images/${id}/a_normal.png`,
      public_metrics: { followers_count: 10, following_count: 5, tweet_count: 3, listed_count: 1 },
    })) } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  });
}

const network = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === "https://api.x.com" && url.pathname === "/2/users") {
    const ids = (url.searchParams.get("ids") ?? "").split(",");
    lookups.push(ids);
    return refuse?.(lookups.length) ?? xAnswer(ids);
  }
  if (url.href === "https://api.x.com/2/oauth2/token") return json({ error: "invalid_grant" }, 400);
  if (url.hostname === "pbs.twimg.com" && xPictureRefusal) return new Response(null, { status: xPictureRefusal });
  if (url.hostname === "pbs.twimg.com" || (hasUnavatar && url.hostname === "unavatar.io")) {
    return new Response(new Uint8Array(PIXEL), { headers: { "content-type": "image/png" } });
  }
  if (/(^|\.)(unavatar\.io|gravatar\.com)$/.test(url.hostname)) {
    pictureRequests.push(url.href);
    return new Response(null, { status: pictureAnswers[url.hostname] ?? (refusePictures ? 503 : 404) });
  }
  if (url.origin === RTX_ENV.RTX_API_BASE_URL) {
    if (url.pathname === "/sdk/llm/chat" && !hasPersonaAgent) return json({ success: false, error: "No model" }, 503);
    if (url.pathname === "/sdk/llm/chat") {
      return json({ success: true, response: {
        content: JSON.stringify(PERSONA), provider: "openai", model: "test",
        metrics: { prompt_tokens: 1, completion_tokens: 1 },
      } });
    }
    if (url.pathname === "/sdk/llm/embed") {
      return json({
        success: true, embeddings: [[0.1, 0.2, 0.3, 0.4]], provider: "openai", model: "test", dimensions: 4,
      });
    }
    if (url.pathname.startsWith("/cli/send-message/")) {
      threadMessages.push((JSON.parse(String(init?.body)) as { message: string }).message);
      return json({ success: true });
    }
  }
  unexpected.push(url.href);
  throw new Error(`unexpected request: ${url.href}`);
});

function connectX(): string {
  return createPlatformAccount({
    platform: "x", displayName: "@owner", authType: "oauth", status: "active",
    credentialsEncrypted: encrypt(JSON.stringify({
      accessToken: "token", refreshToken: "refresh",
      expiresAt: Math.floor(Date.now() / 1000) + 365 * DAY,
    })),
  }).id;
}

function ytd(slice: string, rows: unknown[]): Uint8Array {
  return strToU8(`window.YTD.${slice}.part0 = ${JSON.stringify(rows)}`);
}

/** Uploads an archive with these followers and one own tweet, and returns the contact for each id. */
async function importFollowers(ids: string[], mentions: Record<string, string> = {}) {
  const zip = zipSync({
    "data/follower.js": ytd("follower", ids.map((accountId) => ({ follower: { accountId } }))),
    "data/tweets.js": ytd("tweets", [{ tweet: {
      id_str: "9001", full_text: "Hello", created_at: "Wed Oct 10 20:19:24 +0000 2018",
      entities: { user_mentions: Object.entries(mentions).map(([id_str, screen_name]) => ({ id_str, screen_name })) },
    } }]),
  });
  const form = new FormData();
  form.set("file", new File([new Uint8Array(zip)], "twitter-archive.zip", { type: "application/zip" }));
  const response = await importArchive(
    new NextRequest("http://localhost/api/platforms/x/import", { method: "POST", body: form }),
  );
  expect(response.status).toBe(200);
  expect((await response.json()).contacts).toMatchObject({ added: ids.length, errors: [] });
  return Object.fromEntries(ids.map((id) => [id, identityOf(id).contactId]));
}

function identityOf(id: string) {
  return db.select().from(contactIdentities).where(eq(contactIdentities.platformUserId, id)).get()!;
}

function template() {
  return getSystemTemplateByName(CONTACT_PROFILE_PIPELINE_TEMPLATE_NAME)!;
}

function readRun(id: string) {
  const run = getWorkflowRun(id)!;
  const steps = listWorkflowSteps(id);
  const outcomes = (tool: string) => Object.fromEntries(steps
    .filter((step) => step.tool === tool)
    .map((step) => [step.contactId, JSON.parse(step.output!) as { status: string; reason?: string }]));
  return {
    status: run.status,
    result: JSON.parse(run.result!) as PipelineRunResult,
    profiles: outcomes("x_profile_hydrate"),
    pictures: outcomes("avatar_enrich"),
    /** The advice a person reads in the steps of the run page. */
    advice: steps
      .filter((step) => step.tool === "profile_pipeline_step_summary")
      .map((step) => (JSON.parse(step.output!) as { message?: string }).message)
      .filter((message) => message !== undefined),
  };
}

/** Presses Run and waits for the end. */
async function runPipeline(input?: ProfilePipelineRunInput) {
  const started = await runPipelineTemplate({
    templateId: template().id, input, env: RTX_ENV, fetchImpl: network, waitForCompletion: true,
  });
  if (!started.success) throw new Error(started.error);
  return readRun(started.workflowRunId);
}

/** One run over all these contacts, without the planner's limit of 50 for each run. */
async function runWithoutLimit(contactIds: string[]) {
  const pipeline = getValidatedPipelineFromTemplate(getTemplate(template().id)!.config);
  if (!pipeline.success) throw new Error(pipeline.message);
  const plan = { ...planProfilePipelineRun({ contactIds }), selectedContactIds: contactIds };
  const run = createWorkflowRun({
    templateId: template().id, workflowType: "enrich", status: "running", trigger: "template",
    config: "{}", startedAt: Math.floor(Date.now() / 1000), totalItems: contactIds.length,
  });
  await executePipelineRun({
    workflowRunId: run.id, templateId: template().id, pipeline: pipeline.pipeline, plan,
    forcePersona: false, scheduleDrain: false, trigger: "template",
    workspaceSlug: null, threadSlug: null, fetchImpl: network, env: RTX_ENV,
  });
  return readRun(run.id);
}

function passSeconds(seconds: number): void {
  vi.setSystemTime(Date.now() + seconds * 1000);
}

/** What the scheduler does for `seconds`: every minute it runs the picture sweeps that are due. */
async function passSecondsWithSweeps(seconds: number): Promise<number> {
  const end = Date.now() + seconds * 1000;
  let sweeps = 0;
  while (Date.now() < end) {
    vi.setSystemTime(Math.min(end, Date.now() + 60_000));
    for (const job of getDueJobs().filter(({ jobType }) => jobType === AVATAR_CACHE_SWEEP_JOB_TYPE)) {
      executeScheduledJob(job.id);
      await vi.waitFor(() => expect(getScheduledJob(job.id)?.status).toBe("completed"));
      sweeps++;
    }
  }
  return sweeps;
}

function expectNamed(contactId: string, id: string): void {
  expect(getContactById(contactId)!.name).toBe(`Person ${id}`);
  expect(identityOf(id)).toMatchObject({ displayName: `Person ${id}`, platformHandle: `person${id}` });
  expect(loadContactAvatarUploadAssetId(contactId)).toBeTruthy();
}

function expectOnlyNumber(contactId: string, id: string): void {
  expect(getContactById(contactId)!.name).toBe(`X user ${id}`);
  expect(loadContactAvatarUploadAssetId(contactId)).toBeFalsy();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubGlobal("fetch", network);
  vi.stubEnv("X_CLIENT_ID", "fixture");
  vi.stubEnv("X_CLIENT_SECRET", "fixture");
  resetCoreTables();
  db.delete(platformAccounts).run();
  resetXAnonWebCooldownForTests();
  seedTemplates();
  suspended.clear();
  missing.clear();
  lookups = [];
  refuse = undefined;
  hasUnavatar = false;
  pictureAnswers = {};
  refusePictures = false;
  xPictureRefusal = 0;
  hasPersonaAgent = true;
  pictureRequests = [];
  threadMessages = [];
  unexpected = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  expect(unexpected).toEqual([]);
});

describe("from an X archive to contacts with names (#183)", () => {
  it("gives found contacts their name and picture in one run, and leaves the others as they are", async () => {
    connectX();
    missing.add("1003");
    suspended.add("1004");
    const contacts = await importFollowers(["1001", "1002", "1003", "1004", "1005"], { "1002": "old_handle" });
    expect(getContactById(contacts["1001"])!.name).toBe("X user 1001");
    expect(getContactById(contacts["1002"])!.name).toBe("@old_handle");
    updateContact(contacts["1005"], { name: "My friend" });
    updateIdentity(identityOf("1005").id, { bio: "Typed here" });

    // The button after the import sends these filters.
    const run = await runPipeline({ filters: { platform: "x", maxEnrichmentScore: 40 } });

    expect(lookups.map((ids) => [...ids].sort())).toEqual([["1001", "1002", "1003", "1004", "1005"]]);
    expectNamed(contacts["1001"], "1001");
    expectNamed(contacts["1002"], "1002");
    expect(getContactById(contacts["1005"])!.name).toBe("My friend");
    expect(identityOf("1005")).toMatchObject({ bio: "Typed here", platformHandle: "person1005" });
    expect(loadContactAvatarUploadAssetId(contacts["1005"])).toBeTruthy();
    for (const id of ["1003", "1004"]) {
      expectOnlyNumber(contacts[id], id);
      expect(run.profiles[contacts[id]]).toMatchObject({ status: "skipped", reason: "not_found" });
      expect(run.pictures[contacts[id]]).toMatchObject({ status: "skipped", reason: "no_source" });
    }
    expect(run).toMatchObject({
      status: "completed", advice: [],
      result: { processed: 5, profilesHydrated: 3, avatarsUpdated: 3, hydrationOutcomes: { notFound: 2 } },
    });
  });

  it("asks X again for a contact it did not find only after 30 days", async () => {
    connectX();
    missing.add("1003");
    suspended.add("1004");
    const contacts = await importFollowers(["1001", "1003", "1004"]);
    const contactIds = Object.values(contacts);
    await runPipeline();

    passSeconds(29 * DAY);
    const cached = await runPipeline({ contactIds });
    expect(lookups).toHaveLength(1);
    expect(cached.profiles).toMatchObject({
      [contacts["1001"]]: { reason: "fresh" },
      [contacts["1003"]]: { reason: "not_found_cached" },
      [contacts["1004"]]: { reason: "not_found_cached" },
    });

    missing.clear();
    suspended.clear();
    passSeconds(2 * DAY);
    await runPipeline({ contactIds });
    expect([...lookups[1]].sort()).toEqual(["1003", "1004"]);
    for (const id of ["1003", "1004"]) expectNamed(contacts[id], id);
  });

  it("asks for a full page of 100 and one more in two requests", async () => {
    connectX();
    const ids = Array.from({ length: 101 }, (_, index) => String(2000 + index));
    const contacts = await importFollowers(ids);

    const run = await runWithoutLimit(Object.values(contacts));

    expect(lookups.map((request) => request.length)).toEqual([100, 1]);
    expect(run.result).toMatchObject({ profilesHydrated: 101, avatarsUpdated: 101 });
    for (const id of ids) expectNamed(contacts[id], id);
  }, 60_000);

  it("takes three runs of 50 for those 101 contacts, because a run is limited to 50", async () => {
    connectX();
    const ids = Array.from({ length: 101 }, (_, index) => String(2000 + index));
    const contacts = await importFollowers(ids);

    const report = await runProfilePipelineUntilCaughtUp(template().id, {
      batchSize: 500, maxBatches: 10, fetchImpl: network, env: RTX_ENV,
    });

    expect(report).toMatchObject({ batchesExecuted: 3, complete: true, errors: [] });
    expect(lookups.map((request) => request.length)).toEqual([50, 50, 1]);
    for (const id of ids) expectNamed(contacts[id], id);
  }, 60_000);

  /** What the button after the import sends for all contacts. */
  const ALL = { filters: { platform: "x", maxEnrichmentScore: 40 }, batchSize: 50, scheduleDrain: true };
  const pipelineRuns = () => db.select().from(workflowRuns).where(eq(workflowRuns.templateId, template().id))
    .orderBy(sql`rowid`).all();

  it("works through 120 contacts with one press", async () => {
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
    connectX();
    const ids = Array.from({ length: 120 }, (_, index) => String(4000 + index));
    const contacts = await importFollowers(ids);

    await runPipeline(ALL);

    expect(lookups.map((request) => request.length)).toEqual([50, 50, 20]);
    expect(new Set(lookups.flat()).size).toBe(120);
    for (const id of ids) expectNamed(contacts[id], id);
    expect(pipelineRuns().map((run) => [run.status, run.processedItems])).toEqual([
      ["completed", 50], ["completed", 50], ["completed", 20],
    ]);
    expect(planProfilePipelineRun({ filters: ALL.filters }).backlogTotal).toBe(0);
  }, 60_000);

  it("stops when X limits the second batch, and says how many contacts are left", async () => {
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
    connectX();
    await importFollowers(Array.from({ length: 120 }, (_, index) => String(5000 + index)));
    refuse = (request) => request === 2 ? json({ title: "Too Many Requests" }, 429) : undefined;

    await runPipeline(ALL);

    expect(lookups).toHaveLength(2);
    expect(pipelineRuns()).toHaveLength(2);
    const { continuation } = JSON.parse(pipelineRuns()[1].result!) as PipelineRunResult;
    expect(continuation).toMatchObject({ outcome: "stopped", remaining: 20 });
    expect(continuation!.message).toContain("X limits profile lookups for now.");
    expect(threadMessages.at(-1)).toContain(": Completed, but it stopped early. The reason is on the run page.\nContacts: 50 processed, 20 left.\n");
  }, 60_000);

  /** Contacts with a picture and without an X account, before all others in the queue. */
  const seedWithoutX = (count: number) => Array.from({ length: count }, (_, index) => {
    const contact = createContact({ name: `Colleague ${index}` });
    seedActiveIdentity(contact.id, { platform: "linkedin" });
    seedCachedAvatar(contact.id);
    setContactOrdering(contact.id, 0, 1000 + index);
    return contact.id;
  });
  const personaCount = () => pipelineRuns()
    .reduce((sum, run) => sum + (JSON.parse(run.result!) as PipelineRunResult).personasGenerated, 0);

  it.each([
    ["unavatar.io", { "unavatar.io": 429 }],
    ["gravatar.com", { "unavatar.io": 404, "www.gravatar.com": 429 }],
  ])("goes on without %s for the rest of the press once its limit is reached", async (host, answers) => {
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
    pictureAnswers = answers;
    const contactIds = Array.from({ length: 7 }, (_, index) => {
      const contact = createContact({ name: `Colleague ${index}` });
      createIdentity({ contactId: contact.id, platform: "linkedin", platformUserId: `colleague-${index}`, isActive: 1 });
      createContactChannel({
        contactId: contact.id, channelType: "email", value: `colleague${index}@example.com`, isPrimary: true, source: "test",
      });
      return contact.id;
    });

    const first = await runPipeline({ batchSize: 3, scheduleDrain: true });

    expect(pictureRequests.filter((asked) => new URL(asked).hostname.endsWith(host))).toHaveLength(1);
    expect(personaCount()).toBe(7);
    expect(pipelineRuns().map((run) => run.status)).toEqual(["completed", "completed", "completed"]);
    expect((JSON.parse(pipelineRuns()[2].result!) as PipelineRunResult).continuation)
      .toMatchObject({ outcome: "finished", message: "No contact of this run is waiting for its turn any more." });
    expect(first.advice).toEqual([
      `The picture service ${host} has reached its limit, so it was not asked for 2 contacts. A run 6 hours from now or later can ask again.`,
    ]);

    // They wait for the picture, and the next press asks again.
    expect(planProfilePipelineRun({ contactIds }).selectedContactIds).toHaveLength(7);
    expect(planProfilePipelineRun().selectedContactIds).toEqual([]);
    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    pictureRequests = [];
    await runPipeline({ batchSize: 3, scheduleDrain: true });
    expect(pictureRequests.filter((asked) => new URL(asked).hostname.endsWith(host))).toHaveLength(1);
  });

  it.each([
    ["gravatar.com", ["secure.gravatar.com", "www.gravatar.com", "gravatar.com", "0.gravatar.com"], "/avatar/0123456789abcdef0123456789abcdef"],
    ["unavatar.io", ["unavatar.io", "www.unavatar.io"], "/x/somebody"],
  ])("counts a limit of %s for all of its hosts", async (service, hosts, path) => {
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
    pictureAnswers = Object.fromEntries(hosts.map((host) => [host, 429]));
    for (const host of hosts) {
      const contact = createContact({ name: `Friend at ${host}` });
      createIdentity({
        contactId: contact.id, platform: "whatsapp", platformUserId: `friend-${host}`, isActive: 1,
        avatarUrl: `https://${host}${path}`,
      });
    }

    const run = await runPipeline({ batchSize: 2, scheduleDrain: true });

    expect(pictureRequests.filter((asked) => new URL(asked).hostname.endsWith(service))).toHaveLength(1);
    expect(run.advice.join(" ")).toContain(`The picture service ${service} has reached its limit`);
  });

  it("stops after two batches when a connected X does not answer, also with a contact that needs no lookup", async () => {
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
    connectX();
    const ids = Array.from({ length: 6 }, (_, index) => String(7000 + index));
    const contacts = await importFollowers(ids);
    const others = seedWithoutX(3);
    // One contact without X in each batch of three.
    others.forEach((id, batch) => setContactOrdering(id, 1, 1000 + batch * 10));
    ids.forEach((id, index) => setContactOrdering(contacts[id], 1, 1001 + Math.floor(index / 2) * 10 + index % 2));
    refuse = () => json({ detail: "Over capacity" }, 503);

    await runPipeline({ batchSize: 3, scheduleDrain: true });

    expect(pipelineRuns()).toHaveLength(2);
    expect(personaCount()).toBe(6);
    expect((JSON.parse(pipelineRuns()[1].result!) as PipelineRunResult).continuation)
      .toMatchObject({ outcome: "stopped", remaining: 3 });
  }, 60_000);

  it.each([
    ["limits lookups", () => json({ title: "Too Many Requests" }, 429), "X limits profile lookups for now."],
    ["has no credits left", () => json({ title: "CreditsDepleted" }, 402), "Add credits at X to look up more profiles."],
    ["refuses the expired login", undefined, "Reconnect X to resume profile hydration."],
  ])("stops after the first batch when X %s, also when the picture came from elsewhere", async (_case, answer, advice) => {
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
    const account = connectX();
    if (!answer) updatePlatformAccount(account, { status: "needs_reauth" });
    refuse = answer;
    hasUnavatar = true;
    // Number, handle and name are known. Only the picture is missing, and the picture step finds it.
    for (let index = 0; index < 6; index++) {
      const contact = createContact({ name: `Known ${index}` });
      updateIdentity(seedActiveIdentity(contact.id).id, {
        platformUserId: String(8800 + index), platformHandle: `known${index}`, displayName: `Known ${index}`,
      });
      setContactOrdering(contact.id, 1, 1000 + index);
    }

    await runPipeline({ batchSize: 2, scheduleDrain: true });

    expect(pipelineRuns()).toHaveLength(1);
    expect(lookups).toHaveLength(answer ? 1 : 0);
    const result = JSON.parse(pipelineRuns()[0].result!) as PipelineRunResult;
    expect(result).toMatchObject({ avatarsUpdated: 2, continuation: { outcome: "stopped", remaining: 4 } });
    expect(result.continuation!.message).toContain(advice);
  }, 60_000);

  it("takes all contacts without an X account when the X login has expired", async () => {
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
    updatePlatformAccount(connectX(), { status: "needs_reauth" });
    seedWithoutX(60);

    await runPipeline({ batchSize: 50, scheduleDrain: true });

    expect(pipelineRuns().map((run) => run.processedItems)).toEqual([50, 10]);
    expect(personaCount()).toBe(60);
    expect((JSON.parse(pipelineRuns()[1].result!) as PipelineRunResult).continuation).toMatchObject({ outcome: "finished" });
  }, 60_000);

  it("stops at the first batch with a contact that needs X when the login has expired", async () => {
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
    updatePlatformAccount(connectX(), { status: "needs_reauth" });
    const contacts = await importFollowers(["7101"]);
    const others = seedWithoutX(5);
    setContactOrdering(contacts["7101"], 0, 1002);
    setContactOrdering(others[2], 1, 1000);

    await runPipeline({ batchSize: 2, scheduleDrain: true });

    // Batch 1: two without X. Batch 2: the archive contact and one without X.
    expect(pipelineRuns()).toHaveLength(2);
    const { continuation } = JSON.parse(pipelineRuns()[1].result!) as PipelineRunResult;
    expect(continuation).toMatchObject({ outcome: "stopped", remaining: 2 });
    expect(continuation!.message).toContain("Reconnect X to resume profile hydration.");
    expect(lookups).toEqual([]);
  }, 60_000);

  it("keeps the names of the first page when X limits the second, and asks for the rest later", async () => {
    connectX();
    const ids = Array.from({ length: 101 }, (_, index) => String(3000 + index));
    const contacts = await importFollowers(ids);
    const resetsAt = Math.floor(Date.now() / 1000) + 900;
    refuse = (request) => request === 2
      ? json({ title: "Too Many Requests" }, 429, { "x-rate-limit-reset": String(resetsAt) }) : undefined;

    const run = await runWithoutLimit(Object.values(contacts));

    const last = lookups[1][0];
    expect(lookups.map((request) => request.length)).toEqual([100, 1]);
    for (const id of ids.filter((id) => id !== last)) expectNamed(contacts[id], id);
    expectOnlyNumber(contacts[last], last);
    expect(run.profiles[contacts[last]]).toMatchObject({ status: "skipped", reason: "x_rate_limited" });
    expect(run.pictures[contacts[last]]).toMatchObject({ status: "skipped", reason: "x_profile_pending" });
    expect(run.advice).toEqual([
      "X limits profile lookups. The limit ends in about 15m.",
      "X has not said yet who 1 contact is. A run 6 hours from now or later can ask again.",
    ]);

    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    await runPipeline();
    expect(lookups[2]).toEqual([last]);
    expectNamed(contacts[last], last);
  }, 60_000);

  const refusals: Array<[string, () => Response, string, string]> = [
    ["the limit is reached", () => json({ title: "Too Many Requests" }, 429), "x_rate_limited",
      "X limits profile lookups for now."],
    ["the account may not look up users", () => json({ detail: "Not in your tier" }, 403), "x_access_restricted",
      "X does not allow the connected account to look up profiles. Check the account and its API access at X."],
    ["the credits are used up", () => json({ title: "CreditsDepleted", detail: "No credits" }, 402), "x_credits_depleted",
      "The API credits of the connected X account are used up. Add credits at X to look up more profiles."],
    ["the login has expired", () => json({ title: "Unauthorized" }, 401), "x_reauth_required",
      "Reconnect X to resume profile hydration."],
  ];

  it.each(refusals)("when %s, says what to do and looks the contacts up in a later run", async (_case, answer, reason, advice) => {
    const accountId = connectX();
    const contacts = await importFollowers(["1001", "1002"]);
    refuse = answer;

    const refused = await runPipeline();

    expect(lookups).toHaveLength(1);
    for (const [id, contactId] of Object.entries(contacts)) {
      expectOnlyNumber(contactId, id);
      expect(refused.profiles[contactId]).toMatchObject({ status: "skipped", reason });
      expect(identityOf(id).platformData).not.toContain("profileHydrationMiss");
    }
    expect(refused.advice).toEqual([
      advice, "X has not said yet who 2 contacts are. A run 6 hours from now or later can ask again.",
    ]);
    for (const text of refused.advice) expect(threadMessages.join("\n")).toContain(text);

    // They stand back for the others in the queue first, and are in it again after six hours.
    expect(planProfilePipelineRun().selectedContactIds).toEqual([]);
    refuse = undefined;
    updatePlatformAccount(accountId, { status: "active" });
    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    expect((await runPipeline()).advice).toEqual([]);
    for (const [id, contactId] of Object.entries(contacts)) expectNamed(contactId, id);
  });

  it("asks X in every later run while the scheduler keeps running the picture sweep", async () => {
    connectX();
    const contacts = await importFollowers(["1001"]);
    refuse = () => json({ title: "Too Many Requests" }, 429);
    // The picture source of somebody else refuses, so the sweep has work every six hours.
    const other = createContact({ name: "Ada Byron" });
    createIdentity({ contactId: other.id, platform: "linkedin", platformUserId: "ada-byron", isActive: 1 });
    refusePictures = true;
    await runPipeline();
    ensureAvatarCacheSweepJob();

    for (let round = 2; round <= 5; round++) {
      // Somebody presses Run ten minutes after the six hours have ended, not in the same minute.
      expect(await passSecondsWithSweeps(AVATAR_THROTTLE_COOLDOWN_SECONDS + 600)).toBeGreaterThan(0);
      await runPipeline();
      expect(lookups).toHaveLength(round);
    }

    refuse = undefined;
    await passSecondsWithSweeps(AVATAR_THROTTLE_COOLDOWN_SECONDS + 600);
    await runPipeline();
    expectNamed(contacts["1001"], "1001");
  });

  it("does not let the picture sweep start or renew the wait for X", async () => {
    connectX();
    const contacts = await importFollowers(["1001"]);
    const contactId = contacts["1001"];
    // Its other picture source refuses too, so the sweep comes back to this contact every six hours.
    createIdentity({ contactId, platform: "linkedin", platformUserId: "ada-byron", isActive: 1 });
    refusePictures = true;
    const run = () => runPipeline({ filters: { needsPersona: false } });

    // The sweep comes before the first run. X has not been asked, so a run can ask at once.
    ensureAvatarCacheSweepJob();
    expect(await passSecondsWithSweeps(60)).toBe(1);
    refuse = () => json({ title: "Too Many Requests" }, 429);
    await run();
    expect(lookups).toHaveLength(1);

    for (let round = 2; round <= 4; round++) {
      expect(await passSecondsWithSweeps(AVATAR_THROTTLE_COOLDOWN_SECONDS + 600)).toBeGreaterThan(0);
      await run();
      expect(lookups).toHaveLength(round);
    }
    // Only the sweeps, and never a run in between, have asked the refusing picture source again.
    expect(pictureRequests).toHaveLength(8);
  });

  it("gives the others in the queue their places when X refused a large archive", async () => {
    connectX();
    const contacts = await importFollowers(Array.from({ length: 60 }, (_, index) => String(4000 + index)));
    refuse = () => json({ title: "Too Many Requests" }, 429);
    await runProfilePipelineUntilCaughtUp(template().id, { batchSize: 50, fetchImpl: network, env: RTX_ENV });
    expect(planProfilePipelineRun().selectedContactIds).toEqual([]);

    // Somebody with more on file, so with a higher score: last in the queue until now.
    const other = createContact({ name: "Ada Byron" });
    createIdentity({ contactId: other.id, platform: "linkedin", platformUserId: "ada-byron", isActive: 1 });
    setContactOrdering(other.id, getContactById(contacts["4000"])!.enrichmentScore + 1, Math.floor(Date.now() / 1000));
    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);

    const plan = planProfilePipelineRun();
    expect(plan).toMatchObject({ backlogTotal: 61, batchSize: 20 });
    expect(plan.selectedContactIds).toContain(other.id);
    expect(plan.selectedContactIds).toHaveLength(20);
    // The picture sweep can do nothing for those that wait for X, so it leaves them out.
    expect(planAvatarCacheSweep()).toEqual({ contactIds: [other.id], backlogTotal: 1 });
  }, 60_000);

  it("asks X for a refused archive in every run, also while 200 others are due", async () => {
    connectX();
    await importFollowers(Array.from({ length: 60 }, (_, index) => String(4000 + index)));
    refuse = () => json({ title: "Too Many Requests" }, 429);
    await runProfilePipelineUntilCaughtUp(template().id, { batchSize: 50, fetchImpl: network, env: RTX_ENV });
    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    const others = Array.from({ length: 200 }, (_, index) => {
      const contact = createContact({ name: `Colleague ${index}` });
      seedActiveIdentity(contact.id, { platform: "linkedin" });
      seedCachedAvatar(contact.id);
      return contact.id;
    });
    lookups = [];

    const asked: string[] = [];
    for (let run = 1; run <= 4; run++) {
      const { profiles } = await runPipeline();
      asked.push(...Object.keys(profiles).filter((id) => profiles[id].reason === "x_rate_limited"));
    }

    expect(lookups.map((ids) => ids.length)).toEqual([5, 5, 5, 5]);
    expect(new Set(lookups.flat()).size).toBe(20);
    expect(asked).toHaveLength(20);
    expect(others.filter((id) => getActivePersona(id))).toHaveLength(60);
  }, 60_000);

  it("gives contacts that wait for X their turn in a run that stops because no persona can be written", async () => {
    connectX();
    const waiting = Object.values(await importFollowers(["1001", "1002", "1003"]));
    refuse = () => json({ title: "Too Many Requests" }, 429);
    await runPipeline();
    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    for (let index = 0; index < 20; index++) {
      const contact = createContact({ name: `Colleague ${index}` });
      seedActiveIdentity(contact.id, { platform: "linkedin" });
      seedCachedAvatar(contact.id);
    }
    expect(planProfilePipelineRun().selectedContactIds).toEqual(expect.arrayContaining(waiting));
    hasPersonaAgent = false;

    const { result, pictures } = await runPipeline();

    expect(result.aborted).toBeGreaterThan(0);
    expect(Object.keys(pictures)).toEqual(expect.arrayContaining(waiting));
    // They were asked for at X, so they wait again like any other that X refused.
    expect(planProfilePipelineRun().selectedContactIds.filter((id) => waiting.includes(id))).toEqual([]);
  });

  it("asks X first about the contacts that have waited longest", async () => {
    connectX();
    const contactIds = Object.values(await importFollowers(Array.from({ length: 50 }, (_, index) => String(4000 + index))));
    refuse = () => json({ title: "Too Many Requests" }, 429);
    await runPipeline({ batchSize: 50 });
    contactIds.forEach((id, score) => setContactOrdering(id, score, 1000));

    const taken: string[][] = [];
    for (let run = 1; run <= 3; run++) {
      passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 60);
      taken.push(Object.keys((await runPipeline({ batchSize: 20 })).profiles));
    }

    expect(taken.map((ids) => ids.length)).toEqual([20, 20, 20]);
    expect(new Set(taken.slice(0, 2).flat()).size).toBe(40);
    expect(new Set(taken.flat()).size).toBe(50);
  }, 60_000);

  describe("the automatic next run, with 60 contacts that X refused and may be asked about again", () => {
    beforeEach(async () => {
      connectX();
      await importFollowers(Array.from({ length: 60 }, (_, index) => String(4000 + index)));
      refuse = () => json({ title: "Too Many Requests" }, 429);
      await runProfilePipelineUntilCaughtUp(template().id, { batchSize: 50, fetchImpl: network, env: RTX_ENV });
      // The runs until here had other work, so they queued one.
      db.delete(scheduledJobs).run();
      passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    }, 60_000);
    const isNextRunQueued = () => getPendingProfilePipelineDrainJobId(template().id) !== null;
    const createColleague = (index: number) => {
      const contact = createContact({ name: `Colleague ${index}` });
      seedCachedAvatar(contact.id);
      seedActiveIdentity(contact.id, { platform: "linkedin" });
      return contact.id;
    };

    it("does not start for them", async () => {
      const { result } = await runPipeline();
      expect(result).toMatchObject({ processed: 20, cleared: 20, remainingBacklog: 40 });
      expect(isNextRunQueued()).toBe(false);
    });

    it("starts for other work, as long as that gets done", async () => {
      Array.from({ length: 16 }, (_, index) => createColleague(index));
      await runPipeline();
      expect(isNextRunQueued()).toBe(true);
    });

    it("does not start when the other work is stuck and only they were asked about", async () => {
      // Gravatar never answers for this contact, so it stays due.
      refusePictures = true;
      const stuck = createContact({ name: "Ada Byron" });
      createIdentity({ contactId: stuck.id, platform: "gmail", platformUserId: "ada@example.com", isActive: 1 });
      createContactChannel({ contactId: stuck.id, channelType: "email", value: "ada@example.com", isPrimary: true, source: "test" });
      seedSharedPersona(stuck.id);

      const { result, pictures } = await runPipeline();

      expect(pictures[stuck.id]).toMatchObject({ status: "failed" });
      expect(result).toMatchObject({ processed: 20, cleared: 19 });
      expect(planProfilePipelineRun().selectedContactIds).toContain(stuck.id);
      expect(isNextRunQueued()).toBe(false);
    });
  });

  it("asks the other picture services once in 30 days while a merged contact waits for X", async () => {
    connectX();
    const contacts = await importFollowers(["1001"]);
    const contactId = contacts["1001"];
    createIdentity({ contactId, platform: "linkedin", platformUserId: "ada-byron", isActive: 1 });
    createContactChannel({ contactId, channelType: "email", value: "ada@example.com", isPrimary: true, source: "test" });
    refuse = () => json({ title: "Too Many Requests" }, 429);

    await runPipeline();
    const once = [...pictureRequests];
    expect(once.map((href) => new URL(href).hostname)).toEqual(["unavatar.io", "unavatar.io", "www.gravatar.com"]);
    ensureAvatarCacheSweepJob();

    // Four days of runs, each time the contact is due. X is asked every time, the others are not.
    for (let round = 2; round <= 16; round++) {
      await passSecondsWithSweeps(AVATAR_THROTTLE_COOLDOWN_SECONDS + 60);
      expect((await runPipeline()).pictures[contactId]).toMatchObject({ reason: "x_profile_pending" });
      expect(lookups).toHaveLength(round);
    }
    expect(pictureRequests).toEqual(once);

    // By hand, or after 30 days, they are asked again. Those days count from the last time they were asked.
    await runPipeline({ contactIds: [contactId] });
    expect(pictureRequests).toEqual([...once, ...once]);
    passSeconds(29 * DAY);
    await runPipeline();
    expect(pictureRequests).toHaveLength(2 * once.length);
    passSeconds(DAY + 60);
    await runPipeline();
    expect(pictureRequests).toHaveLength(3 * once.length);
  }, 60_000);

  it.each([
    "https://unavatar.io/linkedin/ada-byron",
    "https://www.gravatar.com/avatar/0123456789abcdef0123456789abcdef?d=404",
  ])("lets %s rest too when an account holds it as its picture", async (avatarUrl) => {
    connectX();
    const contacts = await importFollowers(["1001"]);
    const contactId = contacts["1001"];
    createIdentity({ contactId, platform: "linkedin", platformUserId: "ada-byron", avatarUrl, isActive: 1 });
    refuse = () => json({ title: "Too Many Requests" }, 429);

    await runPipeline();
    expect(pictureRequests).toEqual([avatarUrl]);
    for (let round = 2; round <= 4; round++) {
      passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 60);
      expect((await runPipeline()).pictures[contactId]).toMatchObject({ reason: "x_profile_pending" });
      expect(lookups).toHaveLength(round);
    }
    expect(pictureRequests).toEqual([avatarUrl]);

    await runPipeline({ contactIds: [contactId] });
    expect(pictureRequests).toEqual([avatarUrl, avatarUrl]);
  });

  it("comes back for the picture when X answers later and its picture server refuses then", async () => {
    connectX();
    const contacts = await importFollowers(["1001"]);
    const contactId = contacts["1001"];
    refuse = () => json({ title: "Too Many Requests" }, 429);
    await runPipeline();

    refuse = undefined;
    xPictureRefusal = 503;
    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    expect((await runPipeline()).pictures[contactId]).toMatchObject({ status: "failed" });
    expect(getContactById(contactId)!.name).toBe("Person 1001");

    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    expect(planProfilePipelineRun().selectedContactIds).toEqual([contactId]);
    expect(planAvatarCacheSweep().contactIds).toEqual([contactId]);
    xPictureRefusal = 0;
    await runPipeline();
    expectNamed(contactId, "1001");
  });

  it("comes back for a picture it leaves out because X's picture server limits it for another contact", async () => {
    connectX();
    const contactIds = Object.values(await importFollowers(["1001", "1002"]));
    refuse = () => json({ title: "Too Many Requests" }, 429);
    await runPipeline();

    refuse = undefined;
    xPictureRefusal = 429;
    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    const { pictures } = await runPipeline();
    expect(contactIds.map((id) => pictures[id].status).sort()).toEqual(["failed", "skipped"]);

    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    expect(planProfilePipelineRun().selectedContactIds.sort()).toEqual([...contactIds].sort());
  });

  it.each([503, 429])("gives contacts six hours when X answers without a picture and Gravatar says %i", async (status) => {
    connectX();
    const contactIds = Object.values(await importFollowers(["1001", "1002"]));
    for (const [index, contactId] of contactIds.entries()) {
      createContactChannel({
        contactId, channelType: "email", value: `ada${index}@example.com`, isPrimary: true, source: "test",
      });
    }
    refuse = () => json({ title: "Too Many Requests" }, 429);
    await runPipeline();

    refuse = () => json({ data: ["1001", "1002"].map((id) => ({ id, name: `Person ${id}`, username: `person${id}` })) });
    pictureAnswers["www.gravatar.com"] = status;
    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    const { pictures } = await runPipeline();
    expect(contactIds.map((id) => pictures[id].status)).toContain("failed");
    expect(planProfilePipelineRun().selectedContactIds).toEqual([]);

    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    expect(planProfilePipelineRun().selectedContactIds.sort()).toEqual([...contactIds].sort());
    expect(planAvatarCacheSweep().contactIds.sort()).toEqual([...contactIds].sort());
  });

  it("looks the contacts up in a later run when X was down", async () => {
    connectX();
    const contacts = await importFollowers(["1001"]);
    refuse = () => json({ detail: "Over capacity" }, 503);

    const failed = await runPipeline();

    expect(failed.profiles[contacts["1001"]]).toMatchObject({ status: "failed", reason: "Over capacity" });
    expect(failed.pictures[contacts["1001"]]).toMatchObject({ reason: "x_profile_pending" });
    refuse = undefined;
    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    await runPipeline();
    expectNamed(contacts["1001"], "1001");
  });

  it("without a connected X account, says to connect X when the profiles can't be read, and finds them after that", async () => {
    vi.mocked(createAnonHandleResolver).mockResolvedValue({
      resolve: async () => ({ status: "login_wall" }),
      fetchProfile: async () => ({ status: "login_wall" }),
      capturePage: async () => ({ status: "login_wall" }),
      dispose: async () => undefined,
    });
    const contacts = await importFollowers(["1001", "1002"]);

    const run = await runPipeline();

    expect(lookups).toEqual([]);
    for (const [id, contactId] of Object.entries(contacts)) {
      expectOnlyNumber(contactId, id);
      expect(run.profiles[contactId]).toMatchObject({ status: "skipped", reason: "x_web_login_wall" });
    }
    expect(run.advice[0]).toBe(
      "X is not connected, and some profiles could not be read without an account. Connect X to look them up.",
    );

    // Connecting X fills the row that the archive import made for the tweets.
    const placeholder = db.select().from(platformAccounts).get()!;
    updatePlatformAccount(placeholder.id, {
      status: "active",
      credentialsEncrypted: encrypt(JSON.stringify({
        accessToken: "token", refreshToken: "refresh",
        expiresAt: Math.floor(Date.now() / 1000) + 365 * DAY,
      })),
    });
    passSeconds(AVATAR_THROTTLE_COOLDOWN_SECONDS + 2);
    await runPipeline();
    for (const [id, contactId] of Object.entries(contacts)) expectNamed(contactId, id);
  });
});
