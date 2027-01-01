/** Runs that wait and need the signed-in browser, while somebody else uses it (#948). */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { createContact } from "@/lib/db/queries/contacts";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { seedTemplates } from "@/lib/db/seed-templates";
import { acquireSessionLease, getSessionLease, releaseSessionLease } from "@/lib/leases/session-lease";
import * as platformTargets from "@/lib/platforms/platform-target-service";
import { PlatformTargetError } from "@/lib/platforms/target-errors";
import { isWaitingRun, readWaitingRunRecord } from "@/lib/rtx/waiting-run-record";
import { sendWaitingRuns } from "@/lib/rtx/waiting-runs";
import { readWorkflowTerminalLifecycle, writeWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";
import * as snowballSources from "@/lib/workflows/snowball-sources/service";
import { resetCoreTables } from "@/test/db";
import { createRunThreadHost, type RunThreadHost } from "@/test/run-thread-host";

vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  // Snowball looks up the host of a source link before it reads it.
  lookup: async () => [{ address: "8.8.8.8", family: 4 }],
}));

const RESEARCH = "Contact Web Research";
const NURTURE = "Contact Relationship Nurture";
const SNOWBALL = "Network Snowball";

describe("a waiting run whose browser is in use", () => {
  let storageDir = "";
  let host: RunThreadHost;
  let connectionId = "";
  let browser: Record<string, unknown> | null = null;

  beforeEach(() => {
    resetCoreTables();
    seedTemplates();
    storageDir = mkdtempSync(join(tmpdir(), "signals-waiting-browser-"));
    host = createRunThreadHost();
    browser = null;
    const values = { RTX_APP_ID: "test-app-id", RTX_API_BASE_URL: "http://127.0.0.1:3001", STORAGE_DIR: storageDir, PORT: "3099" };
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
      browser && String(input).includes("/cli/list-browser-sessions")
        ? Response.json({ success: true, sessions: [{ sessionName: "signals-publish", running: true, ...browser }] })
        : host.fetchImpl(input, init));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const connection = ensureBrowserConnection({ sessionName: "signals-publish" });
    connectionId = connection.id;
    const target = registerPlatformTarget({
      connectionId, platform: "linkedin", kind: "profile", name: "Session owner", handle: "/in/session-owner",
      capabilities: ["browse"], source: "test",
    });
    // Only the look at the browser is left out. The lease is the real one.
    vi.spyOn(platformTargets, "prepareCurrentPlatformTarget").mockImplementation(async ({ holder, intent, leaseTtlSeconds }) => ({
      targetId: target.id, platform: "linkedin", kind: "profile", sessionName: connection.sessionName,
      startUrl: "https://www.linkedin.com/in/session-owner", expectedHandle: "/in/session-owner", verified: true,
      verifiedHandle: "/in/session-owner", activation: { switched: false },
      lease: acquireSessionLease(connectionId, { holder: holder!, targetId: target.id, intent, ttlSeconds: leaseTtlSeconds }),
    }) as Awaited<ReturnType<typeof platformTargets.prepareCurrentPlatformTarget>>);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(storageDir, { recursive: true, force: true });
  });

  const read = (id: string) => getWorkflowRun(id)!;
  const launch = (name: string) => runTemplateViaRtx({
    templateId: getSystemTemplateByName(name)!.id,
    config: name === RESEARCH
      ? { contactId: createContact({ name: "Alice Example" }).id }
      : name === SNOWBALL ? { seedType: "topic_search", seedValue: "wooden toys" } : {},
  });
  async function start(name: string) {
    const result = await launch(name);
    if (!result.success) throw new Error(result.error);
    return { id: result.workflowRunId!, threadSlug: result.threadSlug ?? "", isWaiting: Boolean(result.waiting) };
  }
  const publishJob = () => acquireSessionLease(connectionId, { holder: "publish-job:1", intent: "publish", ttlSeconds: 600 }).leaseId;
  const freeBrowser = () => {
    const lease = getSessionLease(connectionId);
    if (lease) releaseSessionLease(lease.leaseId);
  };

  /** One run at work and others behind it; then the first has ended and its agent is idle. */
  async function waitBehindAnother(name: string, count = 1) {
    const first = await start(name);
    freeBrowser();
    const waiting = [];
    for (let index = 0; index < count; index += 1) waiting.push(await start(name));
    expect(waiting.every(({ isWaiting }) => isWaiting)).toBe(true);
    updateWorkflowRun(first.id, { status: "completed" });
    host.state.sessions.set(first.threadSlug, { pending: null });
    return waiting.map(({ id }) => id);
  }
  const nothing = { sent: [], failed: [], cancelled: [] };

  it.each([RESEARCH, NURTURE, SNOWBALL])("%s: waits on, in its place, and is sent when the browser is free", async (name) => {
    const [second, third] = await waitBehindAnother(name, 2);
    const since = readWaitingRunRecord(read(second!).config)!.since;
    const sent = host.state.sent.length;
    const threads = host.state.threads.size;
    const leaseId = publishJob();
    const prepare = vi.mocked(platformTargets.prepareCurrentPlatformTarget).mockClear();
    expect(await sendWaitingRuns()).toEqual(nothing);
    expect(await sendWaitingRuns()).toEqual(nothing);
    expect(prepare).not.toHaveBeenCalled();
    expect(isWaitingRun(read(second!))).toBe(true);
    expect(readWaitingRunRecord(read(second!).config)).toMatchObject({ since, behindRunId: null });
    expect(read(second!)).toMatchObject({ errors: "[]", startedAt: null });
    expect(host.state.sent).toHaveLength(sent);
    expect(host.state.threads.size).toBe(threads);

    releaseSessionLease(leaseId);
    expect(await sendWaitingRuns()).toEqual({ ...nothing, sent: [second] });
    expect(isWaitingRun(read(third!))).toBe(true);
    expect(host.state.sent).toHaveLength(sent + 1);
  });

  it.each(["before", "during"])("waits on when a person takes the browser %s its start", async (when) => {
    const [id] = await waitBehindAnother(RESEARCH);
    const person = { control: { mode: "person" } };
    browser = when === "before" ? person : { control: { mode: "idle" } };
    const prepare = vi.mocked(platformTargets.prepareCurrentPlatformTarget);
    const real = prepare.getMockImplementation()!;
    // RealTimeX answers no program while a person drives.
    prepare.mockImplementation(async () => {
      browser = person;
      throw new PlatformTargetError("CONNECTION_UNAVAILABLE", "the person is in control");
    });
    prepare.mockClear();
    expect(await sendWaitingRuns()).toEqual(nothing);
    expect(prepare.mock.calls.length > 0).toBe(when === "during");
    expect(isWaitingRun(read(id!))).toBe(true);
    prepare.mockImplementation(real);
    browser = { control: { mode: "idle" } };
    expect((await sendWaitingRuns()).sent).toEqual([id]);
  });

  it.each([RESEARCH, NURTURE, SNOWBALL])("%s: waits on when somebody takes the browser during its start", async (name) => {
    const [id] = await waitBehindAnother(name);
    let leaseId = "";
    const prepare = vi.mocked(platformTargets.prepareCurrentPlatformTarget);
    const real = prepare.getMockImplementation()!;
    prepare.mockImplementationOnce((...args) => {
      leaseId = publishJob();
      return real(...args);
    });
    expect(await sendWaitingRuns()).toEqual(nothing);
    expect(leaseId).not.toBe("");
    expect(isWaitingRun(read(id!))).toBe(true);
    expect(read(id!).errors).toBe("[]");
    releaseSessionLease(leaseId);
    expect((await sendWaitingRuns()).sent).toEqual([id]);
  });

  it("doesn't ask a RealTimeX on another computer who drives the browser", async () => {
    await waitBehindAnother(NURTURE);
    vi.stubEnv("RTX_API_BASE_URL", "http://10.20.30.40:3001");
    const calls = vi.spyOn(globalThis, "fetch");
    await sendWaitingRuns();
    expect(calls).toHaveBeenCalled();
    expect(calls.mock.calls.filter(([url]) => String(url).includes("list-browser-sessions"))).toEqual([]);
  });

  it("is cancelled after 24 hours, also while the browser is in use", async () => {
    const [id] = await waitBehindAnother(RESEARCH);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 60 * 60 * 1000 });
    publishJob();
    expect(await sendWaitingRuns()).toEqual({ ...nothing, cancelled: [id] });
  });

  it("tells a start by hand at once that the browser is taken", async () => {
    publishJob();
    const result = await launch(RESEARCH);
    expect(result).toMatchObject({ success: false, httpStatus: 409, details: { reason: "SESSION_LEASE_HELD" } });
  });

  it("fails when the browser is free but signed out", async () => {
    const [id] = await waitBehindAnother(RESEARCH);
    vi.mocked(platformTargets.prepareCurrentPlatformTarget)
      .mockRejectedValue(new PlatformTargetError("LOGIN_REQUIRED", "signed out"));
    expect(await sendWaitingRuns()).toEqual({ ...nothing, failed: [id] });
  });

  it("names the run ahead as long as that one hasn't ended, because it can be the one in the browser", async () => {
    const first = await start(RESEARCH);
    const second = await start(RESEARCH);
    // Its agent asked the person something ten minutes ago, so that the conversation is no reason to wait any more.
    const lifecycle = readWorkflowTerminalLifecycle(read(first.id).config)!;
    lifecycle.dispatch.startedAt -= 600_000;
    lifecycle.dispatch.settledAt! -= 600_000;
    updateWorkflowRun(first.id, { config: writeWorkflowTerminalLifecycle(read(first.id).config, lifecycle) });
    host.state.sessions.set(first.threadSlug, { pending: null });
    expect(await sendWaitingRuns()).toEqual(nothing);
    expect(readWaitingRunRecord(read(second.id).config)?.behindRunId).toBe(first.id);
    freeBrowser();
    expect((await sendWaitingRuns()).sent).toEqual([second.id]);
  });

  it("waits on when the browser was taken only for a moment", async () => {
    const [id] = await waitBehindAnother(RESEARCH);
    vi.mocked(platformTargets.prepareCurrentPlatformTarget)
      .mockRejectedValueOnce(new PlatformTargetError("SESSION_LEASE_HELD", "in use by settings:verify:1"));
    expect(await sendWaitingRuns()).toEqual(nothing);
    expect((await sendWaitingRuns()).sent).toEqual([id]);
  });

  it.each(["an old lease", "its own lease, from a start that was interrupted"])("isn't held up by %s", async (which) => {
    const [id] = await waitBehindAnother(RESEARCH);
    const holder = which === "an old lease" ? "publish-job:1" : `contact-web-research:${id}`;
    acquireSessionLease(connectionId, { holder, intent: "browse", ttlSeconds: 60 });
    if (which === "an old lease") vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60 * 1000 });
    expect((await sendWaitingRuns()).sent).toEqual([id]);
  });

  it("looks at the browser first for a run that holds only what was typed for it", async () => {
    const [id] = await waitBehindAnother(RESEARCH);
    const { contactWebResearch: _kind, ...typed } = JSON.parse(read(id!).config!);
    updateWorkflowRun(id!, { config: JSON.stringify(typed) });
    publishJob();
    const prepare = vi.mocked(platformTargets.prepareCurrentPlatformTarget).mockClear();
    expect(await sendWaitingRuns()).toEqual(nothing);
    expect(prepare).not.toHaveBeenCalled();
  });

  it("doesn't read the source of a snowball twice: then it goes on without the browser", async () => {
    const first = await start(SNOWBALL);
    freeBrowser();
    const readSource = vi.spyOn(snowballSources, "prepareNetworkSnowballSource").mockImplementation(async () => {
      publishJob();
      throw new Error("The page can't be read");
    });
    const second = await runTemplateViaRtx({
      templateId: getSystemTemplateByName(SNOWBALL)!.id,
      config: { seedType: "source_url", seedValue: "https://events.example.com/alice" },
    });
    if (!second.success) throw new Error(second.error);
    updateWorkflowRun(first.id, { status: "completed" });
    host.state.sessions.set(first.threadSlug, { pending: null });
    expect((await sendWaitingRuns()).sent).toEqual([second.workflowRunId]);
    expect(readSource).toHaveBeenCalledOnce();
  });

  it("sends one run at a time into the browser, the one that has waited longest first", async () => {
    const [snowball] = await waitBehindAnother(SNOWBALL);
    const [research] = await waitBehindAnother(RESEARCH);
    const threads = host.state.threads.size;
    expect((await sendWaitingRuns()).sent).toEqual([snowball]);
    expect((await sendWaitingRuns()).sent).toEqual([]);
    expect(isWaitingRun(read(research!))).toBe(true);
    expect(host.state.threads.size).toBe(threads);
    freeBrowser();
    expect((await sendWaitingRuns()).sent).toEqual([research]);
  });
});
