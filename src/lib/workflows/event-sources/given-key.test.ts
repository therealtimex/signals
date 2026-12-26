import { beforeEach, describe, expect, it, vi } from "vitest";
import { ensureBrowserConnection } from "@/lib/db/queries/platform-targets";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { mintEventReportKey, readAuthorizedEventReport } from "@/lib/workflows/event-sources/access";
import { readEventTraversalPolicy } from "@/lib/workflows/event-sources/policy";
import { ingestNetworkSnowballEventSource } from "@/lib/workflows/event-sources/service";
import { resetCoreTables } from "@/test/db";

const browser = vi.hoisted(() => ({ connectionId: "" }));
vi.mock("@/lib/rtx/event-browser", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  observeAuthorizedLumaParticipants: async () => ({
    connectionId: browser.connectionId,
    sessionName: "registered-luma",
    viewerIdentity: "operator@example.com",
    participants: [],
  }),
}));

describe("the key of an event's guest report", () => {
  beforeEach(() => {
    resetCoreTables();
    browser.connectionId = ensureBrowserConnection({ sessionName: "registered-luma" }).id;
  });

  const read = async (eventReportKeyHash?: string) => {
    const { id: runId } = createWorkflowRun({ workflowType: "search", status: "running", trigger: "template" });
    const result = await ingestNetworkSnowballEventSource({
      runId,
      ownerWorkspace: "signals",
      seedUrl: "https://luma.com/demo",
      traversal: readEventTraversalPolicy({ maxEvents: 1 }),
      participantAccess: { enabled: true, browserSessionName: "registered-luma" },
      eventReportKeyHash,
      writeGraphEdges: false,
      fetchImpl: (async () => new Response(
        '<script type="application/ld+json">{"@type":"Event","name":"Build Friday"}</script>',
      )) as unknown as typeof fetch,
      sleepImpl: async () => undefined,
    });
    expect(result?.publicResult.guestBoundary).toEqual({ state: "authorized", reason: null });
    return { runId, key: result?.eventReportCapability };
  };
  const opens = (runId: string, capability: string) =>
    readAuthorizedEventReport({ runId, ownerWorkspace: "signals", capability }) !== null;

  it("is made with the report when nobody has one yet", async () => {
    const { runId, key } = await read();
    expect(opens(runId, key!.token)).toBe(true);
  });

  it("is the one from the start for a run that waited, and no second one is made", async () => {
    const given = mintEventReportKey();
    const { runId, key } = await read(given.capabilityHash);
    expect(key).toBeUndefined();
    expect(opens(runId, given.capability)).toBe(true);
  });
});
