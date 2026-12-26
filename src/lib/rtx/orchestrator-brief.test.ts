import { describe, it, expect } from "vitest";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { dispatchFollowOnWorkflowSchema } from "@/lib/agent-tools/schemas";
import { buildOrchestratorBriefMarkdown } from "./orchestrator-brief";
import { buildOrchestratorBriefRoutingMessage, orchestratorEventBriefRelativePath } from "./workspace-brief-files";
import type { WorkflowCompletedEventPayload } from "@/lib/webhooks/workflow-events";

describe("orchestrator-brief", () => {
  const samplePayload: WorkflowCompletedEventPayload = {
    event: "workflow.completed",
    runId: "run_test_123",
    templateId: "tpl_snowball",
    templateName: "Network Snowball",
    templateType: "search",
    status: "completed",
    createdContactIds: ["c1", "c2"],
    totalProcessed: 2,
    summary: "Mapped 2 connected nodes",
    timestamp: 1787600000,
    cascadeConfig: {
      followOnActions: ["profile_pipeline", "contact_nurture", "agentic_router"],
      cascadePolicy: "immediate",
      maxCascadeDepth: 3,
      currentDepth: 0,
    },
    targetThread: {
      name: "Signals Orchestrator",
      slug: "signals-orchestrator",
    },
  };

  it("builds a structured markdown brief with metadata, recommendation, and teardown protocol", () => {
    const markdown = buildOrchestratorBriefMarkdown({
      eventPayload: samplePayload,
      routingRecommendation: {
        suggestedAction: "patrol",
        rationale: "Discovered active founders. Deploy Social Patrol.",
      },
      signalsBaseUrl: "http://localhost:3010",
    });

    expect(markdown).toContain("# Signals Orchestrator Handoff Brief");
    expect(markdown).toContain("run_test_123");
    expect(markdown).toContain("Network Snowball");
    expect(markdown).toContain("- `c1`");
    expect(markdown).toContain("- `c2`");
    expect(markdown).toContain("Recommended Next Action:** `patrol`");
    expect(markdown).toContain("Discovered active founders. Deploy Social Patrol.");
    expect(markdown).toContain("TEARDOWN & RESOURCE RELEASE PROTOCOL");
    expect(markdown).toContain("dispatch_follow_on_workflow");
    expect(markdown).toContain("\nbash .claude/skills/realtimex-signals/scripts/run-signals-pp-cli.sh health\n");
    expect(markdown).toContain("schedules release of this orchestrator terminal session");
    expect(markdown).toContain("When RealTimeX runs on another computer than Signals, Signals stops no browser session.");
  });

  /** The example call as an agent finds it in the brief. */
  const exampleIn = (markdown: string) => {
    const calls = markdown.split("\n").filter((line) => line.includes('"tool"'));
    expect(calls).toHaveLength(1);
    return JSON.parse(/^\s*`(\{.*\})`$/.exec(calls[0]!)![1]!) as { tool: string; input: Record<string, unknown> };
  };

  it.each([
    ["nurture", "contact_nurture"],
    ["patrol", "social_patrol"],
    ["profile_pipeline", "profile_pipeline"],
    ["review", "profile_pipeline"],
  ] as const)("shows a call for %s that the tool accepts as it is written (#812)", (suggestedAction, followOnAction) => {
    const { tool, input } = exampleIn(buildOrchestratorBriefMarkdown({
      eventPayload: samplePayload, routingRecommendation: { suggestedAction, rationale: "Because." },
    }));
    expect(AGENT_TOOLS[tool as keyof typeof AGENT_TOOLS].schema).toBe(dispatchFollowOnWorkflowSchema);
    // Strict: the tool itself drops a field that it doesn't know without a word.
    expect(dispatchFollowOnWorkflowSchema.strict().parse(input)).toEqual({
      parentWorkflowRunId: "run_test_123", followOnAction, contactIds: ["c1", "c2"],
    });
  });

  it("has every contact in the call, and says how many a run of the profile pipeline takes", () => {
    const createdContactIds = Array.from({ length: 60 }, (_, index) => `c${index}`);
    const brief = (suggestedAction: "profile_pipeline" | "nurture") => buildOrchestratorBriefMarkdown({
      eventPayload: { ...samplePayload, createdContactIds }, routingRecommendation: { suggestedAction, rationale: "Because." },
    });
    expect(exampleIn(brief("profile_pipeline")).input.contactIds).toEqual(createdContactIds);
    expect(brief("profile_pipeline")).toContain("a run takes at most 50. With more, the answer names the rest in `contactsNotPassedOn`");
    expect(exampleIn(brief("nurture")).input.contactIds).toEqual(createdContactIds);
  });

  it("formats relative brief path correctly", () => {
    expect(orchestratorEventBriefRelativePath("run_abc")).toBe("orchestrator-events/run_abc/brief.md");
  });

  it("formats routing messages with @file reference", () => {
    const message = buildOrchestratorBriefRoutingMessage({
      runId: "run_test_123",
      templateName: "Network Snowball",
      suggestedAction: "patrol",
    });

    expect(message).toContain("Signals orchestrator handoff -> Network Snowball (run_test_123)");
    expect(message).toContain("Event: workflow.completed");
    expect(message).toContain("Recommendation: patrol");
    expect(message).toContain("File: @orchestrator-events/run_test_123/brief.md");
  });
});
