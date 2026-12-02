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

  it("still cites a conversion trigger the persona has", () => {
    const tactic = generateGoalTactic(
      contact,
      { ...thinPersona, conversionTriggers: ["Early access to tooling"] },
      "follow_back",
    );
    expect(tactic!.strategy).toContain("Yuri responds to Early access to tooling.");
  });
});
