import { createServer } from "node:http";
import { beforeEach, expect, it, vi } from "vitest";
import { connectCalendarTasks } from "./calendar-connection";
import { trustedCalendarOrigin } from "./calendar-origin";
import { enqueueSnowballCalendarSeeds } from "./enqueue-snowball-calendar-seeds";
import { resetCoreTables } from "@/test/db";
import { db } from "@/lib/db/client";
import { snowballCalendarSubmissions } from "@/lib/db/schema";
import { buildSnowballSeedScoutTemplateConfig, readSnowballSeedScoutConfig } from "@/lib/workflows/snowball-seed-scout";

vi.mock("./cli-provisioning", () => ({
  NETWORK_SNOWBALL_DISPATCH_THREAD_SLUG: "network-snowball",
  resolveSignalsRtxWorkspaceSlug: vi.fn(async () => "signals"),
  resolveNetworkSnowballDispatchThread: vi.fn(async () => "snowball"),
}));

// #756: the Scout reads an X post before it proposes it. In these tests every X post is readable.
vi.mock("@/lib/workflows/snowball-sources/public-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workflows/snowball-sources/public-fetch")>()),
  fetchPublicSnowballSource: (await import("@/test/x-post-pages")).readableXPostTransport,
}));

const config = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
const seeds = [{ url: "https://x.com/acme/status/998", platform: "x" }];
const env = { REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "synthetic-only", REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101" };
beforeEach(() => resetCoreTables());

it.each([
  "https://outside.invalid", "http://127.0.0.1.outside.invalid", "http://localhost.",
  "http://127.1", "http://2130706433", "http://0x7f000001", "http://%31%32%37.0.0.1",
  "http://user:password@localhost", "http://localhost:0", "http://localhost:65536",
  "http://localhost:", "http://localhost/path", "http://localhost//", "http://localhost?x=1", "http://localhost/#part",
  "http:\\\\localhost", "http://localhost\\@outside.invalid", " http://localhost", "http://localhost\n",
  "http://local\thost", "//localhost", "ftp://localhost", "", undefined,
])("refuses untrusted/malformed origin %s before either transport sends or reserves an intent", async (base) => {
  const fetchImpl = vi.fn();
  const input = { ...env, REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: base };
  expect(trustedCalendarOrigin(base)).toBeNull();
  expect(await connectCalendarTasks(input, fetchImpl)).toBe(false);
  expect((await enqueueSnowballCalendarSeeds(seeds, config, input, fetchImpl)).success).toBe(false);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(db.select().from(snowballCalendarSubmissions).all()).toHaveLength(0);
});

it.each([
  ["http://127.0.0.1:3101", "http://127.0.0.1:3101"],
  ["https://localhost:443/", "https://localhost"],
  ["HTTP://LOCALHOST:3101", "http://127.0.0.1:3101"],
  ["http://[::1]:3101/", "http://[::1]:3101"],
])("accepts explicit loopback %s and disables redirects on both requests", async (base, normalized) => {
  expect(trustedCalendarOrigin(base)?.origin).toBe(normalized);
  const fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ eventUuid: "receipt", admissionState: "pending_review", producerId: "producer-transport", installationRef: "installation-transport" }) });
  const input = { ...env, REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: base };
  expect(await connectCalendarTasks(input, fetchImpl)).toBe(true);
  const result = await enqueueSnowballCalendarSeeds(seeds, config, input, fetchImpl);
  expect(result.success && result.queued).toHaveLength(1);
  expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
    `${normalized}/api/calendar-agent-submissions/connect`, `${normalized}/api/calendar-agent-submissions`,
  ]);
  for (const [, options] of fetchImpl.mock.calls) expect(options).toMatchObject({ redirect: "error", headers: { authorization: "RealtimeX-Local-App synthetic-only" } });
});

it("never follows a real same-origin 307 on either credential-bearing transport", async () => {
  const received: Array<{ path: string; authorization: string | undefined }> = [];
  let connectOk = false;
  const server = createServer((request, response) => {
    received.push({ path: request.url!, authorization: request.headers.authorization });
    request.resume();
    if (connectOk && request.url === "/api/calendar-agent-submissions/connect") {
      // Once the connect transport is proven, confirm a producer so the
      // submission transport is reached and proven too.
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ producerId: "producer-transport", installationRef: "installation-transport" }));
    } else if (request.url === "/unexpected-handler") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ eventUuid: "redirected", admissionState: "pending_review" }));
    } else {
      response.writeHead(307, { location: "/unexpected-handler" });
      response.end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing disposable listener");
    const input = { ...env, REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: `http://127.0.0.1:${address.port}` };
    expect(await connectCalendarTasks(input)).toBe(false);
    connectOk = true;
    const result = await enqueueSnowballCalendarSeeds(seeds, config, input);
    expect(result.success && result.queued).toHaveLength(0);
    expect(result.success && result.failed).toHaveLength(1);
    expect(received).toEqual([
      { path: "/api/calendar-agent-submissions/connect", authorization: "RealtimeX-Local-App synthetic-only" },
      { path: "/api/calendar-agent-submissions/connect", authorization: "RealtimeX-Local-App synthetic-only" },
      { path: "/api/calendar-agent-submissions", authorization: "RealtimeX-Local-App synthetic-only" },
    ]);
    expect(db.select().from(snowballCalendarSubmissions).get()?.acceptedAt).toBeNull();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
