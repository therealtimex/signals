/** The report of an ended run (#556): one fixed text, once to each conversation that gets it. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact } from "@/lib/db/queries/contacts";
import { logInteraction } from "@/lib/db/queries/interactions";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { DISPATCH_LOST_SUMMARY } from "@/lib/rtx/workflow-run-watchdog-markers";
import { resetCoreTables } from "@/test/db";
import externalSourceForbidden from "./host-fixtures/send-message-external-source-forbidden.json";

const own = { rtxWorkspaceSlug: "signals", rtxThreadSlug: "own" };
const starting = { _replyThread: { workspaceSlug: "signals", threadSlug: "starting" } };
let messages: Array<{ thread: string; text: string }> = [];
let answer: (thread: string, init?: RequestInit) => Response | Promise<Response>;
const ok = () => Response.json({ success: true });

let storageDir = "";
beforeEach(() => {
  resetCoreTables();
  storageDir = mkdtempSync(join(tmpdir(), "signals-run-report-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  vi.stubEnv("RTX_APP_ID", "app-test");
  vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:9");
  messages = [];
  answer = ok;
  vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
    const thread = String(url).split("/cli/send-message/signals/")[1];
    if (!thread) return Response.json({ success: true });
    messages.push({ thread, text: (JSON.parse(String(init?.body)) as { message: string }).message });
    return answer(thread, init);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(storageDir, { recursive: true, force: true });
});

const runWith = (config: object, extra: Partial<Parameters<typeof createWorkflowRun>[0]> = {}) =>
  createWorkflowRun({
    workflowType: "enrich", status: "running",
    config: JSON.stringify({ templateName: "Company Profile Enrichment", ...config }), ...extra,
  });
const complete = (runId: string, input: object = {}) =>
  invokeAgentTool("complete_workflow_run", { runId, status: "completed", summary: "Lee Probe said no.", ...input }) as
    Promise<{ completionThreadMessage: unknown }>;
const threads = () => messages.map(({ thread }) => thread).sort();
const report = (runId: string, state: string, more: string[] = []) => [
  "**Company Profile Enrichment: report**",
  "This is a report from Signals. It asks for nothing.",
  "",
  `Run \`${runId}\`: ${state}`,
  ...more,
  "",
  `Details are in Signals under \`/dashboard/workflows/${runId}\`. This report never says anything about private entries, whether there are any or not.`,
].join("\n");

describe("where the report goes", () => {
  it("to the run's own conversation and to the one that started it, once each", async () => {
    const run = runWith({ ...own, ...starting });
    expect((await complete(run.id)).completionThreadMessage).toEqual({
      posted: true, state: "posted", replyThread: { posted: true, state: "posted" },
    });
    await complete(run.id);
    expect(threads()).toEqual(["own", "starting"]);
    expect(new Set(messages.map(({ text }) => text))).toEqual(new Set([report(run.id, "Completed.")]));
  });

  it("once when both are the same conversation, and nowhere without one", async () => {
    await complete(runWith({ ...own, _replyThread: { workspaceSlug: "signals", threadSlug: "own" } }).id);
    expect(threads()).toEqual(["own"]);
    expect((await complete(runWith({}).id)).completionThreadMessage).toEqual({ posted: false });
    expect(messages).toHaveLength(1);
  });

  it("again only to the one that certainly refused it (#646)", async () => {
    const { _capture, ...refusal } = externalSourceForbidden;
    const run = runWith({ ...own, ...starting });
    answer = (thread) => thread === "own"
      ? Response.json(refusal, { status: 400 })
      : Response.json({ success: false }, { status: 500 });
    expect((await complete(run.id)).completionThreadMessage).toMatchObject({
      posted: false, state: "refused", error: refusal.error, replyThread: { posted: false, state: "unknown" },
    });
    answer = ok;
    await complete(run.id);
    expect(threads()).toEqual(["own", "own", "starting"]);
  });

  it("at the same time, so that the agent's call waits no longer than for one", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const signals: unknown[] = [];
    answer = (_thread, init) => new Promise((_, reject) => {
      signals.push(init?.signal);
      limit.signal.addEventListener("abort", () => reject(new DOMException("Too late", "TimeoutError")));
    });
    const run = runWith({ ...own, ...starting });
    const answered = complete(run.id);
    // Both are on their way before one of them has an answer, and they share one limit.
    await vi.waitFor(() => expect(signals).toEqual([limit.signal, limit.signal]));
    limit.abort();
    expect((await answered).completionThreadMessage).toMatchObject({
      posted: false, state: "unknown", replyThread: { posted: false, state: "unknown" },
    });
    expect(timeout).toHaveBeenCalledWith(10_000);
    answer = ok;
    await complete(run.id);
    expect(threads()).toEqual(["own", "starting"]);
  });

  it("with one correction each when the agent of a run that Signals gave up reports after all", async () => {
    const run = runWith({ ...own, ...starting });
    updateWorkflowRun(run.id, {
      status: "failed", result: JSON.stringify({ errorCode: "dispatch_lost", dispatchLost: true, summary: DISPATCH_LOST_SUMMARY }),
    });
    const { postWorkflowCompletionThreadMessage } = await import("@/lib/rtx/workflow-completion-thread");
    await postWorkflowCompletionThreadMessage(getWorkflowRun(run.id)!);
    expect(messages.map(({ text }) => text)).toEqual(Array(2).fill(report(run.id, "Failed: its agent didn't report back.")));
    await complete(run.id);
    await complete(run.id);
    expect(threads()).toEqual(["own", "own", "starting", "starting"]);
    expect(messages[2]!.text).toContain("**Company Profile Enrichment: corrected report**");
    expect(messages[2]!.text).toContain("this report replaces that message.");
  });
});

it("never throws, also when the run can't be read", async () => {
  const run = runWith({ ...own });
  const queries = await import("@/lib/db/queries/workflows");
  const { postWorkflowCompletionThreadMessage } = await import("@/lib/rtx/workflow-completion-thread");
  vi.spyOn(queries, "getWorkflowRun").mockImplementation(() => { throw new Error("database is locked"); });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(postWorkflowCompletionThreadMessage(run)).resolves.toEqual({
    posted: false, error: "The report could not be sent.",
  });
  expect(warn).toHaveBeenCalledOnce();
  expect(messages).toEqual([]);
});

describe("what the report says", () => {
  it("nothing of a contact, a private entry, an error or the agent", async () => {
    const contact = createContact({ name: "Lee Probe", email: "lee@example.com" });
    logInteraction({ contactId: contact.id, interactionType: "email", direction: "inbound", scope: "local_only", summary: "No budget." });
    const run = runWith({ ...own, ...starting, targetContactIds: [contact.id] });
    await complete(run.id, {
      status: "failed", errors: ["Lee Probe has blocked us."], createdContactIds: [contact.id], processedItems: 7, successItems: 5,
    });
    expect(messages.map(({ text }) => text)).toEqual(Array(2).fill(report(run.id, "Failed. The reason is on the run page.")));
  });
});
