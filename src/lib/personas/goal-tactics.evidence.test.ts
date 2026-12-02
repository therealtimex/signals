import { describe, expect, it } from "vitest";
import { generateGoalTactic, type GoalTactic } from "@/lib/personas/goal-tactics";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";

// #593: a thin-evidence persona (generate_persona on import fields only) and a LinkedIn contact.
const contact = {
  id: "c593",
  name: "Yuri Probe",
  firstName: "Yuri",
  company: "Probe Labs",
  platform: "linkedin",
  platformHandle: "yprobe",
};

const thinPersona = {
  archetype: "Unknown from available evidence",
  tone: "Unknown from available evidence",
  summary: "Founder at Probe Labs",
  interests: ["Unknown", "Developer tools"],
  conversionTriggers: [],
  engagementFormats: [],
};

function allText(tactic: GoalTactic | null): string {
  expect(tactic).not.toBeNull();
  return [
    tactic!.headline,
    tactic!.strategy,
    ...tactic!.recommendedActions,
    tactic!.suggestedDraft,
    tactic!.agentPrompt,
  ].join("\n");
}

describe("generateGoalTactic uses only persona evidence (#593)", () => {
  it.each(RELATIONSHIP_GOAL_ENUM)("%s pastes no unknown-evidence placeholder", (goal) => {
    const text = allText(generateGoalTactic(contact, thinPersona, goal));
    expect(text).not.toMatch(/unknown/i);
    expect(text).not.toContain("available evidence");
  });

  it.each(RELATIONSHIP_GOAL_ENUM)("%s claims no conversion trigger the persona doesn't have", (goal) => {
    const text = allText(generateGoalTactic(contact, thinPersona, goal));
    expect(text).not.toContain("shared technical interests");
    expect(text).not.toMatch(/responds to|is motivated by|values |goal of |tracking |focusing on |emphasizing /);
  });

  it("falls back to a neutral tone and keeps the interests the persona does have", () => {
    const tactic = generateGoalTactic(contact, thinPersona, "follow_back");
    expect(tactic!.recommendedActions[1]).toContain("in a thoughtful and authentic tone");
    expect(tactic!.recommendedActions[1]).toContain("Developer tools");
  });

  // R3 (verify r31): tones the verifier saw pasted, and one real tone the old pattern dropped.
  it.each([
    "Cannot be determined from available data",
    "Neutral (limited evidence)",
    "Indeterminate",
    "Not determinable",
  ])("drops the missing-evidence tone %j", (tone) => {
    const tactic = generateGoalTactic(contact, { ...thinPersona, tone }, "follow_back");
    expect(allText(tactic)).not.toContain(tone);
    expect(tactic!.recommendedActions.join("\n")).toContain("thoughtful and authentic tone");
  });

  // #609 review: more ways a model says the evidence is missing.
  it.each([
    "Undetermined",
    "Undefined",
    "Unable to determine from the posts",
    "Not enough information",
    "Not provided",
    "No data",
    "Limited information",
  ])("drops the missing-evidence tone %j", (tone) => {
    const tactic = generateGoalTactic(contact, { ...thinPersona, tone }, "follow_back");
    expect(allText(tactic)).not.toContain(tone);
    expect(tactic!.recommendedActions.join("\n")).toContain("thoughtful and authentic tone");
  });

  it.each(["No-nonsense, direct", "Data-driven and concise", "Not afraid of jargon"])(
    "keeps the real tone %j",
    (tone) => {
      const tactic = generateGoalTactic(contact, { ...thinPersona, tone }, "follow_back");
      expect(allText(tactic)).toContain(tone);
    },
  );

  it("keeps a real tone that starts with \"none\" followed by a hyphen", () => {
    const tactic = generateGoalTactic(contact, { ...thinPersona, tone: "None-too-formal, playful" }, "follow_back");
    expect(allText(tactic)).toContain("None-too-formal, playful");
  });

  // #609 review: the repost plan says only what the spotlight does, not why the contact would act.
  it.each([{ conversionTriggers: [] as string[] }, { conversionTriggers: ["Early access to tooling"] }])(
    "repost_amplification attributes no incentive to the contact (triggers $conversionTriggers)",
    ({ conversionTriggers }) => {
      const tactic = generateGoalTactic(contact, { ...thinPersona, conversionTriggers }, "repost_amplification");
      expect(tactic!.strategy).not.toMatch(/incentive|social proof/i);
      expect(tactic!.strategy).toContain("Highlighting Probe Labs in a curated teardown or spotlight can showcase it to @yprobe's audience.");
    },
  );

  it("still cites a conversion trigger the persona has", () => {
    const tactic = generateGoalTactic(
      contact,
      { ...thinPersona, conversionTriggers: ["Early access to tooling"] },
      "follow_back",
    );
    expect(tactic!.strategy).toContain("Yuri responds to Early access to tooling.");
  });
});
