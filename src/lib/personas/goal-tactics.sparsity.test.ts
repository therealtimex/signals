import { describe, expect, it } from "vitest";
import { generateGoalTactic, type GoalTactic } from "@/lib/personas/goal-tactics";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";

const sparseContact = {
  id: "sparse-contact",
  name: "Sam Sparse",
  firstName: "Sam",
  company: "SparseCo",
  platform: "linkedin",
  platformHandle: "sam-sparse",
  completenessScore: 26,
  identities: [
    {
      platform: "linkedin",
      platformHandle: "sam-sparse",
      postsCount: 0,
      metricSnapshotAt: null,
      isPrimary: true,
    },
  ],
  seenPosts: [],
  interactions: [],
};

const thinPersona = {
  archetype: null,
  tone: null,
  summary: null,
  interests: [],
  conversionTriggers: [],
  engagementFormats: [],
  confidence: 0.3,
};

function tacticText(tactic: GoalTactic | null): string {
  expect(tactic).not.toBeNull();
  return [
    tactic!.headline,
    tactic!.strategy,
    ...tactic!.recommendedActions,
    tactic!.suggestedDraft,
    tactic!.agentPrompt,
  ].join("\n");
}

describe("generateGoalTactic with sparse evidence (#733)", () => {
  it.each(RELATIONSHIP_GOAL_ENUM)("%s emits no placeholder text or draft", (goal) => {
    const tactic = generateGoalTactic(sparseContact, thinPersona, goal);
    const text = tacticText(tactic);

    expect(tactic!.suggestedDraft).toBe("");
    expect(text).not.toContain("their core domain");
    expect(text).not.toContain("their project");
    expect(text).not.toContain("Great work scaling");
    expect(text).not.toContain("Fascinating approach");
    expect(text).not.toContain("loved your recent point");
    expect(text).not.toContain("seeing great alignment");
  });

  it("grounds a rich-profile draft in a real seen post", () => {
    const seenPost = {
      id: "seen-1",
      url: "https://x.com/sam/example-post",
      excerpt: "We shipped a public CRM writeback loop for agent teams.",
      platform: "x",
      seenAt: 1_800_000_000,
      scope: "shared" as const,
    };
    const tactic = generateGoalTactic(
      {
        ...sparseContact,
        platform: "x",
        platformHandle: "samsparse",
        completenessScore: 82,
        seenPosts: [seenPost],
      },
      {
        ...thinPersona,
        confidence: 0.82,
        interests: ["Agent CRM writebacks (seen post sp1)"],
      },
      "follow_back",
    );

    expect(tactic).not.toBeNull();
    expect(tactic!.suggestedDraft).toContain("public CRM writeback loop");
    expect(tactic!.suggestedDraft).not.toContain("Great work scaling");
    expect(tactic!.suggestedDraft).not.toContain("their core domain");
  });
});
