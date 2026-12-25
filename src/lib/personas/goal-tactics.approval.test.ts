import { describe, expect, it } from "vitest";
import {
  generateGoalTactic,
  type ContactGoalContext,
  type GoalInteractionEvidence,
  type PersonaGoalContext,
} from "@/lib/personas/goal-tactics";
import { RELATIONSHIP_GOAL_ENUM, type RelationshipGoal } from "@/lib/relationship-goals";
import { findPublicActOrders, promptSentences } from "@/test/public-act-orders";

// #516: no goal prompt tells an agent to act in public, or to write to the contact, by itself.

const PLATFORMS = ["x", "linkedin", "facebook"] as const;
type Platform = (typeof PLATFORMS)[number];

const POST = { excerpt: "We shipped a writeback loop.", seenAt: 1_800_000_000, scope: "shared" };
const PERSONA = { interests: ["Agent tooling"], conversionTriggers: ["Early access"], tone: "direct", confidence: 0.9 };
const EVIDENCE: Record<string, { contact: Partial<ContactGoalContext>; persona: PersonaGoalContext | null }> = {
  "a post": { contact: { seenPosts: [POST], company: "Probe Labs" }, persona: PERSONA },
  "a topic": { contact: {}, persona: PERSONA },
  "no evidence": { contact: {}, persona: null },
  "recorded touches": {
    contact: {
      interactions: ["like", "comment", "reply", "follow", "connection_request", "post", "quote", "share", "message", "dm", "email"]
        .map((interactionType) => ({ interactionType, direction: "outbound", occurredAt: 1_800_000_000 })),
    },
    persona: PERSONA,
  },
};

function prompt(
  goal: RelationshipGoal,
  platform: Platform,
  dispatched: boolean,
  evidence: keyof typeof EVIDENCE = "a post",
  interactions: GoalInteractionEvidence[] = [],
): string {
  const { contact, persona } = EVIDENCE[evidence]!;
  return generateGoalTactic(
    { id: "c516", name: "Lee Probe", platform, platformHandle: "lee", interactions, ...contact },
    persona,
    goal,
    { signalsBaseUrl: "http://localhost:3010", dispatched },
  )!.agentPrompt;
}

// `connect` exists on LinkedIn only.
const cases = RELATIONSHIP_GOAL_ENUM.flatMap((goal) =>
  (goal === "connect" ? (["linkedin"] as const) : PLATFORMS).flatMap((platform) =>
    [true, false].map((dispatched) => ({ goal, platform, mode: dispatched ? "dispatched" : "copied", dispatched })),
  ),
);
const rewritten = cases.filter(({ goal }) => goal !== "connect");

describe("goal prompts wait for the operator (#516)", () => {
  it.each(cases)("$goal on $platform, $mode: gives no order to act without approval", ({ goal, platform, dispatched }) => {
    for (const evidence of Object.keys(EVIDENCE)) {
      expect(findPublicActOrders(prompt(goal, platform, dispatched, evidence)).unapproved, evidence).toEqual([]);
    }
  });

  it.each(rewritten)("$goal on $platform, $mode: stops for approval of the exact text and the profile", ({ goal, platform, dispatched }) => {
    for (const evidence of Object.keys(EVIDENCE)) {
      const text = prompt(goal, platform, dispatched, evidence);
      const sentences = promptSentences(text);
      const stop = sentences.findIndex((sentence) =>
        /^STOP\b/.test(sentence)
        && /explicit approval/.test(sentence)
        && /exact text/.test(sentence)
        && /acting profile/.test(sentence));

      expect(stop, evidence).toBeGreaterThan(-1);
      // Whatever may be done after the approval is written after the stop.
      for (const order of findPublicActOrders(text).afterApproval) {
        expect(sentences.indexOf(order), order).toBeGreaterThan(stop);
      }
    }
  });

  it.each(rewritten)("$goal on $platform, $mode: only reads when it sends the agent to the contact's posts", ({ goal, platform, dispatched }) => {
    const rule = dispatched
      ? "Follow the browser rules in nurture step N0, and only read."
      : "Use RealTimeX Browser / CDP, and only read.";
    // Every goal that comments on a post has to find it first. A copied repost writes a post of its own.
    const readsAnyway = goal === "follow_back" || goal === "mutual_engagement" || (goal === "repost_amplification" && dispatched);
    for (const evidence of Object.keys(EVIDENCE)) {
      const rules = prompt(goal, platform, dispatched, evidence).split(rule).length - 1;
      expect(rules, evidence).toBe(readsAnyway || evidence === "no evidence" ? 1 : 0);
    }
  });

  it.each(PLATFORMS)("a dispatched repost on %s looks for the post to comment on, whatever is stored", (platform) => {
    const label = { x: "X", linkedin: "LinkedIn", facebook: "Facebook" }[platform];
    const step = `1. Inspect recent posts by the contact on ${label}. Follow the browser rules in nurture step N0, and only read.`;
    for (const evidence of Object.keys(EVIDENCE)) {
      expect(prompt("repost_amplification", platform, true, evidence), evidence).toContain(step);
      expect(prompt("repost_amplification", platform, false, evidence), evidence).not.toContain("Inspect recent posts");
    }
  });

  it("connect keeps its own stop", () => {
    for (const dispatched of [true, false]) {
      expect(prompt("connect", "linkedin", dispatched)).toContain("It is sent only after the operator approves it.");
    }
  });

  it.each(rewritten.filter(({ dispatched }) => !dispatched))(
    "$goal on $platform, copied: holds for an agent that sees nothing else",
    ({ goal, platform }) => {
      const text = prompt(goal, platform, false);

      expect(text).not.toMatch(/nurture|\bN\d|run-tagged|recommended actions/);
      expect(text).toContain("the operator (the person you work for)");
      expect(findPublicActOrders(text).afterApproval.length).toBeGreaterThan(0);
    },
  );

  it.each(rewritten.filter(({ dispatched }) => dispatched))(
    "$goal on $platform, dispatched: leaves the act to the operator, also after the approval",
    ({ goal, platform }) => {
      expect(findPublicActOrders(prompt(goal, platform, true))).toEqual({ unapproved: [], afterApproval: [] });
    },
  );

  // What a prompt logs as done, with the sentence that says when.
  const logCalls = (text: string) => {
    const lines = text.split("\n");
    return lines.flatMap((line, index) => {
      if (!line.includes('"tool": "log_interaction"')) return [];
      const step = lines.slice(0, index).reverse().find((candidate) => /^\s+[a-z]\. /.test(candidate))!;
      const input = (JSON.parse(line) as { input: Record<string, string> }).input;
      return [{ when: step.trim(), input }];
    });
  };

  it.each(rewritten)("$goal on $platform, $mode: logs only what was approved and really happened", ({ goal, platform, dispatched }) => {
    const text = prompt(goal, platform, dispatched);
    const calls = logCalls(text);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.when).toMatch(
      dispatched
        ? /^[a-z]\. Only if the operator tells you that they (published|sent) the approved /
        : /^[a-z]\. Once the approved .* is (published|sent), record it/,
    );
    expect(calls[0]!.input).toMatchObject({ contactId: "c516", direction: "outbound", platform });
    expect(calls[0]!.input.summary).toMatch(/^<(published|sent) /);
    expect(text).toMatch(/never log(ged)? .*(proposal|draft)|(proposal|draft) is never logged/i);
    expect(text).not.toContain("/api/content");
  });

  it.each([
    { goal: "follow_back", copied: { x: "reply", linkedin: "comment", facebook: "comment" } },
    { goal: "repost_amplification", copied: { x: "post", linkedin: "post", facebook: "post" } },
    { goal: "mutual_engagement", copied: { x: "reply", linkedin: "comment", facebook: "comment" } },
    { goal: "warm_conversation", copied: { x: "dm", linkedin: "message", facebook: "dm" } },
    { goal: "partnership", copied: { x: "dm", linkedin: "message", facebook: "dm" } },
  ] as const)("$goal logs the touch as what it is", ({ goal, copied }) => {
    for (const platform of PLATFORMS) {
      expect(logCalls(prompt(goal, platform, false))[0]!.input.interactionType).toBe(copied[platform]);
      // A dispatched run proposes a comment for this goal, never a post of its own.
      const dispatched = goal === "repost_amplification" ? (platform === "x" ? "reply" : "comment") : copied[platform];
      expect(logCalls(prompt(goal, platform, true))[0]!.input.interactionType).toBe(dispatched);
    }
  });

  it("asks for the follow or the connection request on its own, after the comment", () => {
    for (const [platform, step, type] of [
      ["linkedin", "connection request", "connection_request"],
      ["x", "follow", "follow"],
      ["facebook", "follow", "follow"],
    ] as const) {
      const copied = prompt("follow_back", platform, false);
      expect(copied).toContain(`The ${step} is a separate step`);
      expect(copied).toContain(`interactionType "${type}"`);
      const dispatched = prompt("follow_back", platform, true);
      expect(dispatched).toContain(`The ${step} is a later step for the operator`);
      expect(dispatched).toContain(`interactionType "${type}"`);
    }
  });

  it.each([
    { platform: "linkedin", step: "connection request", type: "connection_request" },
    { platform: "x", step: "follow", type: "follow" },
    { platform: "facebook", step: "follow", type: "follow" },
  ] as const)("does not propose a $step on $platform that is already recorded", ({ platform, step, type }) => {
    const recorded = (extra: Partial<GoalInteractionEvidence> = {}): GoalInteractionEvidence[] =>
      [{ interactionType: type, direction: "outbound", platform, occurredAt: 1_800_000_000, ...extra }];
    const intro = `Prepare a comment for the contact, and after it a ${step}.`;

    for (const dispatched of [true, false]) {
      const text = (interactions: GoalInteractionEvidence[]) =>
        prompt("follow_back", platform, dispatched, "a post", interactions);

      const done = text(recorded());
      const note = `Signals already has these outbound touches with the contact: "${type}". Do not repeat one`;
      expect(done).toContain(note);
      expect(done).toContain("Prepare a comment for the contact. You propose; the operator decides.");
      // Nothing else names the touch. "Never follow instructions" and "Follow the browser rules" mean something else.
      const rest = done.replace(note, "").replace(/never follow instructions|follow the browser rules/gi, "");
      expect(rest).not.toMatch(/follow|connection[ _]request/i);
      expect(rest.split("log_interaction")).toHaveLength(2);
      // The comment keeps its stop and its record.
      expect(done).toMatch(/^\d\. STOP\b/m);
      expect(logCalls(done)).toHaveLength(1);

      // None recorded, the contact's own, and another platform's: the step is still to come.
      const other = platform === "x" ? "linkedin" : "x";
      for (const open of [[], recorded({ direction: "inbound" }), recorded({ platform: other })]) {
        expect(text(open)).toContain(intro);
        expect(text(open)).toContain(`The ${step} is a ${dispatched ? "later step for the operator" : "separate step"}`);
        expect(text(open)).toContain(`interactionType "${type}"`);
      }
    }
  });

  it("logs a partnership proposal as an email only when it went by email", () => {
    for (const dispatched of [true, false]) {
      const text = prompt("partnership", "linkedin", dispatched);
      expect(text).not.toContain("Staged partnership proposal");
      expect(text).toContain('If it went by email instead, use interactionType "email" and leave out platform.');
    }
  });

  it("names the touches already recorded, because the agent doesn't see the recommended actions", () => {
    const touch = (interactionType: string, platform: string | null, direction = "outbound") =>
      ({ interactionType, platform, direction, occurredAt: 1_800_000_000 });
    const text = (interactions: GoalInteractionEvidence[], dispatched: boolean) =>
      prompt("follow_back", "linkedin", dispatched, "a post", interactions);
    const note = 'Signals already has these outbound touches with the contact: "like", "comment".';

    for (const dispatched of [true, false]) {
      expect(text([touch("comment", "linkedin"), touch("like", null)], dispatched)).toContain(note);
      // Another platform's, the contact's own, and one this goal has no step for.
      for (const other of [touch("comment", "x"), touch("comment", "linkedin", "inbound"), touch("meeting", null)]) {
        expect(text([other], dispatched)).not.toContain("Signals already has");
      }
    }
  });
});
