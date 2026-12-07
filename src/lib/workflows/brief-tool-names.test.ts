/**
 * Guard (#614): every agent tool and every `log_interaction` type that a seeded template, a goal
 * tactic, or a workflow execution contract tells the agent to use must exist.
 *
 * The texts are collected wholesale — every seeded template's full run brief (with each optional
 * contract it can carry), and every goal tactic for every goal, platform and dispatch mode — so a
 * new template or contract is covered without editing this file.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { INTERACTION_TYPES } from "@/lib/db/interaction-types";
import { db } from "@/lib/db/client";
import { workflowTemplates } from "@/lib/db/schema";
import { seedTemplates } from "@/lib/db/seed-templates";
import { eq } from "drizzle-orm";
import { generateGoalTactic } from "@/lib/personas/goal-tactics";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";
import {
  TOOLS_BY_TYPE,
  WRITING_COMPOSITION_TOOLS,
  buildAgentWorkflowBrief,
} from "@/lib/workflows/template-brief";
import { CONTACT_WEB_RESEARCH_TOOLS } from "@/lib/workflows/contact-web-research";
import { NETWORK_SNOWBALL_TOOLS } from "@/lib/workflows/network-snowball";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import type { ContactWebResearchPreparedTarget } from "@/lib/workflows/contact-web-research-target";
import { resetCoreTables } from "@/test/db";

/**
 * Snake-case words the texts mention that are values, not tools. A new snake-case word in a tool
 * position that is neither a registered tool nor listed here fails the guard, so it has to be
 * classified.
 */
const NON_TOOL_WORDS = new Set<string>([
  ...RELATIONSHIP_GOAL_ENUM,
  // writing surfaces, consumers and Personality binding / approval states
  "direct_message",
  "contact_relationship_nurture",
  "auto_low_risk",
  "locked_explicit",
  "legacy_unbound",
  "source_stale",
  // result and status values reported back
  "already_merged",
  "merged_into_contact_id",
  "verify_uncertain",
]);

const SNAKE = String.raw`[a-z][a-z0-9]*(?:_[a-z0-9]+)+`;

/** Names a text presents as a tool: a JSON `tool` field, a call, or a quoted/verbed snake word. */
function collectToolMentions(text: string): string[] {
  const found: string[] = [];
  const unescaped = text.replace(/\\"/g, '"');
  for (const m of unescaped.matchAll(new RegExp(String.raw`"tool"\s*:\s*"(\w+)"`, "g"))) {
    found.push(m[1]!);
  }
  for (const m of unescaped.matchAll(new RegExp(String.raw`\b(${SNAKE})\(`, "g"))) {
    found.push(m[1]!);
  }
  for (const m of unescaped.matchAll(
    new RegExp(String.raw`\b(?:call|calls|calling|invoke|invokes|invoking|use|uses|using)\s+\x60?(${SNAKE})\b`, "gi"),
  )) {
    found.push(m[1]!);
  }
  for (const m of unescaped.matchAll(new RegExp(String.raw`\x60(${SNAKE})\x60`, "g"))) {
    found.push(m[1]!);
  }
  // The rendered tool hint: "invoke tools (a, b, c) via POST …". Every entry is a tool.
  for (const m of unescaped.matchAll(/\binvoke tools \(([^)]*)\)/g)) {
    found.push(...m[1]!.split(",").map((name) => name.trim()).filter(Boolean));
  }
  // Step sequences: "1. get_contact → 2. get_contact_arpp (…) → 3. RTX Browser triage → …". A step
  // that starts with a snake-case word names a tool; a prose step does not.
  for (const line of unescaped.split("\n")) {
    if (!line.includes("→")) continue;
    for (const step of line.split("→")) {
      const head = new RegExp(String.raw`^\s*(?:\d+\.\s*)?\x60?(${SNAKE})\b`).exec(step);
      if (head) found.push(head[1]!);
    }
  }
  return found;
}

/** Interaction types a text passes to `log_interaction`, in JSON or call form. */
function collectInteractionTypes(text: string): string[] {
  const unescaped = text.replace(/\\"/g, '"');
  return [...unescaped.matchAll(/"?interactionType"?\s*:\s*"([^"]+)"/g)].map((m) => m[1]!);
}

const researchTarget: ContactWebResearchPreparedTarget = {
  targetId: "target-linkedin",
  platform: "linkedin",
  source: "default",
  sessionName: "signals-publish",
  startUrl: "https://www.linkedin.com/in/someone",
  expectedHandle: "/in/someone",
  verifiedHandle: "/in/someone",
  leaseId: "lease-1",
  leaseExpiresAt: 1_800_000_000,
  preparedAt: 1_799_999_400,
};

const PLATFORMS = ["x", "linkedin", "facebook"] as const;

function seededBriefs(): { label: string; text: string }[] {
  seedTemplates();
  const templates = db.select().from(workflowTemplates).where(eq(workflowTemplates.isSystem, 1)).all();
  expect(templates.length).toBeGreaterThan(5);
  const texts: { label: string; text: string }[] = [];
  for (const template of templates) {
    texts.push({ label: `${template.name}: description`, text: template.description ?? "" });
    const base = parseTemplateConfig(template.config);
    const config = {
      ...base,
      contactId: "contact-1",
      targetContactId: "contact-1",
      taskId: "task-1",
      relationshipGoal: "follow_back",
    };
    for (const platform of [null, ...PLATFORMS]) {
      texts.push({
        label: `${template.name}: brief (${platform ?? "no target"})`,
        text: buildAgentWorkflowBrief({
          template,
          workflowRunId: "run-1",
          config,
          signalsBaseUrl: "http://127.0.0.1:3999",
          platformTarget: platform
            ? { id: `target-${platform}`, platform, name: "Acting", handle: "acting" }
            : null,
          writingScopeToken: "scope-token",
          contactWebResearchContext: {
            contact: {
              id: "contact-1",
              name: "Ada Example",
              company: "Example Co",
              title: "Founder",
              headline: null,
              location: null,
              website: null,
              profileUrl: null,
              enrichmentScore: 10,
              identities: [],
              email: null,
            },
            arppMissing: ["sameAs"],
            researchTarget,
          },
        }),
      });
    }
  }
  return texts;
}

function goalTacticTexts(): { label: string; text: string }[] {
  const texts: { label: string; text: string }[] = [];
  for (const goal of RELATIONSHIP_GOAL_ENUM) {
    for (const platform of PLATFORMS) {
      for (const dispatched of [false, true]) {
        const tactic = generateGoalTactic(
          { id: "contact-1", name: "Ada Example", platform, platformHandle: "ada" },
          { interests: ["agents"], conversionTriggers: ["launch"], tone: "direct" },
          goal,
          { signalsBaseUrl: "http://127.0.0.1:3999", dispatched },
        );
        if (!tactic) continue;
        texts.push({
          label: `goal tactic ${goal}/${platform}/${dispatched ? "dispatched" : "manual"}`,
          text: [tactic.strategy, ...tactic.recommendedActions, tactic.suggestedDraft, tactic.agentPrompt].join("\n"),
        });
      }
    }
  }
  return texts;
}

describe("workflow briefs name only tools and values that exist (#614)", () => {
  let texts: { label: string; text: string }[] = [];

  beforeAll(() => {
    resetCoreTables();
    texts = [...seededBriefs(), ...goalTacticTexts()];
  });

  it("collects the forms the briefs use", () => {
    expect(collectToolMentions('POST x with { "tool": "update_task", "input": {} }')).toEqual([
      "update_task",
    ]);
    expect(collectToolMentions("Call query_contacts({ a: 1 })")).toContain("query_contacts");
    expect(collectToolMentions("Use \x60search_web\x60 to find")).toContain("search_web");
    expect(collectToolMentions("8. For single-record edits, invoke tools (query_contacts, create_task) via POST")).toEqual([
      "query_contacts",
      "create_task",
    ]);
    expect(
      collectToolMentions("1. get_contact → 2. get_contact_arpp (visibility: internal) → 3. RTX Browser triage → 4. enrich_contact with gaps"),
    ).toEqual(["get_contact", "get_contact_arpp", "enrich_contact"]);
    // Values in prose lists are not tools.
    expect(collectToolMentions("status (todo, in_progress) and goals follow_back, partnership; writingOutcome refused_no_draft")).toEqual([]);
    expect(collectInteractionTypes('{ \\"interactionType\\": \\"linkedin_comment\\" }')).toEqual(["linkedin_comment"]);
    expect(collectInteractionTypes('log_interaction({ interactionType: "connection_accepted" })')).toEqual([
      "connection_accepted",
    ]);
  });

  it("names only registered agent tools", () => {
    // The list forms the collector parses are really present in the briefs.
    expect(texts.filter(({ text }) => /\binvoke tools \(/.test(text)).length).toBeGreaterThan(20);
    expect(texts.some(({ text }) => /\b[a-z]+_[a-z_]+ → /.test(text))).toBe(true);
    const unknown = new Map<string, Set<string>>();
    for (const { label, text } of texts) {
      for (const tool of collectToolMentions(text)) {
        if (tool in AGENT_TOOLS) continue;
        if (NON_TOOL_WORDS.has(tool)) continue;
        if (!unknown.has(tool)) unknown.set(tool, new Set());
        unknown.get(tool)!.add(label.split(":")[0]!);
      }
    }
    expect(Object.fromEntries([...unknown].map(([tool, where]) => [tool, [...where].sort()]))).toEqual({});
  });

  it("lists only registered tools in every tool hint the briefs print", () => {
    // The source lists, whole: an entry is caught even when no seeded template renders it.
    const lists: Record<string, readonly string[]> = {
      ...Object.fromEntries(Object.entries(TOOLS_BY_TYPE).map(([type, tools]) => [`TOOLS_BY_TYPE.${type}`, tools])),
      WRITING_COMPOSITION_TOOLS,
      CONTACT_WEB_RESEARCH_TOOLS,
      NETWORK_SNOWBALL_TOOLS,
    };
    const unknown = Object.entries(lists).flatMap(([list, tools]) =>
      tools.filter((tool) => !(tool in AGENT_TOOLS)).map((tool) => `${list}: ${tool}`),
    );
    expect(unknown).toEqual([]);
  });

  it("records manual touches through tools and creates publishing drafts through a real tool (#616)", () => {
    const positiveContentPost = /(?<!Do not )POST\s+[^\s]*\/api\/content(?:\s|$)/i;
    for (const { label, text } of texts) {
      expect(text, label).not.toMatch(positiveContentPost);
    }
    for (const { text } of goalTacticTexts()) {
      expect(text).not.toContain("/api/content");
    }
  });

  it("logs only interaction types that log_interaction accepts", () => {
    const allowed = new Set<string>(INTERACTION_TYPES);
    const rejected = new Set<string>();
    let seen = 0;
    for (const { text } of texts) {
      for (const type of collectInteractionTypes(text)) {
        seen++;
        if (!allowed.has(type)) rejected.add(type);
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect([...rejected]).toEqual([]);
  });
});
