import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createWorkflowRun, getWorkflowRun } from "@/lib/db/queries/workflows";
import { postWorkflowCompletionThreadMessage } from "@/lib/rtx/workflow-completion-thread";
import { DISPATCH_LOST_SUMMARY } from "@/lib/rtx/workflow-run-watchdog-markers";
import { buildContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { resetCoreTables } from "@/test/db";

const RTX_ENV = { RTX_APP_ID: "signals", RTX_API_BASE_URL: "http://127.0.0.1:9" };

beforeEach(() => {
  resetCoreTables();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("corrects a report about a lost run only once its agent has reported, and only once (#553)", async () => {
  const messages: string[] = [];
  const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("/cli/send-message/")) {
      messages.push((JSON.parse(String(init?.body)) as { message: string }).message);
    }
    return Response.json({ success: true });
  }) as unknown as typeof fetch;
  vi.stubGlobal("fetch", fetchImpl);
  vi.stubEnv("RTX_APP_ID", RTX_ENV.RTX_APP_ID);
  vi.stubEnv("RTX_API_BASE_URL", RTX_ENV.RTX_API_BASE_URL);
  vi.stubEnv("STORAGE_DIR", process.env.SIGNALS_DATA_DIR!);
  const run = createWorkflowRun({
    workflowType: "agent",
    status: "failed",
    config: JSON.stringify({
      ...buildContactNurtureTemplateConfig(),
      rtxWorkspaceSlug: "signals",
      rtxThreadSlug: "own",
    }),
    result: JSON.stringify({ summary: DISPATCH_LOST_SUMMARY, dispatchLost: true, errorCode: "dispatch_lost" }),
  });

  const report = () =>
    postWorkflowCompletionThreadMessage(getWorkflowRun(run.id)!, { status: "failed" }, RTX_ENV, fetchImpl);
  await report();
  await report();
  await report();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("Its agent didn't report back.");

  const complete = () =>
    invokeAgentTool("complete_workflow_run", { runId: run.id, status: "completed", summary: "Done" });
  await complete();
  await complete();
  await complete();
  expect(messages).toHaveLength(2);
  expect(messages[1]).toContain("corrected report");
  expect(messages[1]).not.toContain("Its agent didn't report back.");
});
