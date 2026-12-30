import { describe, expect, it } from "vitest";
import { SEED_TEMPLATES } from "@/lib/db/seed-templates";
import { CONTACT_DATA_TAG, generateGoalTactic } from "@/lib/personas/goal-tactics";
import { cappedContactFacts } from "@/lib/runbook/research-brief";
import { buildAgentWorkflowBrief } from "@/lib/workflows/template-brief";

/** Every prompt that can lead to a web search names public handles only (#743). */

const PHONE = "+1 555 010 0222";
const DIGITS = "15550100222";
const EMAIL = "robin@example.com";
const RULE = "Never put a phone number or an email address of a person, whole or masked, into a web search";

describe("other prompts that lead to a search", () => {
  it("every workflow brief has the rule", () => {
    const text = buildAgentWorkflowBrief({
      template: { id: "t", name: "Own workflow", description: null, templateType: "enrichment", platform: null, systemPrompt: null, targetPersona: null },
      workflowRunId: "run-743", config: {}, signalsBaseUrl: "http://127.0.0.1:3010",
    });
    expect(text).toContain(RULE);
  });

  it.each([[`Robin Sample ${PHONE}`, "Robin Sample"], [EMAIL, "(name not known)"], ["Robin Sample", "Robin Sample"]])(
    "the brief of a goal run shows the contact's name %s as %s", (targetContactName, shown) => {
      const config = { targetContactId: "contact-robin", targetContactName };
      const text = buildAgentWorkflowBrief({
        template: { id: "t", name: "Nurture", description: null, templateType: "nurture", platform: null, systemPrompt: null, targetPersona: null },
        workflowRunId: "run-743", config, signalsBaseUrl: "http://127.0.0.1:3010",
      });
      expect(text).toContain(`"targetContactName": "${shown}"`);
      expect(config.targetContactName).toBe(targetContactName);
    },
  );

  it.each(["Contact Web Research", "Enrich Low-Score Contacts", "Fill Email Gaps"])("the built-in prompt of %s says so, too", (name) => {
    expect(SEED_TEMPLATES.find((seed) => seed.name === name)?.systemPrompt).toMatch(/never (search )?(for|with) a phone number or an email address/i);
  });

  it("the facts of a contact runbook have public handles only", () => {
    const facts = cappedContactFacts({
      evidence: {
        contactId: "contact-robin", goal: "connect", name: "Robin +1 555 ••• ••22", title: `Baker, ${PHONE}`, company: "Acme", location: null,
        bio: `Write to ${EMAIL}`, org: { name: `Acme ${PHONE}`, domain: "acme.example" }, primaryChannel: { channel: DIGITS, marked: true },
        identities: [
          { platform: "telegram", handle: "robin_private", bio: null, location: null },
          { platform: "telegram", handle: DIGITS, bio: null, location: null },
          { platform: "x", handle: "RobinSample", bio: null, location: null },
        ],
      },
    } as unknown as Parameters<typeof cappedContactFacts>[0]);
    expect(facts).toMatchObject({ name: "Robin", title: "Baker", company: "Acme", org: { name: "Acme" }, primaryChannel: null });
    expect((facts.identities as { handle: string | null }[]).map(({ handle }) => handle)).toEqual([null, null, "RobinSample"]);
    expect(JSON.stringify(facts)).not.toMatch(/555|robin@example/);
  });

  it("a relationship goal's prompt names public handles only", () => {
    const data = (platform: string, platformHandle: string) => {
      const prompt = generateGoalTactic({ id: "c", name: `Robin ${PHONE}`, company: `Acme ${EMAIL}`, platform, platformHandle }, { interests: ["Baking"] }, "follow_back")!.agentPrompt;
      return JSON.parse(prompt.split(`<${CONTACT_DATA_TAG}>`)[1]!.split(`</${CONTACT_DATA_TAG}>`)[0]!) as Record<string, unknown>;
    };
    expect(data("x", "RobinSample")).toMatchObject({ name: "Robin", handle: "@RobinSample", company: "Acme" });
    for (const [platform, handle] of [["whatsapp", PHONE], ["gmail", EMAIL], ["telegram", "robin_private"], ["x", DIGITS]]) {
      expect(data(platform!, handle!), platform).not.toHaveProperty("handle");
    }
  });
});
