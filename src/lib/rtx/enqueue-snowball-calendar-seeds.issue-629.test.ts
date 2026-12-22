import { beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueSnowballCalendarSeeds } from "@/lib/rtx/enqueue-snowball-calendar-seeds";
import { resetCoreTables } from "@/test/db";
import { db } from "@/lib/db/client";
import { snowballCalendarSubmissions, snowballSeedLedger } from "@/lib/db/schema";
import { connectCalendarTasks } from "@/lib/rtx/calendar-connection";
import { buildSnowballSeedScoutTemplateConfig, readSnowballSeedScoutConfig } from "@/lib/workflows/snowball-seed-scout";

vi.mock("@/lib/rtx/cli-provisioning", () => ({
  NETWORK_SNOWBALL_DISPATCH_THREAD_SLUG: "network-snowball",
  resolveSignalsRtxWorkspaceSlug: vi.fn(async () => "signals"),
  resolveNetworkSnowballDispatchThread: vi.fn(async () => "network-snowball"),
}));

// #756: the Scout reads an X post before it proposes it. In these tests every X post is readable.
vi.mock("@/lib/workflows/snowball-sources/public-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workflows/snowball-sources/public-fetch")>()),
  fetchPublicSnowballSource: (await import("@/test/x-post-pages")).readableXPostTransport,
}));

// #629: RealTimeX 1.2.312 refuses the human-only schedule route for a Local App
// (HTTP 502, confirmed sign-in required), so the Scout harvested seeds and queued
// none. A seed must go to the verified agent-submission route, authenticated
// with the Local App's own launch credential.
describe("#629 Scout seeds use the verified Calendar submission route", () => {
  beforeEach(() => resetCoreTables());

  it("posts a seed to /api/calendar-agent-submissions with the Local App credential", async () => {
    const fetchImpl = vi.fn().mockImplementation(async (url: string) => String(url).endsWith("/connect")
      ? new Response(JSON.stringify({ producerId: "producer-629", installationRef: "installation-629" }))
      : new Response(
        JSON.stringify({ eventUuid: "evt-629", admissionState: "pending_review", taskUuid: null, success: true, event: { uuid: "evt-629" } }),
        { status: 200 },
      ));
    const env = {
      REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "launch-token-629",
      REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101",
      RTX_API_BASE_URL: "http://127.0.0.1:3101",
      RTX_PORT: "3010",
      SIGNALS_RTX_WORKSPACE_SLUG: "signals",
    };
    const config = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const result = await enqueueSnowballCalendarSeeds(
      [{ url: "https://x.com/XBusiness/status/2109776802096861309", platform: "x" }],
      config, env, fetchImpl as unknown as typeof fetch,
    );

    const posts = fetchImpl.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    const submissions = posts.filter(([url]) => !String(url).endsWith("/connect"));
    expect(submissions).toHaveLength(1);
    const [url, init] = submissions[0] as [string, RequestInit];
    expect(String(url)).toBe("http://127.0.0.1:3101/api/calendar-agent-submissions");
    expect(new Headers(init.headers).get("authorization")).toBe("RealtimeX-Local-App launch-token-629");
    expect(result).toMatchObject({ success: true, queued: [{ calendarEventUuid: "evt-629" }], failed: [] });
  });
});

// Host idempotency is per (owner, producer, requestKey): an unresolved intent
// may only be resent by the producer and installation that first sent it.
describe("#629 an unresolved Calendar intent stays bound to its producer", () => {
  beforeEach(() => resetCoreTables());

  const base = { REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101", SIGNALS_RTX_WORKSPACE_SLUG: "signals" };
  const seeds = [{ url: "https://x.com/acme/status/629", platform: "x" }];
  const deployed = () => ({ ...readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig()), templateId: "scout-template" });
  const connect = (token: string, producerId: string, installationRef: string) => connectCalendarTasks(
    { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: token },
    vi.fn().mockResolvedValue(new Response(JSON.stringify({ producerId, installationRef }))),
  );
  const receipt = () => vi.fn().mockResolvedValue(new Response(
    JSON.stringify({ eventUuid: "evt-retry", admissionState: "pending_review", templateDigest: `sha256:${"a".repeat(64)}` }), { status: 201 }));

  async function loseFirstResponse(token: string) {
    let body = "";
    const lost = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      body = String(init.body);
      throw new Error("response lost after the host committed");
    });
    await enqueueSnowballCalendarSeeds(seeds, deployed(), { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: token }, lost as unknown as typeof fetch);
    expect(lost).toHaveBeenCalledOnce();
    return body;
  }

  it("refuses to resend it through a different producer or installation", async () => {
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await connect("launch-a", "producer-a", "installation-a");
      await loseFirstResponse("launch-a");
      clock.mockReturnValue(now + 21 * 60_000);
      await connect("launch-b", "producer-b", "installation-b");
      const other = receipt();
      const result = await enqueueSnowballCalendarSeeds(seeds, deployed(), { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "launch-b" }, other as unknown as typeof fetch);
      expect(other).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: true, queued: [], failed: [{ code: "CALENDAR_PRODUCER_CHANGED" }] });
      const rows = db.select().from(snowballCalendarSubmissions).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ acceptedAt: null, calendarEventUuid: null });
    } finally { clock.mockRestore(); }
  });

  it("resends the same request after a credential rotation under the same producer", async () => {
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await connect("launch-a", "producer-a", "installation-a");
      const original = await loseFirstResponse("launch-a");
      clock.mockReturnValue(now + 21 * 60_000);
      await connect("launch-a2", "producer-a", "installation-a");
      const same = receipt();
      const result = await enqueueSnowballCalendarSeeds(seeds, deployed(), { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "launch-a2" }, same as unknown as typeof fetch);
      expect(same).toHaveBeenCalledOnce();
      const [, init] = same.mock.calls[0] as [string, RequestInit];
      expect(init.body).toBe(original);
      expect(new Headers(init.headers).get("authorization")).toBe("RealtimeX-Local-App launch-a2");
      expect(result).toMatchObject({ success: true, queued: [{ calendarEventUuid: "evt-retry" }], failed: [] });
    } finally { clock.mockRestore(); }
  });

  it("fails closed when the current producer cannot be confirmed", async () => {
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await connect("launch-a", "producer-a", "installation-a");
      await loseFirstResponse("launch-a");
      clock.mockReturnValue(now + 21 * 60_000);
      // An undeployed Scout call must still confirm its producer before it sends.
      const unconfirmed = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "unavailable" }), { status: 401 }));
      const result = await enqueueSnowballCalendarSeeds(seeds, readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig()),
        { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "launch-unknown" }, unconfirmed as unknown as typeof fetch);
      expect(unconfirmed.mock.calls.every(([url]) => String(url).endsWith("/connect"))).toBe(true);
      expect(result).toMatchObject({ success: true, queued: [], failed: [{ code: "CALENDAR_PRODUCER_UNCONFIRMED" }] });
      expect(db.select().from(snowballCalendarSubmissions).all()).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it("does not store or send a new proposal when the producer cannot be confirmed", async () => {
    const unconfirmed = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "unavailable" }), { status: 401 }));
    const result = await enqueueSnowballCalendarSeeds(seeds, readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig()),
      { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "launch-never-confirmed" }, unconfirmed as unknown as typeof fetch);
    expect(unconfirmed.mock.calls.every(([url]) => String(url).endsWith("/connect"))).toBe(true);
    expect(result).toMatchObject({ success: true, queued: [], failed: [{ code: "CALENDAR_PRODUCER_UNCONFIRMED" }] });
    expect(db.select().from(snowballCalendarSubmissions).all()).toHaveLength(0);
  });

  // An accepted proposal is re-sent only if its ledger row was lost within the
  // dedupe window; the host replays its receipt for the same producer only.
  async function acceptThenLoseLedger(token: string) {
    const accepted = receipt();
    await enqueueSnowballCalendarSeeds(seeds, deployed(), { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: token }, accepted as unknown as typeof fetch);
    expect(accepted).toHaveBeenCalledOnce();
    expect(db.select().from(snowballCalendarSubmissions).get()).toMatchObject({ acceptedAt: expect.anything() });
    db.delete(snowballSeedLedger).run();
    return String((accepted.mock.calls[0] as [string, RequestInit])[1].body);
  }

  it("never re-sends an accepted proposal through a different producer or installation", async () => {
    await connect("launch-a", "producer-a", "installation-a");
    await acceptThenLoseLedger("launch-a");
    await connect("launch-b", "producer-b", "installation-b");
    const other = receipt();
    const result = await enqueueSnowballCalendarSeeds(seeds, deployed(), { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "launch-b" }, other as unknown as typeof fetch);
    expect(other).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, queued: [], failed: [{ code: "CALENDAR_PRODUCER_CHANGED" }] });
    expect(db.select().from(snowballCalendarSubmissions).all()).toHaveLength(1);
  });

  it("re-sends an accepted proposal's identical request under the same producer", async () => {
    await connect("launch-a", "producer-a", "installation-a");
    const original = await acceptThenLoseLedger("launch-a");
    const same = receipt();
    const result = await enqueueSnowballCalendarSeeds(seeds, deployed(), { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "launch-a" }, same as unknown as typeof fetch);
    expect(same).toHaveBeenCalledOnce();
    expect((same.mock.calls[0] as [string, RequestInit])[1].body).toBe(original);
    expect(result).toMatchObject({ success: true, queued: [{ calendarEventUuid: "evt-retry" }], failed: [] });
  });

  it("treats a stored proposal with no producer binding as another producer's", async () => {
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await connect("launch-a", "producer-a", "installation-a");
      await loseFirstResponse("launch-a");
      // A row written before bindings existed (development databases only).
      db.update(snowballCalendarSubmissions).set({ producerBinding: null, deploymentKey: null }).run();
      clock.mockReturnValue(now + 21 * 60_000);
      const same = receipt();
      const result = await enqueueSnowballCalendarSeeds(seeds, deployed(), { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "launch-a" }, same as unknown as typeof fetch);
      expect(same).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: true, queued: [], failed: [{ code: "CALENDAR_PRODUCER_CHANGED" }] });
    } finally { clock.mockRestore(); }
  });
});

// Verifier probe (task 629 v3), kept as a regression: a Scout call without a
// templateId (none, or the "" a deployment can carry) must also bind its intent.
describe("#629 an undeployed Scout call binds its intent to the producer too", () => {
  beforeEach(() => resetCoreTables());

  for (const templateId of [undefined, ""] as const) {
    it(`does not resend an intent first sent with templateId=${JSON.stringify(templateId)} through another producer`, async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const base = { REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101", SIGNALS_RTX_WORKSPACE_SLUG: "signals" };
        const a = { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "synthetic-launch-a" };
        const b = { ...base, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "synthetic-launch-b" };
        const config = { ...readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig()), ...(templateId === undefined ? {} : { templateId }) };
        const seeds = [{ url: "https://x.com/acme/status/6291", platform: "x" }];
        await connectCalendarTasks(a, vi.fn().mockResolvedValue(new Response(JSON.stringify({ producerId: "producer-a", installationRef: "installation-a" }))));
        const lost = vi.fn().mockImplementation(async (url: string) => {
          if (String(url).endsWith("/connect")) return new Response(JSON.stringify({ producerId: "producer-a", installationRef: "installation-a" }));
          throw new Error("Host A committed the proposal but its response was lost");
        });
        await enqueueSnowballCalendarSeeds(seeds, config, a, lost as unknown as typeof fetch);
        const stored = db.select().from(snowballCalendarSubmissions).all();
        expect(stored).toHaveLength(1);
        expect(stored[0].producerBinding).toMatch(/\S/);
        clock.mockReturnValue(now + 21 * 60_000);
        await connectCalendarTasks(b, vi.fn().mockResolvedValue(new Response(JSON.stringify({ producerId: "producer-b", installationRef: "installation-b" }))));
        const newProducer = vi.fn().mockImplementation(async (url: string) => String(url).endsWith("/connect")
          ? new Response(JSON.stringify({ producerId: "producer-b", installationRef: "installation-b" }))
          : new Response(JSON.stringify({ eventUuid: "second-event", admissionState: "pending_review" }), { status: 201 }));
        const result = await enqueueSnowballCalendarSeeds(seeds, config, b, newProducer as unknown as typeof fetch);
        expect(newProducer.mock.calls.filter(([url]) => !String(url).endsWith("/connect"))).toHaveLength(0);
        expect(result).toMatchObject({ success: true, queued: [], failed: [{ code: "CALENDAR_PRODUCER_CHANGED" }] });
      } finally { clock.mockRestore(); }
    });
  }
});
