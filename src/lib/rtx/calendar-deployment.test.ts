import { beforeEach, expect, it, vi } from "vitest";
import { connectCalendarTasks } from "./calendar-connection";
import { enqueueSnowballCalendarSeeds } from "./enqueue-snowball-calendar-seeds";
import { readSnowballSeedScoutConfig, buildSnowballSeedScoutTemplateConfig } from "@/lib/workflows/snowball-seed-scout";
import { reserveCalendarDeployment, reserveCalendarIntent, acceptCalendarIntent } from "@/lib/db/queries/snowball-calendar-submissions";
import { resetCoreTables } from "@/test/db";
import { db } from "@/lib/db/client";
import { snowballCalendarSubmissions, snowballCalendarDeployments } from "@/lib/db/schema";

vi.mock("./cli-provisioning", () => ({
  NETWORK_SNOWBALL_DISPATCH_THREAD_SLUG: "network-snowball",
  resolveSignalsRtxWorkspaceSlug: vi.fn(async () => "signals-workspace"),
  resolveNetworkSnowballDispatchThread: vi.fn(async () => "snowball-thread"),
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
  expect(result.success && result.queued).toHaveLength(4);
  const bodies = fetchImpl.mock.calls.map(([, options]) => JSON.parse(String(options.body)));
  expect(new Set(bodies.map((body) => JSON.stringify(body.template)))).toHaveProperty("size", 1);
  expect(bodies[0].template.definition.dataSchema.properties).toMatchObject({
    platform: { enum: ["linkedin", "x"] }, seedValue: { hosts: ["linkedin.com", "lnkd.in", "twitter.com", "x.com"] },
  });
  expect(bodies.map((body) => body.data.platform)).toEqual(["x", "x", "linkedin", "linkedin"]);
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
