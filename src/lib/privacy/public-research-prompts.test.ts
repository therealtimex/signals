import { describe, expect, it } from "vitest";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { SEED_TEMPLATES } from "@/lib/db/seed-templates";
import { CONTACT_DATA_TAG, generateGoalTactic, type ContactGoalContext } from "@/lib/personas/goal-tactics";
import { RELATIONSHIP_GOAL_LABELS, type RelationshipGoal } from "@/lib/relationship-goals";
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

  it.each([
    ["Robin Sample", "Hi Robin, "], [`Robin Sample ${PHONE}`, "Hi Robin Sample, "], ["Robin 15550100222", "Hi Robin, "], [EMAIL, "Hi, "], ["X user 568879807", "Hi, "],
    ...[PHONE, "+49 711/123456", "0901 234 567", "(555) 010-0222", "+1 555 ••• ••22"].map((name) => [name, "Hi, "]),
  ])("a connect goal greets a stored contact named %s with %j", (name, greeting) => {
    const contact = getContactById(createContact({ name: name! }).id)!;
    const tactic = generateGoalTactic({ ...contact, platform: "linkedin", platformHandle: "in/robin-sample" }, { interests: ["Baking"] }, "connect")!;
    expect(tactic.suggestedDraft).toBe(`${greeting}I'd like to connect about Baking.`);
    const withPost = generateGoalTactic(
      { ...contact, platform: "linkedin", seenPosts: [{ excerpt: "Sourdough needs patience and a warm kitchen", seenAt: 1 }] as ContactGoalContext["seenPosts"] }, null, "connect",
    )!;
    expect(withPost.suggestedDraft).toMatch(new RegExp(`^${greeting}I saw your post “Sourdough`));
    const { name: shown } = JSON.parse(tactic.agentPrompt.split(`<${CONTACT_DATA_TAG}>`)[1]!.split(`</${CONTACT_DATA_TAG}>`)[0]!) as { name?: string };
    expect(shown).toBe(greeting === "Hi, " ? undefined : greeting.slice(3, -2));
  });

  it.each(Object.keys(RELATIONSHIP_GOAL_LABELS) as RelationshipGoal[])("no text of the tactic for %s has a number, an address or a private handle", (goal) => {
    for (const [platform, platformHandle] of [["linkedin", DIGITS], ["linkedin", EMAIL], ...(goal === "connect" ? [] : [["x", PHONE], ["whatsapp", PHONE], ["telegram", "robin_private"]])]) {
      for (const name of [`Robin Sample ${PHONE}`, PHONE, EMAIL]) {
        const contact = getContactById(createContact({ name, title: `Baker, ${PHONE}`, company: `Acme ${EMAIL}` }).id)!;
        const tactic = generateGoalTactic({ ...contact, platform, platformHandle }, { interests: ["Baking"], conversionTriggers: ["Early access"] }, goal)!;
        // The contact's own ID is random and can have these digits in it.
        expect(JSON.stringify(tactic).replaceAll(contact.id, "(ID)"), `${platform} ${name}`).not.toMatch(/555|0222|robin@example|robin_private/);
      }
    }
  });

  it.each([["gmail", EMAIL, "to Robin"], ["whatsapp", PHONE, "to Robin"], ["x", "RobinSample", "through @RobinSample"], ["x", null, "through Robin"]])(
    "a partnership goal with the %s account %s reaches out %s", (platform, platformHandle, channel) => {
      const tactic = generateGoalTactic({ id: "c", name: "Robin", platform, platformHandle }, { interests: ["Baking"] }, "partnership")!;
      expect(JSON.stringify(tactic)).toContain(`Reach out ${channel} with concrete mutual value and no invented alignment.`);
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
