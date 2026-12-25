import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { DELETE } from "@/app/api/contacts/[id]/route";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { completeRunbookJob, failRunbookJob, getRunbookJobById } from "@/lib/db/queries/runbook-jobs";
import { logSeenPost } from "@/lib/db/queries/seen-posts";
import { runWorkflowTerminalMaintenancePass } from "@/lib/rtx/workflow-terminal-reconciler-runner";
import { resetCoreTables } from "@/test/db";
import { createFakeRtxHost, type FakeRtxHost } from "@/test/fake-rtx-host";
import { liveHook, runbookSynthesis } from "@/test/runbook-fixture";
import { GET } from "./route";
import { POST } from "./generate/route";

const context = (id: string) => ({ params: Promise.resolve({ id }) });
const generate = (id: string, body: unknown = { goal: "connect" }) =>
  POST(
    new NextRequest(`http://127.0.0.1:3010/api/contacts/${id}/runbook/generate`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    context(id),
  );
const read = (id: string, query = "goal=connect") =>
  GET(new NextRequest(`http://127.0.0.1:3010/api/contacts/${id}/runbook?${query}`), context(id));

describe("/api/contacts/[id]/runbook", () => {
  let host: FakeRtxHost;

  beforeEach(() => {
    resetCoreTables();
    host = createFakeRtxHost();
    for (const [key, value] of Object.entries(host.env)) vi.stubEnv(key, value);
    vi.stubGlobal("fetch", host.fetchImpl);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("answers 202 with the job, its dispatch state and a poll path that shows it", async () => {
    const contact = createContact({ name: "Ada Reader" });
    const response = await generate(contact.id);
    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body).toMatchObject({
      outcome: "started",
      dispatchState: "accepted",
      job: { contactId: contact.id, goal: "connect", status: "running" },
      pollPath: `/api/contacts/${contact.id}/runbook?goal=connect`,
    });
    expect(JSON.stringify(body)).not.toContain("cli-agent:");

    const polled = await read(contact.id);
    expect(polled.status).toBe(200);
    expect(await polled.json()).toMatchObject({
      freshness: "missing",
      private: false,
      runbook: null,
      job: { jobId: body.job.jobId, status: "running" },
    });
  });

  it("answers 202 with the same job for a repeat, and 409 for another contact", async () => {
    const contact = createContact({ name: "Ada Reader" });
    const first = await (await generate(contact.id)).json();
    const repeat = await generate(contact.id);
    expect(repeat.status).toBe(202);
    expect(await repeat.json()).toMatchObject({ outcome: "existing", job: { jobId: first.job.jobId } });

    const busy = await generate(createContact({ name: "Other" }).id);
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: "CONFLICT", details: { reason: "runbook_research_busy" } });
  });

  it("keeps an uncertain hand-off open", async () => {
    host.state.send = "uncertain";
    const contact = createContact({ name: "Uncertain" });
    const response = await generate(contact.id);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ dispatchState: "uncertain", job: { status: "running" } });
  });

  it("shows why the last job failed", async () => {
    const contact = createContact({ name: "Failed" });
    const { job } = await (await generate(contact.id)).json();
    failRunbookJob(job.jobId, { error: "No public trace.", errorCode: "agent_failed" });
    expect(await (await read(contact.id, "goal=connect&includeLocalOnly=true")).json()).toMatchObject({
      freshness: "missing",
      job: { status: "failed", error: "No public trace." },
    });
    expect(await (await read(contact.id)).json()).toMatchObject({
      job: { status: "failed", errorCode: "agent_failed", error: expect.stringContaining("shown only in Signals") },
    });
  });

  it("says a private runbook is private, and shows it only when asked", async () => {
    const contact = createContact({ name: "Private" });
    const { job } = await (await generate(contact.id)).json();
    const { seenPost } = logSeenPost({
      contactId: contact.id,
      url: "https://example.com/local-first",
      excerpt: "Local-first",
    });
    completeRunbookJob({
      jobId: job.jobId,
      synthesis: runbookSynthesis({ liveHooks: [liveHook({ seenPostId: seenPost.id })] }),
    });

    expect(await (await read(contact.id)).json()).toMatchObject({ freshness: "fresh", private: true, runbook: null });
    expect(await (await read(contact.id, "goal=connect&includeLocalOnly=true")).json()).toMatchObject({
      private: true,
      runbook: { headline: "Lead with the local-first piece" },
    });
  });

  it("ends an overdue job on read", async () => {
    const contact = createContact({ name: "Overdue" });
    const { job } = await (await generate(contact.id)).json();
    vi.useFakeTimers({ now: job.deadlineAt * 1000, toFake: ["Date"] });
    try {
      expect(await (await read(contact.id)).json()).toMatchObject({ job: { status: "timeout" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses bad input", async () => {
    const contact = createContact({ name: "Input" });
    expect((await generate("missing")).status).toBe(404);
    expect((await read("missing")).status).toBe(404);
    expect((await generate(contact.id, {})).status).toBe(400);
    expect((await generate(contact.id, "{")).status).toBe(400);
    expect((await generate(contact.id, { goal: "connect", mode: "local_only" })).status).toBe(400);
    expect((await read(contact.id, "goal=nope")).status).toBe(400);
    expect((await read(contact.id, "")).status).toBe(400);
  });

  it("answers 503 when RealTimeX can't start the agent", async () => {
    host.state.send = "refused";
    const response = await generate(createContact({ name: "No Agent" }).id);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: "WORKSPACE_UNAVAILABLE",
      details: { reason: "terminal_dispatch_required" },
    });
  });

  it("closes a finished job's session in the always-on maintenance pass", async () => {
    const { job } = await (await generate(createContact({ name: "Swept" }).id)).json();
    completeRunbookJob({ jobId: job.jobId, synthesis: runbookSynthesis() });
    host.state.sessions[0].busy = false;

    await runWorkflowTerminalMaintenancePass();

    expect(host.state.sessions).toEqual([]);
    expect(getRunbookJobById(job.jobId)?.releasedAt).toEqual(expect.any(Number));
  });

  it("closes a running job's session when the contact is deleted", async () => {
    const contact = createContact({ name: "Deleted" });
    const { job } = await (await generate(contact.id)).json();
    expect(host.state.sessions).toHaveLength(1);

    const response = await DELETE(new NextRequest(`http://127.0.0.1:3010/api/contacts/${contact.id}`), context(contact.id));

    expect(response.status).toBe(204);
    expect(host.state.sessions).toEqual([]);
    expect(getContactById(contact.id)).toBeUndefined();
    expect(getRunbookJobById(job.jobId)).toBeNull();
  });

  it("closes the session of a job whose contact was deleted while the hand-off was in flight", async () => {
    const contact = createContact({ name: "Deleted Mid Hand-off" });
    host = createFakeRtxHost({
      onDispatch: async (_message, session) => {
        // Seen busy and closed here; a second one stands in for a session the list didn't show yet.
        await DELETE(new NextRequest(`http://127.0.0.1:3010/api/contacts/${contact.id}`), context(contact.id));
        host.state.sessions.push({ ...session, id: "cli-agent:late" });
      },
    });
    vi.stubGlobal("fetch", host.fetchImpl);

    expect((await generate(contact.id)).status).toBe(404);
    await vi.waitFor(() => expect(host.state.sessions).toEqual([]));
  });
});
