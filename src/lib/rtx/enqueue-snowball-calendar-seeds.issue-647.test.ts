import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { connectCalendarTasks } from "./calendar-connection";
import { enqueueSnowballCalendarSeeds } from "./enqueue-snowball-calendar-seeds";
import { readSnowballSeedScoutConfig, buildSnowballSeedScoutTemplateConfig } from "@/lib/workflows/snowball-seed-scout";
import { retainedCalendarIntent } from "@/lib/db/queries/snowball-calendar-submissions";
import { resetCoreTables } from "@/test/db";
import { db } from "@/lib/db/client";
import { snowballCalendarSubmissions } from "@/lib/db/schema";

// #647: RealTimeX answers 400 CALENDAR_SUBMISSION_INVALID when the proposal
// body breaks its template contract (producerTemplate.js invalid()). That
// verdict depends only on the body, so resending the same body can never pass.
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
const config = () => ({ ...readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig()), templateId: "actual-scout-template", platforms: ["x"] as Array<"x" | "linkedin"> });
const seed = { url: "https://x.com/acme/status/647", platform: "x" };
const urlHash = createHash("sha256").update(seed.url).digest("hex");
const invalid = { ok: false, status: 400, json: async () => ({ success: false, code: "CALENDAR_SUBMISSION_INVALID", error: "The Calendar submission does not match the supported template contract.", retryable: false }) };
const notFound = { ok: false, status: 404, json: async () => ({ success: false, code: "CALENDAR_SUBMISSION_NOT_FOUND" }) };
const accepted = (id: string) => ({ ok: true, json: async () => ({ eventUuid: id, admissionState: "pending_review", templateDigest: `sha256:${"a".repeat(64)}` }) });
const posts = (fetchImpl: ReturnType<typeof vi.fn>) => fetchImpl.mock.calls.filter(([, options]) => options?.method === "POST");
const rows = () => db.select().from(snowballCalendarSubmissions).where(eq(snowballCalendarSubmissions.urlHash, urlHash)).all();

/** POST answers `post`; the status read answers `lookup`. */
function host(post: () => unknown, lookup: () => unknown = () => notFound) {
  return vi.fn().mockImplementation(async (_url: string, options: { method?: string }) => {
    if (options?.method === "GET") return lookup();
    return post();
  });
}

beforeEach(async () => {
  resetCoreTables();
  await connectCalendarTasks(env, vi.fn().mockResolvedValue({ ok: true, json: async () => ({ producerId: "host-producer", installationRef: "host-installation" }) }));
});

describe("#647 a final Calendar rejection is recorded and its body is not sent again", () => {
  it("records 400 CALENDAR_SUBMISSION_INVALID after a missing-key status read, and the next offer sends nothing", async () => {
    const first = host(() => invalid);
    const result = await enqueueSnowballCalendarSeeds([seed], config(), env, first);
    expect(result).toMatchObject({ success: true, failed: [{ url: seed.url, status: 400, code: "CALENDAR_SUBMISSION_INVALID" }] });
    const [row] = rows();
    expect(row).toMatchObject({ rejectionCode: "CALENDAR_SUBMISSION_INVALID", acceptedAt: null, calendarEventUuid: null });
    expect(row.rejectedAt).toEqual(expect.any(Number));
    // The status read is the same host, endpoint family and credential as the #554 path.
    const lookup = first.mock.calls.find(([, options]) => options?.method === "GET");
    expect(String(lookup?.[0])).toBe(`http://127.0.0.1:3101/api/calendar-agent-submissions/${row.requestKey}`);
    expect(lookup?.[1]).toMatchObject({ redirect: "error", headers: { authorization: "RealtimeX-Local-App synthetic-deployment-only" } });

    const next = host(() => invalid);
    const again = await enqueueSnowballCalendarSeeds([seed], config(), env, next);
    expect(posts(next)).toHaveLength(0);
    expect(again).toMatchObject({ success: true, queued: [], failed: [{ url: seed.url, code: "CALENDAR_SUBMISSION_REJECTED", rejection: { code: "CALENDAR_SUBMISSION_INVALID" } }] });
    expect(rows()).toHaveLength(1);
  });

  it("keeps the intent unresolved and resends it when the status read finds the key", async () => {
    const first = host(() => invalid, () => accepted("existing"));
    await enqueueSnowballCalendarSeeds([seed], config(), env, first);
    const [row] = rows();
    expect(row).toMatchObject({ rejectedAt: null, rejectionCode: null });
    const next = host(() => invalid, () => accepted("existing"));
    await enqueueSnowballCalendarSeeds([seed], config(), env, next);
    expect(posts(next).map(([, options]) => options.body)).toEqual([row.intentJson]);
  });

  it.each([
    ["lookup throws", () => { throw new Error("lookup failed"); }],
    ["lookup 404 without its code", () => ({ ok: false, status: 404, json: async () => ({}) })],
    ["lookup 401", () => ({ ok: false, status: 401, json: async () => ({ code: "CALENDAR_CREDENTIAL_INVALID" }) })],
  ])("keeps the intent unresolved when the status read is inconclusive (%s)", async (_name, lookup) => {
    await enqueueSnowballCalendarSeeds([seed], config(), env, host(() => invalid, lookup));
    expect(retainedCalendarIntent(urlHash)).toMatchObject({ rejectedAt: null, rejectionCode: null });
  });

  it.each([
    [401, "CALENDAR_CREDENTIAL_INVALID"],
    [401, "CALENDAR_SUBMISSION_CREDENTIAL_REQUIRED"],
    [403, "CALENDAR_CREDENTIAL_CONFLICT"],
    [403, "CALENDAR_PRODUCER_UNAVAILABLE"],
    [409, "CALENDAR_SUBMISSION_CONFLICT"],
    [429, "CALENDAR_PRODUCER_LIMIT"],
    [503, "CALENDAR_CREDENTIAL_PENDING"],
    [503, "CALENDAR_PRODUCER_UNAVAILABLE"],
    [413, undefined],
    [400, undefined],
  ])("a %i %s refusal stays unresolved and the same stored body is sent on the next offer", async (status, code) => {
    const refusal = { ok: false, status, json: async () => (code ? { success: false, code } : {}) };
    const first = host(() => refusal);
    await enqueueSnowballCalendarSeeds([seed], config(), env, first);
    // No status read is made for a refusal that is not final.
    expect(first.mock.calls.some(([, options]) => options?.method === "GET")).toBe(false);
    const [row] = rows();
    expect(row).toMatchObject({ rejectedAt: null, rejectionCode: null });
    const next = host(() => refusal);
    await enqueueSnowballCalendarSeeds([seed], config(), env, next);
    expect(posts(next).map(([, options]) => options.body)).toEqual([row.intentJson]);
    expect(rows()).toHaveLength(1);
  });

  it("a transport error keeps the claim and the intent unresolved", async () => {
    const result = await enqueueSnowballCalendarSeeds([seed], config(), env, host(() => { throw new Error("fetch failed"); }));
    expect(result).toMatchObject({ success: true, failed: [{ url: seed.url }] });
    expect(retainedCalendarIntent(urlHash)).toMatchObject({ rejectedAt: null, rejectionCode: null });
    const next = host(() => accepted("later"));
    const again = await enqueueSnowballCalendarSeeds([seed], config(), env, next);
    // The live claim still holds the seed, so the next offer dedupes it.
    expect(posts(next)).toHaveLength(0);
    expect(again).toMatchObject({ success: true, deduped: [seed.url] });
  });

  it("sends a new proposal under a new key once the Scout's proposal for that post changes", async () => {
    await enqueueSnowballCalendarSeeds([seed], config(), env, host(() => invalid));
    const [rejected] = rows();
    const next = host(() => accepted("changed"));
    const result = await enqueueSnowballCalendarSeeds([seed], { ...config(), snowballFocus: "A changed focus" }, env, next);
    expect(result).toMatchObject({ success: true, queued: [{ url: seed.url, calendarEventUuid: "changed" }] });
    const [[, options]] = posts(next);
    const body = JSON.parse(String(options.body));
    expect(body.requestKey).not.toBe(rejected.requestKey);
    expect(body.template.definition.workflowRunConfig.focus).toBe("A changed focus");
    expect(rows()).toHaveLength(2);
  });

  it("a rejection for one post does not block another post", async () => {
    await enqueueSnowballCalendarSeeds([seed], config(), env, host(() => invalid));
    const other = { url: "https://x.com/acme/status/648", platform: "x" };
    const next = host(() => accepted("other"));
    const result = await enqueueSnowballCalendarSeeds([other], config(), env, next);
    expect(result).toMatchObject({ success: true, queued: [{ url: other.url }] });
  });
});
