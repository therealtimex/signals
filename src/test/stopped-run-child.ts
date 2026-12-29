/** A Signals of its own for interrupted-runs.test.ts, which closes it in the middle of what argv names. */
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { POST as stopRun } from "@/app/api/workflows/[id]/stop/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { launchFollowOnOnce } from "@/lib/webhooks/workflow-events";

const [what, id, moment] = process.argv.slice(-3);
if (moment === "brief") {
  // It gets no further than the brief: the run has its thread, and no hand-over is stored.
  (fsp as { mkdir: unknown }).mkdir = () => new Promise(() => {});
  syncBuiltinESMExports();
}
if (what === "start") void runTemplateViaRtx({ templateId: id });
if (what === "follow") void launchFollowOnOnce(id);
if (what === "cancel") {
  const click = new Request("http://localhost/stop", { method: "POST", body: JSON.stringify({ endAgentSession: true }) });
  void stopRun(click, { params: Promise.resolve({ id }) });
}
if (what === "complete") void invokeAgentTool("complete_workflow_run", { runId: id, status: "completed", summary: "Done." });
