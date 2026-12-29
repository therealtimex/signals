/** A Signals of its own for interrupted-runs.test.ts, which closes it in the middle of what argv names. */
import { POST as stopRun } from "@/app/api/workflows/[id]/stop/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { launchFollowOnOnce } from "@/lib/webhooks/workflow-events";

const [what, id] = process.argv.slice(-2);
if (what === "start") void runTemplateViaRtx({ templateId: id });
if (what === "follow") void launchFollowOnOnce(id);
if (what === "cancel") {
  const click = new Request("http://localhost/stop", { method: "POST", body: JSON.stringify({ endAgentSession: true }) });
  void stopRun(click, { params: Promise.resolve({ id }) });
}
if (what === "complete") void invokeAgentTool("complete_workflow_run", { runId: id, status: "completed", summary: "Done." });
