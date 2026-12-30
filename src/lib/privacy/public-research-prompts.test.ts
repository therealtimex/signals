import { describe, expect, it } from "vitest";
import { SEED_TEMPLATES } from "@/lib/db/seed-templates";
import { CONTACT_DATA_TAG, generateGoalTactic } from "@/lib/personas/goal-tactics";
import { buildRunbookResearchBrief, cappedContactFacts } from "@/lib/runbook/research-brief";
import { buildAgentWorkflowBrief } from "@/lib/workflows/template-brief";

/** Every prompt that can lead to a web search names public handles only (#743). */

const PHONE = "+1 555 010 0222";
const DIGITS = "15550100222";
const EMAIL = "robin@example.com";
const RULE = "Never put a person's phone number or their email address, whole or masked, into a web search";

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
        contactId: "contact-robin", goal: "connect", name: "Robin +1 555 ••• ••22", title: `Baker, ${PHONE}`, company: `Acme ${EMAIL}`, location: `London ${PHONE}`,
        bio: `Write to ${EMAIL}`, org: { name: `Acme ${PHONE}`, domain: "acme.example" }, primaryChannel: { channel: DIGITS, marked: true },
        identities: [
          { platform: "telegram", handle: "robin_private", bio: null, location: null },
          { platform: "telegram", handle: DIGITS, bio: null, location: null },
          { platform: "x", handle: "RobinSample", bio: `Baker ${EMAIL}`, location: `Leeds ${PHONE}` },
        ],
      },
    } as unknown as Parameters<typeof cappedContactFacts>[0]);
    expect(facts).toMatchObject({ name: "Robin", title: "Baker", company: "Acme", location: "London", org: { name: "Acme" }, primaryChannel: null });
    expect((facts.identities as unknown[])[2]).toMatchObject({ bio: "Baker", location: "Leeds" });
    expect((facts.identities as { handle: string | null }[]).map(({ handle }) => handle)).toEqual([null, null, "RobinSample"]);
    expect(facts.primaryChannelOptions).toEqual(["x"]);
    expect(JSON.stringify(facts)).not.toMatch(/555|robin@example|robin_private/);
  });

  it.each([["telegram", null, ["x"]], ["x", { channel: "robin_two", marked: true }, ["robin_one", "robin_two", "telegram"]]])(
    "the facts name the main channel by a platform or a public handle: two accounts on %s", (platform, primaryChannel, options) => {
      const other = platform === "x" ? "telegram" : "x";
      const facts = cappedContactFacts({
        evidence: {
          name: "X user 568879807", primaryChannel: { channel: "robin_two", marked: true },
          identities: [[platform, "robin_one"], [platform, "robin_two"], [other, "robin_three"]].map(([name, handle]) => ({ platform: name, handle, bio: null, location: null })),
        },
      } as unknown as Parameters<typeof cappedContactFacts>[0]);
      expect(facts).toMatchObject({ name: "(name not known)", primaryChannel, primaryChannelOptions: options });
    },
  );

  it.each([[`Robin ${PHONE}`, "Hi Robin, "], [PHONE, "Hi, "], [EMAIL, "Hi, "], ["X user 568879807", "Hi, "]])(
    "the proposed note of a connect goal greets %s with %j", (name, greeting) => {
      const tactic = generateGoalTactic({ id: "c", name, platform: "linkedin", platformHandle: "in/robin-sample" }, { interests: ["Baking"] }, "connect")!;
      expect(tactic.suggestedDraft).toBe(`${greeting}I'd like to connect about Baking.`);
      expect(tactic.agentPrompt).not.toMatch(/555|robin@example|X user/);
    },
  );

  it("the brief of a contact runbook has the rule", () => {
    const job = { id: "job-743", contactId: "contact-robin", goal: "connect", promptVersion: 2, evidence: {} };
    expect(buildRunbookResearchBrief(job as unknown as Parameters<typeof buildRunbookResearchBrief>[0], "http://127.0.0.1:3010")).toContain(RULE);
  });

  it("a goal prompt to copy has the rule; a run has it in its brief", () => {
    const prompt = (dispatched: boolean) =>
      generateGoalTactic({ id: "c", name: "Robin", platform: "x", platformHandle: "RobinSample" }, { interests: ["Baking"] }, "follow_back", { dispatched })!.agentPrompt;
    expect(prompt(false)).toContain(RULE);
    expect(prompt(true)).not.toContain(RULE);
  });

  it("a relationship goal's prompt names public handles only", () => {
    const data = (platform: string | null, platformHandle: string) => {
      const prompt = generateGoalTactic({ id: "c", name: `Robin ${PHONE}`, company: `Acme ${EMAIL}`, platform, platformHandle }, { interests: ["Baking"] }, "follow_back")!.agentPrompt;
      return JSON.parse(prompt.split(`<${CONTACT_DATA_TAG}>`)[1]!.split(`</${CONTACT_DATA_TAG}>`)[0]!) as Record<string, unknown>;
    };
    expect(data("x", "RobinSample")).toMatchObject({ name: "Robin", handle: "@RobinSample", company: "Acme" });
    expect(data(null, "RobinSample")).toMatchObject({ handle: "@RobinSample" });
    for (const [platform, handle] of [["whatsapp", PHONE], ["gmail", EMAIL], ["telegram", "robin_private"], ["x", DIGITS]]) {
      expect(data(platform!, handle!), platform).not.toHaveProperty("handle");
    }
  });
});
