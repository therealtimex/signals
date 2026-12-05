import { beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueSnowballCalendarSeeds } from "@/lib/rtx/enqueue-snowball-calendar-seeds";
import { resetCoreTables } from "@/test/db";
import { buildSnowballSeedScoutTemplateConfig, readSnowballSeedScoutConfig } from "@/lib/workflows/snowball-seed-scout";

vi.mock("@/lib/rtx/cli-provisioning", () => ({
  NETWORK_SNOWBALL_DISPATCH_THREAD_SLUG: "network-snowball",
  resolveSignalsRtxWorkspaceSlug: vi.fn(async () => "signals"),
  resolveNetworkSnowballDispatchThread: vi.fn(async () => "network-snowball"),
}));

// #629: RealTimeX 1.2.312 refuses the human-only schedule route for a Local App
// (HTTP 502, confirmed sign-in required), so the Scout harvested seeds and queued
// none. A seed must go to the verified agent-submission route, authenticated
// with the Local App's own launch credential.
describe("#629 Scout seeds use the verified Calendar submission route", () => {
  beforeEach(() => resetCoreTables());

  it("posts a seed to /api/calendar-agent-submissions with the Local App credential", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(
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
    expect(posts).toHaveLength(1);
    const [url, init] = posts[0] as [string, RequestInit];
    expect(String(url)).toBe("http://127.0.0.1:3101/api/calendar-agent-submissions");
    expect(new Headers(init.headers).get("authorization")).toBe("RealtimeX-Local-App launch-token-629");
    expect(result).toMatchObject({ success: true, queued: [{ calendarEventUuid: "evt-629" }], failed: [] });
  });
});
