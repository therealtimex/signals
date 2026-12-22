import { beforeEach, expect, it, vi } from "vitest";
import { connectCalendarTasks } from "./calendar-connection";
import { enqueueSnowballCalendarSeeds } from "./enqueue-snowball-calendar-seeds";
import { readSnowballSeedScoutConfig, buildSnowballSeedScoutTemplateConfig } from "@/lib/workflows/snowball-seed-scout";
import { reserveCalendarDeployment, reserveCalendarIntent, acceptCalendarIntent, retainedCalendarIntent } from "@/lib/db/queries/snowball-calendar-submissions";
import { resetCoreTables } from "@/test/db";
import { db } from "@/lib/db/client";
import { snowballCalendarSubmissions, snowballCalendarDeployments, snowballCalendarDeploymentTemplates } from "@/lib/db/schema";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";

vi.mock("./cli-provisioning", () => ({
  NETWORK_SNOWBALL_DISPATCH_THREAD_SLUG: "network-snowball",
  resolveSignalsRtxWorkspaceSlug: vi.fn(async () => "signals-workspace"),
  resolveNetworkSnowballDispatchThread: vi.fn(async () => "snowball-thread"),
}));

// #756: the Scout reads an X post before it proposes it. In these tests every X post is readable.
vi.mock("@/lib/workflows/snowball-sources/public-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workflows/snowball-sources/public-fetch")>()),
  fetchPublicSnowballSource: (await import("@/test/x-post-pages")).readableXPostTransport,
}));
const env = { REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "synthetic-deployment-only", REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101" };
const config = () => ({ ...readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig()), templateId: "actual-scout-template" });
const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const response = (id: string, templateDigest = digest("a")) => ({ ok: true, json: async () => ({ eventUuid: id, admissionState: "pending_review", templateDigest }) });
beforeEach(async () => {
  resetCoreTables();
  await connectCalendarTasks(env, vi.fn().mockResolvedValue({ ok: true, json: async () => ({ producerId: "host-producer", installationRef: "host-installation" }) }));
});

it("uses one stable deployment template for X, LinkedIn and their supported aliases", async () => {
  const fetchImpl = vi.fn().mockResolvedValue(response("receipt"));
  const result = await enqueueSnowballCalendarSeeds([
    { url: "https://www.x.com/acme/status/1", platform: "x" },
    { url: "https://twitter.com/acme/status/2", platform: "x" },
    { url: "https://www.linkedin.com/posts/acme-3", platform: "linkedin" },
    { url: "https://lnkd.in/p/4", platform: "linkedin" },
  ], config(), env, fetchImpl);
  // Assert the success shape first, so a failure shows the returned error.
  expect(result).toMatchObject({ success: true, queued: expect.any(Array) });
  expect(result.success && result.queued).toHaveLength(4);
  const bodies = fetchImpl.mock.calls.map(([, options]) => JSON.parse(String(options.body)));
  expect(new Set(bodies.map((body) => JSON.stringify(body.template)))).toHaveProperty("size", 1);
  expect(bodies[0].template.definition.dataSchema.properties).toMatchObject({
    platform: { enum: ["linkedin", "x"] }, seedValue: { hosts: ["linkedin.com", "lnkd.in", "twitter.com", "x.com"] },
  });
  // X links are read before they are sent (#756), so the LinkedIn ones may go first.
  expect(bodies.map((body) => body.data.platform).sort()).toEqual(["linkedin", "linkedin", "x", "x"]);
});

it("rejects unsupported hosts, mismatched platform and unconfigured platforms without sending or reserving", async () => {
  const fetchImpl = vi.fn();
  const result = await enqueueSnowballCalendarSeeds([
    { url: "https://outside.invalid/post", platform: "x" },
    { url: "https://x.com/acme/status/1", platform: "linkedin" },
    { url: "https://facebook.com/acme/posts/123", platform: "facebook" },
  ], config(), env, fetchImpl);
  expect(result.success && result.failed).toHaveLength(3);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(db.select().from(snowballCalendarSubmissions).all()).toHaveLength(0);
});

it("freezes a host-confirmed predecessor for a configuration transition, not each seed or platform order", async () => {
  const onlyX = { ...config(), platforms: ["x"] as Array<"x" | "linkedin"> };
  const first = vi.fn().mockResolvedValue(response("old", digest("a")));
  await enqueueSnowballCalendarSeeds([{ url: "https://x.com/acme/status/1", platform: "x" }], onlyX, env, first);
  const next = vi.fn().mockResolvedValue(response("new", digest("b")));
  await enqueueSnowballCalendarSeeds([{ url: "https://lnkd.in/p/2", platform: "linkedin" }], config(), env, next);
  const nextBody = JSON.parse(String(next.mock.calls[0][1].body));
  expect(nextBody.predecessorTemplateDigest).toBe(digest("a"));
  const reordered = vi.fn().mockResolvedValue(response("same", digest("b")));
  await enqueueSnowballCalendarSeeds([{ url: "https://x.com/acme/status/3", platform: "x" }], { ...config(), platforms: ["x", "linkedin"] }, env, reordered);
  const body = JSON.parse(String(reordered.mock.calls[0][1].body));
  expect(body.template).toEqual(nextBody.template);
  expect(body.predecessorTemplateDigest).toBe(digest("a"));
  expect(db.select().from(snowballCalendarDeployments).all()).toHaveLength(1);
});

it("a delayed old deployment receipt never moves the current confirmed pointer", () => {
  const a = reserveCalendarDeployment("deployment", "config-a");
  const old = reserveCalendarIntent("url-a", { dueAt: "2026-12-05T00:00:00Z" }, a);
  const b = reserveCalendarDeployment("deployment", "config-b");
  const current = reserveCalendarIntent("url-b", { dueAt: "2026-12-05T00:00:00Z" }, b);
  acceptCalendarIntent(current.requestKey, "event-b", "pending_review", digest("b"));
  acceptCalendarIntent(old.requestKey, "event-a", "pending_review", digest("a"));
  expect(reserveCalendarDeployment("deployment", "config-c").predecessorTemplateDigest).toBe(digest("b"));
});

it("a new host installation cannot inherit another installation's predecessor", async () => {
  const first = vi.fn().mockResolvedValue(response("old"));
  await enqueueSnowballCalendarSeeds([{ url: "https://x.com/acme/status/1", platform: "x" }], config(), env, first);
  await connectCalendarTasks(env, vi.fn().mockResolvedValue({ ok: true, json: async () => ({ producerId: "new-host-producer", installationRef: "new-host-installation" }) }));
  const next = vi.fn().mockResolvedValue(response("new", digest("b")));
  await enqueueSnowballCalendarSeeds([{ url: "https://x.com/acme/status/2", platform: "x" }], { ...config(), snowballFocus: "Changed scope" }, env, next);
  expect(JSON.parse(String(next.mock.calls[0][1].body))).not.toHaveProperty("predecessorTemplateDigest");
});

it("a cold route learns host identity before journaling, without relying on instrumentation module state", async () => {
  await connectCalendarTasks(env, vi.fn().mockResolvedValue({ ok: true }));
  const fetchImpl = vi.fn().mockImplementation(async (url: string) => String(url).endsWith("/connect")
    ? { ok: true, json: async () => ({ producerId: "host-producer", installationRef: "host-installation" }) }
    : response("cold-route", digest("a")));
  await enqueueSnowballCalendarSeeds([{ url: "https://x.com/acme/status/1", platform: "x" }], config(), env, fetchImpl);
  expect(String(fetchImpl.mock.calls[0][0]).endsWith("/api/calendar-agent-submissions/connect")).toBe(true);
  expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: "error", headers: { authorization: "RealtimeX-Local-App synthetic-deployment-only" } });
  expect(db.select().from(snowballCalendarDeployments).all()).toHaveLength(1);
  const next = vi.fn().mockResolvedValue(response("transition", digest("b")));
  await enqueueSnowballCalendarSeeds([{ url: "https://x.com/acme/status/2", platform: "x" }], { ...config(), platforms: ["x"] }, env, next);
  expect(JSON.parse(String(next.mock.calls[0][1].body)).predecessorTemplateDigest).toBe(digest("a"));
});

it("a confirmed A → unconfirmed B → A rollback omits self lineage and preserves the unresolved B body", async () => {
  const onlyX = { ...config(), platforms: ["x"] as Array<"x" | "linkedin"> };
  const first = vi.fn().mockResolvedValue(response("a", digest("a")));
  await enqueueSnowballCalendarSeeds([{ url: "https://x.com/acme/status/11", platform: "x" }], onlyX, env, first);
  const uncertain = vi.fn().mockRejectedValue(new Error("lost B response"));
  await enqueueSnowballCalendarSeeds([{ url: "https://linkedin.com/posts/acme-12", platform: "linkedin" }], config(), env, uncertain);
  const frozenB = db.select().from(snowballCalendarSubmissions).all().find((row) => !row.acceptedAt)!;
  const rollback = vi.fn().mockResolvedValue(response("a-again", digest("a")));
  const result = await enqueueSnowballCalendarSeeds([{ url: "https://x.com/acme/status/13", platform: "x" }], onlyX, env, rollback);
  expect(result.success && result.queued).toHaveLength(1);
  expect(JSON.parse(String(rollback.mock.calls[0][1].body))).not.toHaveProperty("predecessorTemplateDigest");
  expect(db.select().from(snowballCalendarSubmissions).where(eq(snowballCalendarSubmissions.requestKey, frozenB.requestKey)).get()).toMatchObject({
    intentJson: frozenB.intentJson, requestKey: frozenB.requestKey, acceptedAt: null, rejectedAt: null,
  });
  acceptCalendarIntent(frozenB.requestKey, "late-b", "pending_review", digest("b"));
  expect(reserveCalendarDeployment(frozenB.deploymentKey!, "next-config").predecessorTemplateDigest).toBe(digest("a"));
});

it("accepted legacy intents recover configuration history without changing frozen requests", () => {
  const definition = { instructions: "Known A" };
  const configuration = createHash("sha256").update(JSON.stringify(definition)).digest("hex");
  const a = reserveCalendarDeployment("legacy-deployment", configuration);
  const intent = reserveCalendarIntent("legacy-a", { template: { definition }, dueAt: "original-time" }, a);
  acceptCalendarIntent(intent.requestKey, "accepted-a", "pending_review", digest("a"));
  db.delete(snowballCalendarDeploymentTemplates).run();
  db.update(snowballCalendarSubmissions).set({ deploymentConfigurationDigest: null }).run();
  reserveCalendarDeployment("legacy-deployment", "unconfirmed-b");
  const rollback = reserveCalendarDeployment("legacy-deployment", configuration);
  expect(rollback.predecessorTemplateDigest).toBeNull();
  expect(db.select().from(snowballCalendarSubmissions).get()).toMatchObject({ requestKey: intent.requestKey, intentJson: intent.intentJson });
});

async function frozenSelfPredecessor() {
  const onlyX = { ...config(), platforms: ["x"] as Array<"x" | "linkedin"> };
  const first = vi.fn().mockResolvedValue(response("a", digest("a")));
  await enqueueSnowballCalendarSeeds([{ url: "https://x.com/acme/status/21", platform: "x" }], onlyX, env, first);
  const deployment = db.select().from(snowballCalendarDeployments).get()!;
  const seed = { url: "https://x.com/acme/status/22", platform: "x" };
  const hash = createHash("sha256").update(seed.url).digest("hex");
  const original = JSON.parse(String(first.mock.calls[0][1].body));
  // Same producer as the first send: reuse its stored producer binding.
  const producerBinding = db.select().from(snowballCalendarSubmissions).get()!.producerBinding;
  const intent = reserveCalendarIntent(hash, { ...original, data: { seedValue: seed.url, platform: "x" }, predecessorTemplateDigest: digest("a") }, deployment, producerBinding);
  return { onlyX, seed, hash, intent };
}

it("a typed rejection plus same-producer missing-key lookup retires only that rejected intent and permits a fresh request", async () => {
  const { onlyX, seed, hash, intent } = await frozenSelfPredecessor();
  const rejected = vi.fn().mockImplementation(async (_url, options) => options.method === "GET"
    ? { ok: false, status: 404, json: async () => ({ code: "CALENDAR_SUBMISSION_NOT_FOUND" }) }
    : { ok: false, status: 400, json: async () => ({ code: "CALENDAR_PREDECESSOR_INVALID" }) });
  await enqueueSnowballCalendarSeeds([seed], onlyX, env, rejected);
  expect(rejected.mock.calls[0][1].body).toBe(intent.intentJson);
  expect(rejected.mock.calls[1][1]).toMatchObject({ method: "GET", redirect: "error", headers: { authorization: "RealtimeX-Local-App synthetic-deployment-only" } });
  expect(retainedCalendarIntent(hash)).toBeNull();
  expect(db.select().from(snowballCalendarSubmissions).where(eq(snowballCalendarSubmissions.requestKey, intent.requestKey)).get()).toMatchObject({
    intentJson: intent.intentJson, rejectionCode: "CALENDAR_PREDECESSOR_INVALID", acceptedAt: null,
  });
  const accepted = vi.fn().mockResolvedValue(response("new-a", digest("a")));
  const next = await enqueueSnowballCalendarSeeds([seed], onlyX, env, accepted);
  expect(next.success && next.queued).toHaveLength(1);
  const body = JSON.parse(String(accepted.mock.calls[0][1].body));
  expect(body.requestKey).not.toBe(intent.requestKey);
  expect(body).not.toHaveProperty("predecessorTemplateDigest");
});

it.each(["unavailable", "untyped404", "present"])("retains the frozen intent when rejection lookup is %s", async (kind) => {
  const { onlyX, seed, hash, intent } = await frozenSelfPredecessor();
  const rejected = vi.fn().mockImplementation(async (_url, options) => {
    if (options.method !== "GET") return { ok: false, status: 400, json: async () => ({ code: "CALENDAR_PREDECESSOR_INVALID" }) };
    if (kind === "unavailable") throw new Error("lookup failed");
    return kind === "present" ? response("existing") : { ok: false, status: 404, json: async () => ({}) };
  });
  await enqueueSnowballCalendarSeeds([seed], onlyX, env, rejected);
  expect(retainedCalendarIntent(hash)).toMatchObject({ requestKey: intent.requestKey, intentJson: intent.intentJson, rejectedAt: null });
});

it("an invalid predecessor under another installation never retires the original producer's unresolved intent", async () => {
  const { onlyX, seed, hash, intent } = await frozenSelfPredecessor();
  await connectCalendarTasks(env, vi.fn().mockResolvedValue({ ok: true, json: async () => ({ producerId: "different", installationRef: "different" }) }));
  const rejected = vi.fn().mockResolvedValue({ ok: false, status: 400, json: async () => ({ code: "CALENDAR_PREDECESSOR_INVALID" }) });
  const result = await enqueueSnowballCalendarSeeds([seed], onlyX, env, rejected);
  // The other installation may not resend the original producer's unresolved intent at all.
  expect(rejected).not.toHaveBeenCalled();
  expect(result).toMatchObject({ success: true, failed: [{ code: "CALENDAR_PRODUCER_CHANGED" }] });
  expect(retainedCalendarIntent(hash)).toMatchObject({ requestKey: intent.requestKey, intentJson: intent.intentJson, rejectedAt: null });
});
