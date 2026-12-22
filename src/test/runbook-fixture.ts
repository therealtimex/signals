import type { LiveHook, ProfileDelta, RunbookStep, RunbookSynthesis } from "@/lib/runbook/contract";

/** Valid agent results for contact runbook tests; each takes overrides, valid or not. */

export function liveHook(overrides: Partial<LiveHook> = {}): LiveHook {
  return {
    id: "h1",
    kind: "article",
    platform: "web",
    title: "Why local-first tools win",
    url: "https://example.com/local-first",
    publishedAt: 1_796_000_000,
    observedAt: 1_797_000_000,
    excerpt: "Local-first software keeps the data with its owner.",
    seenPostId: null,
    whyItMatters: "It is the problem we work on.",
    ...overrides,
  };
}

export function runbookStep(overrides: Partial<RunbookStep> = {}): RunbookStep {
  return {
    order: 1,
    channel: "newsletter",
    actionType: "read_or_subscribe",
    instruction: "Read the latest issue.",
    hookRef: null,
    angleGuidance: null,
    ...overrides,
  };
}

export function profileDelta(overrides: Partial<ProfileDelta> = {}): ProfileDelta {
  return {
    field: "title",
    crmValue: "Reporter",
    liveValue: "Editor at large",
    sourceUrl: "https://example.com/team",
    observedAt: 1_797_000_000,
    confidence: 0.8,
    ...overrides,
  };
}

export function runbookSynthesis(overrides: Record<string, unknown> = {}): RunbookSynthesis {
  return {
    archetype: "journalist",
    recommendedChannel: "newsletter",
    channelHandleOrUrl: "https://example.com/newsletter",
    channelRationale: "Publishes weekly there.",
    headline: "Lead with the local-first piece",
    strategy: "Read the piece, then reply with one concrete example.",
    confidence: 0.7,
    liveHooks: [liveHook()],
    steps: [runbookStep(), runbookStep({ order: 2, actionType: "reply_or_comment", hookRef: "h1" })],
    profileDeltas: [profileDelta()],
    ttlHours: 72,
    ...overrides,
  };
}

export function zeroHookSynthesis(overrides: Record<string, unknown> = {}): RunbookSynthesis {
  return runbookSynthesis({
    confidence: 0.3,
    liveHooks: [],
    steps: [runbookStep({ actionType: "verify_channel" }), runbookStep({ order: 2, actionType: "connect_request" })],
    profileDeltas: [],
    ...overrides,
  });
}
