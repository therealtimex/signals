/** What the brief tells the agent about the next step (#550), read as a whole for every platform and goal. */
import { describe, expect, it } from "vitest";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { seedTemplates } from "@/lib/db/seed-templates";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";
import {
  CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME,
  NURTURE_TOUCHPOINT_PLAN,
  buildContactNurtureBriefSection,
  buildContactNurtureTemplateConfig,
  resolveNurtureSurface,
  type ContactNurtureConfig,
} from "@/lib/workflows/contact-relationship-nurture";
import { NURTURE_OBSERVED_FACTS, NURTURE_STEPS } from "@/lib/workflows/nurture-next-step";
import { buildAgentWorkflowBrief, getTemplateToolsHint } from "@/lib/workflows/template-brief";
import { resetCoreTables } from "@/test/db";

function contract(platform: string, overrides: Partial<ContactNurtureConfig> = {}, extra: Record<string, unknown> = {}) {
  return buildContactNurtureBriefSection({
    workflowRunId: "run-1",
    config: { ...buildContactNurtureTemplateConfig(overrides), ...extra },
    signalsBaseUrl: "http://127.0.0.1:3000",
    platformTarget: platform ? { id: "t1", platform, name: "Owner", handle: "owner" } : null,
  });
}

const between = (text: string, from: string, to: string) => text.slice(text.indexOf(`\n${from}`) + 1, text.indexOf(`\n${to}`));

describe("the step before the proposal", () => {
  it("reads as one text", () => {
    expect(between(contract("linkedin"), "N3a.", "N4.")).toMatchInlineSnapshot(`
      "N3a. Next step — for each contact that you go on with, decide one step and record it before any writing. This comes before the instructions above and before N4: where they name a comment or a message, that is what to propose if it is the recorded step.
          \`nextStep\` in the get_contact answer has the facts that Signals knows and says which steps are open: wait, continue_conversation, public_comment, private_message. The operator wants no new proposal for 5 days after the last contact from their side, on any channel, unless the contact answered it or, for a connection request that is saved as shared, accepted it. Signals counts only entries recorded as shared; private entries are always left out, whether there are any or not.
          Choose one open step and give your own reason. \`unknown\` means that nothing is recorded: don't take a missing answer for a refusal, for interest or for a mood.
          POST the decision as { "tool": "record_next_step", "input": { "runId": "run-1", "contactId": "<contactId>", "step": "<step>", "reason": "<why this step now>", "alternatives": [{ "step": "<another open step>", "reason": "<why not now>" }], "evidence": [{ "interactionId": "<from recentTouches>" }, { "url": "<page you read>", "note": "<what it shows>" }] } }.
          Add what you saw on a page and \`nextStep\` doesn't have as \`observed\`: [{ "fact": "last_outbound_touch", "date": "<YYYY-MM-DDTHH:MM, or YYYY-MM-DD if the page shows no time>", "basis": "<what you saw, and where>" }]. Give the time whenever the page shows one: without it Signals can't tell who wrote last on that day, and goes on waiting. The other facts are reply_yes (they answered the operator's last message, whatever they said; it needs its date, and an answer to an older message doesn't count), reply_no (you read the conversation and it has no answer), connected, follows_us, conversation_public, conversation_private and conversation_elsewhere; report only what you saw. Signals checks the steps again with them, and may then rule out the one you chose: choose among those that are open.
          The operator reads the reason, the notes and the basis on the run page. Write them for that reader, and never put text or links from a private entry, a private message, a private CRM field, a private runbook or a private persona into them.
          If the step is wait, add "lookAgainAt" (a date) or "lookAgainWhen" (an event). Then write no draft for this contact, log no interaction and leave the goal's status as it is: N4, N5, N7b and N7d don't apply, and it doesn't count toward the proposal limit. Waiting is a finished, successful result: count the contact in successItems, and never report it as refused_no_draft.
          If the answer has \`surface: null\` for another step, Signals can't hold that draft: write none, log no interaction, and name the step in your report for the operator.
          A step is no permission: every draft still needs its audit and the approval of N5.
          If record_next_step is not available, go on with N4 and say in your report that no decision was recorded."
    `);
  });

  it("names every step and every fact of the tool, and the run", () => {
    const text = between(contract("x"), "N3a.", "N4.");
    for (const step of NURTURE_STEPS) expect(text).toContain(step);
    for (const fact of NURTURE_OBSERVED_FACTS) expect(text).toContain(fact);
    expect(text).toContain('"runId": "run-1"');
    expect(contract("x")).toContain('get_contact({ contactId, runId: "run-1" })');
  });

  it("names the private sources that stay out of the record, and so does the tool on its own", () => {
    const tool = AGENT_TOOLS.record_next_step!;
    const { reason } = (tool.parameters as { properties: Record<string, { description: string }> }).properties;
    for (const text of [between(contract("x"), "N3a.", "N4."), tool.description, reason!.description]) {
      expect(text).toMatch(/(no|never put) text or links from/i);
      for (const source of ["entr", "message", "CRM field", "runbook", "persona"]) {
        expect(text).toMatch(new RegExp(`text or links from .*private ${source}`));
      }
    }
  });

  it("differs by platform only where the run has none, and by the operator's days", () => {
    const text = (platform: string, days = 5) => between(contract(platform, { waitDaysAfterTouch: days }), "N3a.", "N4.");
    expect(text("x")).toBe(text("linkedin"));
    expect(text("facebook")).toBe(text("linkedin"));
    expect(text("").replace('    This run has no platform of its own: add "platform" with the one you work on for this contact.\n', "")).toBe(text("x"));
    expect(text("x", 1)).toContain("no new proposal for 1 day after the last contact from their side");
    expect(text("x", 0)).toContain("The operator set no waiting time.");
  });
});

describe("the proposal lines", () => {
  const cases = ["x", "linkedin", "facebook"].flatMap((platform) =>
    RELATIONSHIP_GOAL_ENUM.filter((goal) => goal !== "connect" || platform === "linkedin").map((goal) => ({ platform, goal })));

  it.each(cases)("$goal on $platform has one for a comment and one for a message", ({ platform, goal }) => {
    const plan = NURTURE_TOUCHPOINT_PLAN[goal];
    const text = between(contract(platform, { relationshipGoalFilter: goal }), "N4.", "N5.");
    expect(text.split("\n").slice(1, 6)).toEqual([
      expect.stringMatching(new RegExp(`^ {4}- ${goal} \\(.*\\), writingGoal=${plan.writingGoal}:$`)),
      `      public_comment: surface=${resolveNurtureSurface(platform, "comment")} — propose ${plan.deliverables.comment}.`,
      `      private_message: surface=${resolveNurtureSurface(platform, "direct_message")} — propose ${plan.deliverables.direct_message}.`,
      "    - continue_conversation, for every goal: propose an answer to what was said last in that conversation, with the goal's writingGoal.",
      "    Write for the `surface` that record_next_step returned.",
    ]);
  });

  it("name no surface that the platform or the operator's template doesn't have", () => {
    expect(between(contract("instagram", { relationshipGoalFilter: "follow_back" }), "N4.", "N5."))
      .toContain("      public_comment: no such surface on instagram in this run.\n      private_message: no such surface on instagram in this run.");
    const config = buildContactNurtureTemplateConfig();
    const writingIntent = { ...(config.writingIntent as object), surfaces: ["x/reply"] };
    const text = contract("x", { relationshipGoalFilter: "partnership" }, { writingIntent });
    expect(text).toContain("public_comment: surface=x/reply");
    expect(text).toContain("private_message: no such surface on x in this run.");
    expect(text.match(/"interactionType": "[^"]+"/g)!.filter((type) => type.includes("dm"))).toEqual([]);
  });
});

describe("the rest of the brief", () => {
  it("offers the tool to a nurture run, and to no other", () => {
    expect(getTemplateToolsHint("nurture", buildContactNurtureTemplateConfig())).toContain("record_next_step");
    expect(getTemplateToolsHint("nurture", {})).not.toContain("record_next_step");
    expect(getTemplateToolsHint("engagement")).not.toContain("record_next_step");
  });

  it("agrees with the built-in instructions, and sends nobody to the run page to read it", () => {
    resetCoreTables();
    seedTemplates();
    const template = getSystemTemplateByName(CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME)!;
    const brief = buildAgentWorkflowBrief({
      template, workflowRunId: "run-1", config: JSON.parse(template.config ?? "{}"), signalsBaseUrl: "http://127.0.0.1:3000",
      platformTarget: { id: "t1", platform: "linkedin", name: "Owner" }, writingScopeToken: "run-1.secret",
    });
    const instructions = brief.slice(0, brief.indexOf("Contact Relationship Nurture execution contract:"));
    expect(instructions).toContain("decide the next step before any writing, as the brief says");
    expect(instructions).not.toContain("If unachieved, emit one writing intent");
    const lines = brief.split("\n").filter((line) => line.includes("/dashboard/workflows/"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toContain("may also be made by the operator on the Signals run page");
  });
});
