import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { listAgentToolsManifest } from "@/lib/agent-tools/registry";
import { AgentToolError } from "@/lib/agent-tools/types";
import { INTERACTION_TYPES } from "@/lib/db/interaction-types";
import { createContact } from "@/lib/db/queries/contacts";
import {
  buildContactNurtureBriefSection,
  buildContactNurtureTemplateConfig,
} from "@/lib/workflows/contact-relationship-nurture";
import { resetCoreTables } from "@/test/db";

async function invokeError(input: unknown): Promise<AgentToolError> {
  try {
    await invokeAgentTool("log_interaction", input);
  } catch (error) {
    if (error instanceof AgentToolError) return error;
    throw error;
  }
  throw new Error("log_interaction did not throw");
}

describe("log_interaction interaction types (#593)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("lists the accepted interactionType values in the tool schema", () => {
    const tool = listAgentToolsManifest().tools.find((candidate) => candidate.name === "log_interaction");
    const property = (tool?.parameters as { properties: Record<string, { enum?: string[] }> })
      .properties.interactionType;
    expect(property?.enum).toEqual([...INTERACTION_TYPES]);
  });

  it.each(["observation", "post_seen", "linkedin_comment"])(
    "answers VALIDATION_ERROR naming the allowed values for %s, not EXECUTION_ERROR",
    async (interactionType) => {
      const contact = createContact({ name: "Typed Contact" });

      const error = await invokeError({ contactId: contact.id, interactionType, summary: "probe" });

      expect(error.code).toBe("VALIDATION_ERROR");
      const message = JSON.stringify(error.details);
      expect(message).toContain(interactionType);
      for (const allowed of INTERACTION_TYPES) expect(message).toContain(`'${allowed}'`);
    },
  );

  // L7: every type the tool accepted before still succeeds.
  it.each([...INTERACTION_TYPES])("still logs %s", async (interactionType) => {
    const contact = createContact({ name: "Typed Contact" });

    const result = await invokeAgentTool("log_interaction", { contactId: contact.id, interactionType }) as {
      interactionType: string;
    };

    expect(result.interactionType).toBe(interactionType);
  });

  it.each(["x", "linkedin", "facebook"] as const)(
    "the %s nurture contract tells the agent to log only accepted types",
    (platform) => {
      const brief = buildContactNurtureBriefSection({
        workflowRunId: "run-types",
        config: buildContactNurtureTemplateConfig({ targetId: `tgt_${platform}` }),
        signalsBaseUrl: "http://127.0.0.1:3000",
        platformTarget: { id: `tgt_${platform}`, platform, name: "Owner", handle: "owner" },
      });

      const types = [...brief.matchAll(/"interactionType": "([^"]+)"/g)].map((match) => match[1]);
      expect(types.length).toBeGreaterThan(0);
      for (const type of types) expect(INTERACTION_TYPES).toContain(type);
    },
  );
});
