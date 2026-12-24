import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { AgentToolError } from "@/lib/agent-tools/types";
import { db } from "@/lib/db/client";
import { contentItems } from "@/lib/db/schema";
import { createContentPost, getContentItem, getContentPostByPlatformId } from "@/lib/db/queries/content";
import { createEngagement } from "@/lib/db/queries/engagements";
import { resolveEngagementTargetContact } from "@/lib/db/queries/engagement-target-contact";
import { getLaunchById } from "@/lib/db/queries/launches";
import { getPlatformAccountById } from "@/lib/db/queries/platform-accounts";
import { getPlatformTargetById } from "@/lib/db/queries/platform-targets";
import { getVariantById } from "@/lib/db/queries/variants";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { assertExternalEffectAllowed } from "@/lib/instance/guard";
import { X_USER_KEY } from "@/lib/platforms/x/mappers";
import { ensureXPlatformAccount } from "@/lib/publish/ensure-platform-account";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { readContentWriting } from "@/lib/writing/content-writing";
import { userApprovalSchema, variantWritingSchema } from "@/lib/writing/contracts";
import { sha256Canonical } from "@/lib/writing/hash";
import { readLaunchWriting } from "@/lib/writing/launch-writing";
import { personalityGateFailure, type PersonalityWritingGuard, withPersonalityWritingGuard } from "@/lib/writing/personality-guard";
import { evaluateWritingPublishGate } from "@/lib/writing/publish-gate";
import { xReplySourceId } from "@/lib/writing/x-reply-source";

const replyFields = {
  tweetId: z.string().regex(/^\d+$/),
  text: z.string().min(1).refine(text => !!text.trim()),
  targetId: z.string().min(1),
};
export const replyApprovalSchema = userApprovalSchema.extend(replyFields);
export const replyRequestSchema = z.object({
  ...replyFields,
  approval: replyApprovalSchema,
  contentPostId: z.string().min(1).nullish(),
  contentItemId: z.string().min(1).optional(),
  workflowRunId: z.string().min(1).optional(),
  contactId: z.string().min(1).nullish(),
});
type Request = z.infer<typeof replyRequestSchema>;
type Sender = { browserHandle: string } | { accountId: string };

function refuse(reason: string): never {
  throw new AgentToolError("APPROVAL_REQUIRED", reason);
}

function checkWriting(item: ReturnType<typeof getContentItem>, input: Request, guard?: PersonalityWritingGuard) {
  const writing = item && readContentWriting(item);
  if (!item || item.contentType !== "reply" || item.platformTarget !== "x" ||
      !writing || writing.surface !== "x/reply" || writing.intent ||
      writing.targetId !== input.targetId || !writing.variantId) {
    refuse("Expected a standalone, materialized X reply for this target");
  }
  const variant = getVariantById(writing.variantId);
  const projection = variantWritingSchema.safeParse(parseTemplateConfig(variant?.metadata).writing);
  if (!variant || variant.contentItemId !== item.id || !projection.success) refuse("Missing reply variant");
  const source = readLaunchWriting(getLaunchById(variant.launchId)?.metadata);
  const record = projection.data;
  if (source?.composition || record.intent || record.surface !== "x/reply" ||
      record.approval.by !== "user" || !record.approval.evidence || record.audit?.verdict === "block" ||
      xReplySourceId(source?.spine?.sources ?? []) !== input.tweetId) {
    refuse("Reply needs a matching source post and explicit writing approval");
  }
  const gate = evaluateWritingPublishGate({ item, writing, variant });
  if (!gate.ok || gate.payload.text !== input.text) refuse("Writing approval is stale or text changed");
  if (writing.personality && (!guard || personalityGateFailure({
    snapshot: writing.personality, audit: record.audit?.personality,
    auditFindings: record.audit?.findings, guard, requireCompatibleTarget: true,
  }))) refuse("Reply Personality is stale");
}

/** Reserve the exact approved reply once, before either adapter can submit it. */
export async function beginXReply(
  input: Request,
  sender: Sender,
  dependencies?: Parameters<typeof withPersonalityWritingGuard>[1],
) {
  const browser = "browserHandle" in sender;
  assertExternalEffectAllowed(browser ? "publish.browser" : "engage.x-api");
  const { approval, targetId, tweetId, text, workflowRunId } = input;
  if (approval.targetId !== targetId || approval.tweetId !== tweetId || approval.text !== text) {
    refuse("Approval does not match the acting profile, source and reply text");
  }
  if (browser && !input.contentItemId) refuse("Browser replies require an approved standalone draft");
  if (!browser && (workflowRunId || input.contentItemId || input.contactId)) {
    refuse("Dashboard replies cannot claim agent drafts, contacts or workflow runs");
  }
  const reserve = (guard?: PersonalityWritingGuard) => {
    const item = input.contentItemId ? getContentItem(input.contentItemId) : undefined;
    if (input.contentItemId) checkWriting(item, input, guard);
    let accountId: string;
    if (browser) {
      const target = getPlatformTargetById(targetId);
      if (!target || target.platform !== "x" || target.status !== "active" || !target.handle ||
          target.handle.replace(/^@/, "").toLowerCase() !== sender.browserHandle.replace(/^@/, "").toLowerCase()) {
        refuse("X acting profile mismatch");
      }
      if (approval.evidence.kind !== "thread_message") refuse("A user confirmation in the thread is required");
      if (workflowRunId) {
        const run = getWorkflowRun(workflowRunId);
        const config = parseTemplateConfig(run?.config);
        if (run?.status !== "running" || (config.targetId && config.targetId !== targetId) ||
            (config.rtxThreadSlug && config.rtxThreadSlug !== approval.evidence.threadSlug) ||
            (config.rtxWorkspaceSlug && config.rtxWorkspaceSlug !== approval.evidence.workspaceSlug)) {
          refuse("Workflow or confirmation thread mismatch");
        }
      }
      accountId = ensureXPlatformAccount(target.handle).id;
    } else {
      if (sender.accountId !== targetId || approval.evidence.kind !== "ui") refuse("Confirm the dashboard reply first");
      accountId = sender.accountId;
    }
    const source = getContentPostByPlatformId(tweetId, accountId);
    if (input.contentPostId && source?.id !== input.contentPostId) refuse("Source post mismatch");
    const contactId = (source && resolveEngagementTargetContact(source.id)) ?? input.contactId ?? null;
    const attempt = {
      attemptId: nanoid(), approval, workflowRunId, contentPostId: source?.id, browser,
      startedAt: Math.floor(Date.now() / 1000),
    };
    // A repeated request after an uncertain click must not submit a second reply.
    const id = item?.id ?? "xreply_" + sha256Canonical([targetId, tweetId, text]);
    const fields = {
      platformAccountId: accountId, contactId, status: "publishing" as const,
      platformData: JSON.stringify({
        ...parseTemplateConfig(item?.platformData), xReply: attempt,
        // The X API sends as whoever is connected now. A browser reply has its target instead.
        [X_USER_KEY]: browser ? undefined : getPlatformAccountById(accountId)?.displayName,
      }),
    };
    if (item) {
      const changed = db.update(contentItems).set(fields)
        .where(and(eq(contentItems.id, id), eq(contentItems.status, "approved"))).run();
      if (!changed.changes) refuse("Reply has already been claimed");
    } else {
      const created = db.insert(contentItems).values({
        ...fields, id, body: text, origin: "authored", direction: "outbound",
        platformTarget: "x", contentType: "reply",
      }).onConflictDoUpdate({
        target: contentItems.id,
        set: { ...fields, updatedAt: attempt.startedAt },
        setWhere: eq(contentItems.status, "failed"),
      }).run();
      if (!created.changes) refuse("Reply already recorded. Check its outcome before sending again.");
    }
    return { contentItemId: id, attemptId: attempt.attemptId };
  };
  const initial = input.contentItemId && getContentItem(input.contentItemId);
  return initial && readContentWriting(initial)?.personality
    ? withPersonalityWritingGuard(guard => reserve(guard), dependencies)
    : db.transaction(() => reserve());
}

const attemptSchema = z.object({
  attemptId: z.string().min(1), approval: replyApprovalSchema, browser: z.boolean(), startedAt: z.number(),
  workflowRunId: z.string().optional(), contentPostId: z.string().optional(),
});

/** Only call on a definite X rejection. Unknown transport outcomes stay reserved. */
export function markDashboardReplyRejected(id: string) {
  db.update(contentItems).set({ status: "failed", updatedAt: Math.floor(Date.now() / 1000) })
    .where(and(eq(contentItems.id, id), eq(contentItems.status, "publishing"))).run();
}

/** A delayed callback must never release a newer attempt, even for the same draft. */
export function rejectBrowserReply(id: string, attemptId: string) {
  db.transaction(() => {
    const item = getContentItem(id);
    const parsed = attemptSchema.safeParse(parseTemplateConfig(item?.platformData).xReply);
    if (!item || item.contentType !== "reply" || item.status !== "publishing" ||
        !parsed.success || !parsed.data.browser || parsed.data.attemptId !== attemptId) {
      refuse("No matching pending browser reply");
    }
    const now = Math.floor(Date.now() / 1000);
    const data = parseTemplateConfig(item.platformData);
    db.update(contentItems).set({
      status: "approved", updatedAt: now,
      platformData: JSON.stringify({ ...data, xReply: { ...parsed.data, rejectedAt: now } }),
    }).where(eq(contentItems.id, id)).run();
  });
}

export function confirmXReply(id: string, platformPostId: string, attemptId: string, browser: boolean) {
  return db.transaction(() => {
    const item = getContentItem(id);
    if (!item) refuse("Reply record not found");
    const parsed = attemptSchema.safeParse(parseTemplateConfig(item.platformData).xReply);
    if (!parsed.success) refuse("No X reply reservation");
    const attempt = parsed.data;
    const { approval } = attempt;
    if (!item?.platformAccountId || item.contentType !== "reply" || item.status !== "publishing" ||
        item.body !== approval.text || browser !== attempt.browser || attempt.attemptId !== attemptId ||
        !/^\d+$/.test(platformPostId) || platformPostId === approval.tweetId) {
      refuse("Expected a pending reply and a distinct confirmed post ID");
    }
    const now = Math.floor(Date.now() / 1000);
    createContentPost({
      contentItemId: id, platformAccountId: item.platformAccountId,
      targetId: browser ? approval.targetId : null, platformPostId, status: "published",
      platformUrl: "https://x.com/i/status/" + platformPostId, publishedAt: now,
    });
    const engagement = createEngagement({
      contentPostId: attempt.contentPostId ?? null, contactId: item.contactId,
      platformAccountId: item.platformAccountId, platform: "x", platformEngagementId: platformPostId,
      direction: "outbound", engagementType: "reply", content: approval.text,
      source: browser ? "agent" : "manual", workflowRunId: attempt.workflowRunId ?? null,
      templateId: null, threadId: null,
      platformData: JSON.stringify({ action: "reply", tweetId: approval.tweetId, contentItemId: id, approval }),
    });
    const data = parseTemplateConfig(item.platformData);
    // X was connected as another user meanwhile: who sent the reply isn't known.
    if (data[X_USER_KEY] !== getPlatformAccountById(item.platformAccountId)?.displayName) delete data[X_USER_KEY];
    db.update(contentItems).set({ status: "published", updatedAt: now, platformData: JSON.stringify(data) })
      .where(eq(contentItems.id, id)).run();
    return engagement.id;
  });
}
