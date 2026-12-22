import { describe, expect, it } from "vitest";
import { computeGoalTacticReadiness, generateGoalTactic, type GoalTactic } from "@/lib/personas/goal-tactics";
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

    expect(tactic!.readiness).toBe("thin_evidence");
    expect(tactic!.suggestedDraft).toBe("");
    expect(text).not.toContain("their core domain");
    expect(text).not.toContain("their project");
    expect(text).not.toContain("Great work scaling");
    expect(text).not.toContain("Fascinating approach");
    expect(text).not.toContain("loved your recent point");
    expect(text).not.toContain("seeing great alignment");
  });

  it("reports no_goal without inventing a default relationship goal", () => {
    expect(computeGoalTacticReadiness({ ...sparseContact, relationshipGoal: null }, thinPersona, null)).toBe("no_goal");
    expect(computeGoalTacticReadiness(sparseContact, thinPersona, "not_a_goal")).toBe("no_goal");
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
    expect(tacticText(tactic)).toContain("Agent CRM writebacks");
    expect(tacticText(tactic)).not.toContain("seen post sp1");
  });

  it("marks warm-up steps already recorded in recent interactions", () => {
    const interactions = [
      { interactionType: "like", direction: "outbound", occurredAt: 1_800_000_010 },
      { interactionType: "comment", direction: "outbound", occurredAt: 1_800_000_020 },
      { interactionType: "follow", direction: "outbound", occurredAt: 1_800_000_030 },
    ];
    const tactic = generateGoalTactic(
      {
        ...sparseContact,
        completenessScore: 82,
        interactions,
      },
      {
        ...thinPersona,
        confidence: 0.82,
        interests: ["Agent CRM writebacks"],
      },
      "follow_back",
    );

    expect(tactic!.readiness).toBe("ready");
    expect(tactic!.recommendedActions[0]).toContain("already done");
    expect(tactic!.recommendedActions[1]).toContain("already done");
    expect(tactic!.recommendedActions[2]).toContain("already done");
  });

  it("counts recorded public touches before warm conversation outreach", () => {
    const tactic = generateGoalTactic(
      {
        ...sparseContact,
        completenessScore: 82,
        interactions: [
          { interactionType: "like", direction: "outbound", occurredAt: 1_800_000_010 },
          { interactionType: "comment", direction: "outbound", occurredAt: 1_800_000_020 },
          { interactionType: "dm", direction: "outbound", occurredAt: 1_800_000_030 },
        ],
      },
      {
        ...thinPersona,
        confidence: 0.82,
        interests: ["Agent CRM writebacks"],
      },
      "warm_conversation",
    );

    expect(tactic!.recommendedActions[0]).toContain("2 of at least 2");
    expect(tactic!.recommendedActions[1]).toContain("already done");
  });



  it("keeps local-only interactions out of the shared tactic but permits them for a local persona", () => {
    const contact = {
      ...sparseContact,
      completenessScore: 82,
      interactions: [
        {
          interactionType: "follow",
          direction: "outbound",
          platform: "linkedin",
          occurredAt: 1_800_000_010,
          scope: "local_only" as const,
        },
      ],
    };

    const shared = generateGoalTactic(contact, { confidence: 0.82, interests: ["CRM writebacks"], scope: "shared" }, "follow_back");
    expect(shared!.recommendedActions[2]).not.toContain("already done");

    const local = generateGoalTactic(contact, { confidence: 0.82, interests: ["CRM writebacks"], scope: "local_only" }, "follow_back");
    expect(local!.recommendedActions[2]).toContain("already done");
  });

  it("keeps a local-only seen post out of shared copy but allows it for a local persona", () => {
    const seenPost = {
      url: "https://x.com/sam/private-post",
      excerpt: "Private evidence about a CRM writeback launch.",
      platform: "x",
      seenAt: 1_800_000_000,
      scope: "local_only" as const,
    };
    const contact = {
      ...sparseContact,
      completenessScore: 82,
      seenPosts: [seenPost],
    };

    const shared = generateGoalTactic(contact, { confidence: 0.82, scope: "shared" }, "follow_back");
    expect(shared!.suggestedDraft).toBe("");

    const local = generateGoalTactic(contact, { confidence: 0.82, scope: "local_only" }, "follow_back");
    expect(local!.suggestedDraft).toContain("CRM writeback launch");
  });
});
