/**
 * What a research agent may hand back for a contact runbook (#733 Phase 2), and the server's rules
 * for it. Pure: no database and no clock. `completeRunbookJob` supplies what the rules need to know
 * about the contact.
 *
 * Everything here was read from web pages by an agent, so it is data: typed fields only (unknown
 * keys are dropped), capped lengths, http(s) links only. A reader that puts it in a prompt must
 * still quote it.
 */
import { z } from "zod";
import type { RunbookEvidence } from "@/lib/db/queries/runbook-evidence";
import { resolveChannelName } from "@/lib/runbook/channels";
import {
  LIVE_HOOK_KIND_ENUM,
  PROFILE_DELTA_FIELD_ENUM,
  RUNBOOK_ACTION_TYPE_ENUM,
  RUNBOOK_ARCHETYPE_ENUM,
} from "@/lib/runbook/enums";

export const RUNBOOK_MAX_HOOKS = 10;
export const RUNBOOK_MAX_STEPS = 5;
export const RUNBOOK_MAX_PROFILE_DELTAS = 10;
/** Without a live hook nothing recent backs the strategy, so its confidence stays low. */
export const RUNBOOK_ZERO_HOOK_MAX_CONFIDENCE = 0.4;
export const RUNBOOK_TTL_HOURS = { min: 24, max: 168, default: 72 } as const;

const URL_MAX = 2_048;
/** Catches milliseconds passed where unix seconds are expected. */
const UNIX_SECONDS_MAX = 9_999_999_999;

/** The link in its normalized form, or null when it isn't an http(s) URL. */
export function normalizeHttpUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) => text(max).nullable().default(null);
const unixSeconds = z.number().int().min(0).max(UNIX_SECONDS_MAX, "must be unix seconds, not milliseconds");
const confidence = z.number().min(0).max(1);

const httpUrl = z
  .string()
  .max(URL_MAX)
  .transform((value, ctx) => {
    const url = normalizeHttpUrl(value);
    if (url) return url;
    ctx.addIssue({ code: "custom", message: "must be an http(s) URL" });
    return z.NEVER;
  });

/**
 * A handle, or a link in its normalized form. Any other scheme (`javascript:`, `mailto:`) is refused,
 * and so is a handle with a control character: a line break could split a prompt or hide a scheme.
 */
const handleOrUrl = text(URL_MAX).transform((value, ctx) => {
  const isLink = /^[a-z][a-z0-9+.-]*:/i.test(value);
  const checked = isLink ? normalizeHttpUrl(value) : /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) ? null : value;
  if (checked) return checked;
  ctx.addIssue({ code: "custom", message: "must be a handle or an http(s) URL" });
  return z.NEVER;
});

const hookId = z.string().regex(/^h[1-9]\d?$/, 'must be "h1", "h2", ...');

export const liveHookSchema = z.object({
  id: hookId,
  kind: z.enum(LIVE_HOOK_KIND_ENUM),
  platform: text(40),
  title: text(300),
  url: httpUrl,
  publishedAt: unixSeconds.nullable().default(null),
  observedAt: unixSeconds,
  excerpt: text(500),
  seenPostId: optionalText(64),
  whyItMatters: text(500),
});
export const liveHooksSchema = z.array(liveHookSchema).max(RUNBOOK_MAX_HOOKS);

export const runbookStepSchema = z.object({
  order: z.number().int().min(1).max(RUNBOOK_MAX_STEPS),
  channel: text(40),
  actionType: z.enum(RUNBOOK_ACTION_TYPE_ENUM),
  instruction: text(600),
  hookRef: hookId.nullable().default(null),
  angleGuidance: optionalText(600),
});
export const runbookStepsSchema = z.array(runbookStepSchema).min(1).max(RUNBOOK_MAX_STEPS);

export const profileDeltaSchema = z.object({
  field: z.enum(PROFILE_DELTA_FIELD_ENUM),
  /** What Signals had when the job started. `withStoredCrmValues` sets it; the agent's own is ignored. */
  crmValue: z.unknown().transform((): string | null => null),
  liveValue: text(1_000),
  sourceUrl: httpUrl,
  observedAt: unixSeconds,
  confidence,
});
export const profileDeltasSchema = z.array(profileDeltaSchema).max(RUNBOOK_MAX_PROFILE_DELTAS);

/** Whole hours, clamped into the allowed range rather than refused. */
export const ttlHoursSchema = z
  .number()
  .int()
  .default(RUNBOOK_TTL_HOURS.default)
  .transform((hours) => Math.min(RUNBOOK_TTL_HOURS.max, Math.max(RUNBOOK_TTL_HOURS.min, hours)));

export const runbookSynthesisSchema = z.object({
  archetype: z.enum(RUNBOOK_ARCHETYPE_ENUM),
  recommendedChannel: text(40),
  channelHandleOrUrl: handleOrUrl.nullable().default(null),
  channelRationale: optionalText(600),
  headline: text(200),
  strategy: text(2_000),
  confidence,
  liveHooks: liveHooksSchema,
  steps: runbookStepsSchema,
  profileDeltas: profileDeltasSchema.default([]),
  ttlHours: ttlHoursSchema,
});

export type LiveHook = z.output<typeof liveHookSchema>;
export type RunbookStep = z.output<typeof runbookStepSchema>;
export type ProfileDelta = z.output<typeof profileDeltaSchema>;
export type RunbookSynthesis = z.output<typeof runbookSynthesisSchema>;
export type RunbookSynthesisInput = z.input<typeof runbookSynthesisSchema>;

export type RunbookScope = "shared" | "local_only";

/** A post seen on the job's own contact (`log_seen_post`). */
export type RunbookSeenPost = { id: string; url: string; scope: RunbookScope };

export type RunbookValidation =
  | { ok: true; synthesis: RunbookSynthesis }
  | { ok: false; issues: string[] };

/**
 * Checks a result against the schemas and the rules between their fields. `contactSeenPosts` are the
 * seen posts of the job's contact, so any other `seenPostId` is foreign. Steps come back in order.
 */
export function validateRunbookSynthesis(
  input: unknown,
  context: { contactSeenPosts: readonly RunbookSeenPost[] },
): RunbookValidation {
  const parsed = runbookSynthesisSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`),
    };
  }

  const synthesis = { ...parsed.data, steps: [...parsed.data.steps].sort((a, b) => a.order - b.order) };
  const { liveHooks, steps } = synthesis;
  const issues: string[] = [];

  const hookIds = new Set(liveHooks.map((hook) => hook.id));
  if (hookIds.size !== liveHooks.length) issues.push("liveHooks: every hook needs its own id");

  const seenPostIds = new Set(context.contactSeenPosts.map((post) => post.id));
  for (const hook of liveHooks) {
    if (hook.seenPostId && !seenPostIds.has(hook.seenPostId)) {
      issues.push(`liveHooks ${hook.id}: seenPostId is not a seen post of this contact`);
    }
  }

  if (steps.some((step, index) => step.order !== index + 1)) {
    issues.push("steps: order must run 1, 2, 3, ... without gaps or repeats");
  }
  for (const step of steps) {
    const citesPost = step.actionType === "reply_or_comment" || step.actionType === "quote_post";
    if (step.hookRef && !hookIds.has(step.hookRef)) {
      issues.push(`steps ${step.order}: hookRef ${step.hookRef} is not in liveHooks`);
    } else if (citesPost && !step.hookRef) {
      issues.push(`steps ${step.order}: a ${step.actionType} step needs the hookRef of the post it answers`);
    }
  }

  if (liveHooks.length === 0) {
    if (synthesis.confidence > RUNBOOK_ZERO_HOOK_MAX_CONFIDENCE) {
      issues.push(`confidence: at most ${RUNBOOK_ZERO_HOOK_MAX_CONFIDENCE} without a live hook`);
    }
    if (steps[0].actionType !== "verify_channel") {
      issues.push("steps: without a live hook the first step must be verify_channel");
    }
  }

  return issues.length > 0 ? { ok: false, issues } : { ok: true, synthesis };
}

/**
 * Sets each suggestion's `crmValue` from the facts stored when the job started, at full length, and
 * drops a suggestion the contact already met then. The agent only saw those facts cut short. A new
 * primary channel is dropped too when the job doesn't know the old one.
 */
export function withStoredCrmValues(
  deltas: readonly ProfileDelta[],
  evidence: Readonly<Record<string, unknown>>,
): ProfileDelta[] {
  const { identities = [], primaryChannel } = evidence as Partial<RunbookEvidence>;
  return deltas.flatMap((delta) => {
    if (delta.field === "primary_channel") {
      if (!primaryChannel || resolveChannelName(delta.liveValue, identities) === primaryChannel.channel) return [];
      return [{ ...delta, crmValue: primaryChannel.marked ? primaryChannel.channel : null }];
    }
    const stored = delta.field === "identity" ? null : evidence[delta.field];
    const crmValue = (typeof stored === "string" && stored.trim()) || null;
    return crmValue === delta.liveValue ? [] : [{ ...delta, crmValue }];
  });
}

/**
 * The most restrictive scope of what the runbook rests on: private when the job's evidence was, or
 * when it draws on a private seen post. A link with the same URL counts even when the agent left out
 * its `seenPostId`; another form of the link doesn't, so `completeRunbookJob` also counts private
 * posts saved while the job ran.
 */
export function resolveRunbookScope(
  synthesis: Pick<RunbookSynthesis, "liveHooks" | "profileDeltas">,
  context: { evidenceScope: RunbookScope; contactSeenPosts: readonly RunbookSeenPost[] },
): RunbookScope {
  if (context.evidenceScope === "local_only") return "local_only";
  const citedIds = new Set(synthesis.liveHooks.map((hook) => hook.seenPostId));
  const citedUrls = new Set([
    ...synthesis.liveHooks.map((hook) => hook.url),
    ...synthesis.profileDeltas.map((delta) => delta.sourceUrl),
  ]);
  const drawsOnPrivatePost = context.contactSeenPosts.some((post) => {
    if (post.scope !== "local_only") return false;
    const url = normalizeHttpUrl(post.url);
    return citedIds.has(post.id) || (url !== null && citedUrls.has(url));
  });
  return drawsOnPrivatePost ? "local_only" : "shared";
}
