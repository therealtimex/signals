import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as trigger } from "@/app/api/webhooks/trigger/route";
import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import {
  readWorkflowTerminalLifecycle,
  writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import { resetCoreTables } from "@/test/db";
import { createRunThreadHost, type RunThreadHost } from "@/test/run-thread-host";

/** What reaches an agent, seen from RealTimeX. */
describe("one agent gets one run at a time (#556)", () => {
  let storageDir = "";
  let env: NodeJS.ProcessEnv;
  let host: RunThreadHost;
  let templateId = "";

  beforeEach(() => {
    resetCoreTables();
    storageDir = mkdtempSync(join(tmpdir(), "signals-run-waits-"));
    env = {
      ...process.env,
      RTX_APP_ID: "test-app-id",
      RTX_API_BASE_URL: "http://127.0.0.1:3001",
      STORAGE_DIR: storageDir,
    };
    host = createRunThreadHost();
    templateId = createTemplate({
      name: "Prospect Finder", templateType: "prospecting", status: "active", config: "{}", isSystem: 0,
    }).id;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(storageDir, { recursive: true, force: true });
  });

  async function start() {
    const result = await runTemplateViaRtx(
      { templateId, signalsBaseUrl: "http://127.0.0.1:3099" }, env, host.fetchImpl,
    );
    if (!result.success) throw new Error(result.error);
    return result;
  }

  /** The hand-off was ten minutes ago. */
  function age(runId: string, state?: "uncertain") {
    const { config } = getWorkflowRun(runId)!;
    const lifecycle = readWorkflowTerminalLifecycle(config)!;
    lifecycle.dispatch.startedAt -= 600_000;
    lifecycle.dispatch.settledAt! -= 600_000;
    if (state) lifecycle.dispatch.state = state;
    updateWorkflowRun(runId, { config: writeWorkflowTerminalLifecycle(config, lifecycle) });
  }

  it("sends nothing while the agent works on another run", async () => {
    age((await start()).workflowRunId);
    await start();
    expect(host.state.sent).toHaveLength(1);
  });

  it("sends nothing while the agent is in its last turn of a run that has just finished", async () => {
    updateWorkflowRun((await start()).workflowRunId, { status: "completed" });
    await start();
    expect(host.state.sent).toHaveLength(1);
  });

  it("sends nothing beside an agent that works for one run when the hand-off of another one failed there", async () => {
    const working = await start();
    age(working.workflowRunId);
    const { config } = getWorkflowRun(working.workflowRunId)!;
    const lost = await runTemplateViaRtx(
      { templateId, freshThread: true, signalsBaseUrl: "http://127.0.0.1:3099" }, env, host.fetchImpl,
    );
    const lifecycle = readWorkflowTerminalLifecycle(config)!;
    lifecycle.dispatch.state = "failed";
    updateWorkflowRun(lost.workflowRunId!, {
      status: "failed",
      config: writeWorkflowTerminalLifecycle(
        JSON.stringify({ ...JSON.parse(getWorkflowRun(lost.workflowRunId!)!.config!), rtxThreadSlug: working.threadSlug }),
        lifecycle,
      ),
    });
    const sent = host.state.sent.length;
    await start();
    expect(host.state.sent).toHaveLength(sent);
    expect(host.state.threads.size).toBe(2);
  });

  it("takes no records of a hand-off from the webhook trigger", async () => {
    const lifecycle = readWorkflowTerminalLifecycle(getWorkflowRun((await start()).workflowRunId)!.config);
    const response = await trigger(new Request("http://localhost/api/webhooks/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        templateId,
        config: {
          rtxThreadSlug: "thread-of-the-caller",
          rtxTerminalLifecycle: lifecycle,
          rtxOrchestratorTerminalLifecycle: lifecycle,
          _waiting: { since: 1, behindRunId: null, start: {} },
        },
      }),
    }) as Parameters<typeof trigger>[0]);
    const { runId } = (await response.json()) as { runId: string };
    const config = JSON.parse(getWorkflowRun(runId)!.config!);
    expect(config.rtxThreadSlug).toBe("thread-of-the-caller");
    expect(Object.keys(config).filter((key) => /Lifecycle$|^_waiting$/.test(key))).toEqual([]);
  });
});
