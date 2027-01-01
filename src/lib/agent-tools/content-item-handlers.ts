import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { launchCompositionSchema } from "@/lib/writing/contracts";
import {
  contextApprovalHolds,
  ensureEvidenceKey,
  evidenceRevision,
  GIVEN_BY_ID,
  isBoundApproval,
} from "@/lib/writing/evidence-approval";
import {
  baseSensitivity,
  effectiveSourceSensitivity,
  hiddenClaimSourceIds,
  type Sensitivity,
} from "@/lib/writing/source-sensitivity";
import { hiddenClaimView, hiddenLaunchTexts, SELECTION, SPINE_TEXTS, withoutHiddenTexts } from "@/lib/writing/launch-texts";
import { repostForAgent } from "@/lib/writing/repost-source";
import { describeFactUse, messageView, type FactUse } from "@/lib/writing/fact-use";
import { describeTextJudgement, hidesText, withoutReasons } from "@/lib/writing/text-judgement";
import {
  briefSensitivity,
  launchNicheIds,
  readPrivateEntriesCheck,
  withoutTextJudgement,
} from "@/lib/writing/text-judgement-record";
import type { AccountObjective } from "@/lib/writing/account-objective";
import { isRequestWithoutNote } from "@/lib/writing/connection-note";
import { observeObjectiveSources } from "@/lib/writing/objective-sources";
import { readWritingIntentRecord } from "@/lib/writing/writing-intent";
import { PRIVATE_LAUNCH_ITEM, privateFlag } from "@/lib/agent-tools/private-data";
import { AgentToolError } from "@/lib/agent-tools/types";
import { db } from "@/lib/db/client";
import { PLATFORMS, type Platform } from "@/lib/db/platforms";
import {
  contentItems,
  mediaAttachments,
} from "@/lib/db/schema";
import {
  findContentItemByWritingIdempotencyKey,
  getContentItem,
  getContentItemDetail,
} from "@/lib/db/queries/content";
import { getContentGtmContext } from "@/lib/db/queries/content-gtm-context";
import { getLaunchById } from "@/lib/db/queries/launches";
import { listPrivateLaunchItemIds } from "@/lib/db/queries/private-entries";
import { getMediaAsset, linkMediaToContent } from "@/lib/db/queries/media";
import { getNicheById } from "@/lib/db/queries/niches";
import {
  listPlatformTargets,
  resolveTargetById,
  toPlatformTargetView,
} from "@/lib/db/queries/platform-targets";
import { getVariantByContentItemId, getVariantById, listVariantsByLaunchId } from "@/lib/db/queries/variants";
import { EDITABLE_STATUSES } from "@/lib/publish/save-compose-draft";
import { getWritingApprovalPolicy } from "@/lib/settings/writing-approval-policy";
import {
  getSurfaceCapabilities,
  publishCapabilityForPlatform,
} from "@/lib/writing/capabilities";
import {
  buildWritingUnits,
  mergeContentWriting,
  readContentWriting,
} from "@/lib/writing/content-writing";
import { parseSurfaceId, surfaceForDraft, SURFACE_IDS } from "@/lib/writing/surfaces";
import { readVariantWritingProjection, type VariantWritingProjection } from "@/lib/writing/variant-writing-projection";
import { computeAuditInputHash } from "@/lib/writing/hash";
import { getVoiceProfile, resolveActiveVoiceProfileContext } from "@/lib/writing/voice-profile-store";
import { getNeighbors } from "@/lib/db/queries/graph";
import { outdatedDecision } from "@/lib/workflows/nurture-decision-news";
import { getPersonalityBindingView } from "@/lib/personality/status";
import {
  auditPersonalityMatchesSnapshot,
  hasExactPersonalitySourceStaleFinding,
} from "@/lib/writing/personality-lineage";

const MAX_BODY_LENGTH = 65_536;
const MAX_THREAD_TEXTS = 24;
const MAX_THREAD_TEXT_LENGTH = 4_000;
const MAX_MEDIA_ASSETS = 10;

const originSchema = z.object({
  launchId: z.string().min(1).optional(),
  variantId: z.string().min(1).optional(),
});

export const getContentSchema = z.object({
  contentItemId: z.string().min(1),
  includeMetrics: z.boolean().optional().default(false),
  writingSource: z
    .object({ launchId: z.string().min(1), sourceId: z.string().min(1) })
    .optional(),
  includeLocalOnly: privateFlag(
    "Return an item of a private launch in full. Default false: it comes with ID, platform, status, scope and redacted: true, without title and intent, and its text only once it is published. Doesn't open the texts of emails, messages and inbound content.",
  ),
});

export const createContentDraftSchema = z.object({
  idempotencyKey: z.string().min(1).max(200),
  platform: z.enum(PLATFORMS),
  contentType: z.enum(["post", "thread"]),
  body: z.string().min(1).max(MAX_BODY_LENGTH),
  title: z.string().max(300).optional(),
  threadTexts: z
    .array(
      z
        .string()
        .min(1)
        .max(MAX_THREAD_TEXT_LENGTH)
        .describe("Ordered continuation unit; allowed only for thread drafts."),
    )
    .max(MAX_THREAD_TEXTS)
    .optional()
    .describe("Required and non-empty for threads; forbidden for posts."),
  mediaAssetIds: z.array(z.string().min(1)).max(MAX_MEDIA_ASSETS).optional(),
  targetId: z
    .string()
    .min(1)
    .optional()
    .describe("When present, the target must be active and match platform."),
  origin: originSchema.optional(),
});

export const updateContentDraftSchema = z.object({
  contentItemId: z.string().min(1),
  body: z.string().min(1).max(MAX_BODY_LENGTH).optional(),
  title: z.string().max(300).optional(),
  threadTexts: z
    .array(z.string().min(1).max(MAX_THREAD_TEXT_LENGTH))
    .max(MAX_THREAD_TEXTS)
    .optional()
    .describe("Only valid for a thread; replaces all continuation units."),
  mediaAssetIds: z.array(z.string().min(1)).max(MAX_MEDIA_ASSETS).optional(),
  expectedUpdatedAt: z.number().int().nonnegative().optional(),
});

export const getWritingContextSchema = z.object({
  launchId: z.string().min(1),
  surfaces: z.array(z.enum(SURFACE_IDS)).optional(),
  includeSources: z.boolean().optional().default(true),
  includeLocalOnly: privateFlag(
    "Return a private launch and private niches of the audience in full. Default false: they come with id, scope and redacted: true, without names and texts. Doesn't open private sources, the brief, or texts that can quote them.",
  ),
});

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return parseObject(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
}

function launchWriting(launch: { metadata: string | null }): Record<string, unknown> | null {
  const value = parseObject(launch.metadata).writing;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasStoredContentApproval(input: {
  launchId: string;
  sourceId: string;
  contentItemId: string;
}): boolean {
  const launch = getLaunchById(input.launchId);
  const writing = launch ? launchWriting(launch) : null;
  if (!writing) return false;
  return parseArray(writing.sources).some((source) =>
    source.id === input.sourceId &&
    source.kind === "content_item" &&
    source.contentItemId === input.contentItemId &&
    contextApprovalHolds(source),
  );
}

function normalizedNonBlank(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new AgentToolError("VALIDATION_ERROR", `${field} must not be blank`);
  return normalized;
}

function normalizedThreadTexts(values: string[] | undefined): string[] | undefined {
  return values?.map((value, index) => normalizedNonBlank(value, `threadTexts[${index}]`));
}

export async function handleGetContent(input: z.infer<typeof getContentSchema>) {
  const detail = getContentItemDetail(input.contentItemId);
  if (!detail) {
    throw new AgentToolError("NOT_FOUND", `Content item not found: ${input.contentItemId}`);
  }

  const { item } = detail;
  const sensitivity = baseSensitivity(item);
  const approved =
    sensitivity.level === "private" && input.writingSource
      ? hasStoredContentApproval({
          ...input.writingSource,
          contentItemId: input.contentItemId,
        })
      : false;
  const redacted = sensitivity.level === "private" && !approved;
  const writing = withAgentsRepost(readContentWriting(item));
  const storedData = parseObject(item.platformData);
  const platformData = storedData.writing === undefined
    ? storedData
    : { ...storedData, writing: withAgentsRepost(storedData.writing) };
  // An item of a private launch follows its launch. Once it is published, its text is public.
  const followsLaunch = !input.includeLocalOnly && listPrivateLaunchItemIds([item.id]).has(item.id);
  const isTextHidden = redacted || (followsLaunch && item.status !== "published");
  const publishedWriting = followsLaunch && writing
    ? { platform: writing.platform, surface: writing.surface, units: writing.units, ...repostForAgent(writing, null) }
    : writing;

  return {
    contentItem: {
      id: item.id,
      title: redacted || followsLaunch ? null : item.title,
      contentType: item.contentType,
      platformTarget: item.platformTarget,
      status: item.status,
      origin: item.origin,
      direction: item.direction,
      aiGenerated: item.aiGenerated,
      threadId: item.threadId,
      parentItemId: item.parentItemId,
      contactId: item.contactId,
      platformAccountId: item.platformAccountId,
      scheduledAt: item.scheduledAt,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      sensitivity,
      body: isTextHidden ? null : item.body,
      ...(followsLaunch
        ? {
            ...PRIVATE_LAUNCH_ITEM,
            message: `This item belongs to a private launch: its title and intent are left out${
              isTextHidden ? ", and so is its text until it is published" : ""
            }. includeLocalOnly: true returns them, for work on this launch.`,
          }
        : {}),
      ...(redacted
        ? {
            redacted: true as const,
            redactionReason: "context_approval_required" as const,
            ...(!followsLaunch && isKnownWithoutNote(item, input.includeLocalOnly ?? false) ? { noNote: true as const } : {}),
          }
        : {}),
      // Writing units contain the canonical body, so retaining them would bypass body redaction.
      platformData: redacted || followsLaunch ? {} : platformData,
      writing: isTextHidden ? null : publishedWriting,
    },
    media: redacted
      ? []
      : followsLaunch
        ? detail.media.map((media) => ({ ...media, caption: null, filename: null }))
        : detail.media,
    post: detail.post,
    ...(input.includeMetrics
      ? {
          latestMetrics: detail.latestMetrics,
          posts: detail.posts.map(({ post, platform, metrics }) => ({
            id: post.id,
            platform,
            platformPostId: post.platformPostId,
            platformUrl: post.platformUrl,
            latestMetrics: metrics,
          })),
        }
      : {}),
    gtm: redacted ? null : readGtmContext(item.id, input.includeLocalOnly ?? false),
  };
}

/**
 * Whether the item is a connection request without a note, as far as `get_writing_context` tells the same
 * caller: its `facts` need a launch that is open to them and a draft of the current spine.
 */
function isKnownWithoutNote(item: { id: string; body: string | null; platformData: string | null }, includeLocalOnly: boolean): boolean {
  const variant = getVariantByContentItemId(item.id);
  const launch = variant && getLaunchById(variant.launchId);
  if (!launch || (launch.scope === "local_only" && !includeLocalOnly)) return false;
  const draft = readVariantWritingProjection(variant);
  const spine = parseObject(launchWriting(launch)?.spine);
  return Boolean(spine.id && spine.hash) && draft?.spine?.hash === spine.hash && isRequestWithoutNote(draft)
    && item.body === "" && isRequestWithoutNote(readContentWriting(item));
}

/** An item's or variant's writing for an agent: a reposted post follows the privacy of its source (#563). */
function withAgentsRepost<T>(writing: T, launchId: unknown = parseObject(writing).launchId): T {
  const view = repostForAgent(writing, typeof launchId === "string" ? getLaunchById(launchId) : null);
  return "repostOf" in view ? { ...writing, ...view } : writing;
}

function withAgentsVariantRepost(metadata: Record<string, unknown>, launchId: string): Record<string, unknown> {
  return metadata.writing === undefined ? metadata : { ...metadata, writing: withAgentsRepost(metadata.writing, launchId) };
}

function readGtmContext(contentItemId: string, includeLocalOnly: boolean) {
  const stored = getContentGtmContext(contentItemId);
  // The judgement of the text has one way to an agent, get_writing_context, which decides about its reasons.
  const gtm = stored?.variant
    ? { ...stored, variant: { ...stored.variant, metadata: withAgentsVariantRepost(withoutTextJudgement(stored.variant.metadata), stored.variant.launchId) } }
    : stored;
  if (!gtm?.launch || includeLocalOnly || gtm.launch.scope !== "local_only") return gtm;
  const { variant, launch } = gtm;
  return {
    contentItemId,
    variant: variant && {
      id: variant.id,
      launchId: variant.launchId,
      label: null,
      contentItemId: variant.contentItemId,
      status: variant.status,
      redacted: true as const,
    },
    launch: { ...launch, name: null, redacted: true as const },
    latestRun: null,
    latestCalibration: null,
  };
}

function validateCreateReferences(input: z.infer<typeof createContentDraftSchema>): void {
  if (input.targetId) {
    const target = resolveTargetById(input.targetId);
    if (!target) throw new AgentToolError("NOT_FOUND", `Platform target not found: ${input.targetId}`);
    if (target.status !== "active" || target.platform !== input.platform) {
      throw new AgentToolError("VALIDATION_ERROR", "Target must be active and match platform", {
        targetId: input.targetId,
        expectedPlatform: input.platform,
        actualPlatform: target.platform,
        status: target.status,
      });
    }
  }
  if (input.origin?.launchId && !getLaunchById(input.origin.launchId)) {
    throw new AgentToolError("NOT_FOUND", `Launch not found: ${input.origin.launchId}`);
  }
  if (input.origin?.variantId && !getVariantById(input.origin.variantId)) {
    throw new AgentToolError("NOT_FOUND", `Variant not found: ${input.origin.variantId}`);
  }
  for (const assetId of input.mediaAssetIds ?? []) {
    if (!getMediaAsset(assetId)) {
      throw new AgentToolError("NOT_FOUND", `Media asset not found: ${assetId}`);
    }
  }
}

export async function handleCreateContentDraft(
  input: z.infer<typeof createContentDraftSchema>,
) {
  const idempotencyKey = normalizedNonBlank(input.idempotencyKey, "idempotencyKey");
  const body = normalizedNonBlank(input.body, "body");
  const threadTexts = normalizedThreadTexts(input.threadTexts);
  if (input.contentType === "thread") {
    if (!threadTexts?.length) {
      throw new AgentToolError("VALIDATION_ERROR", "threadTexts is required for a thread");
    }
    if (!surfaceForDraft(input.platform, "thread")) {
      throw new AgentToolError("VALIDATION_ERROR", `Thread surface is unavailable for ${input.platform}`);
    }
  } else if (input.threadTexts !== undefined) {
    throw new AgentToolError("VALIDATION_ERROR", "threadTexts is forbidden for a post");
  }

  const result = db.transaction(() => {
    const replay = findContentItemByWritingIdempotencyKey(idempotencyKey);
    if (replay) {
      const existingWriting = readContentWriting(replay);
      return {
        contentItemId: replay.id,
        created: false,
        status: "draft" as const,
        surface: existingWriting?.surface ?? null,
        capability: existingWriting?.capability ?? {
          publish: publishCapabilityForPlatform(input.platform),
        },
      };
    }

    validateCreateReferences(input);
    const surface = surfaceForDraft(input.platform, input.contentType);
    const publish = surface
      ? getSurfaceCapabilities(surface).publish
      : publishCapabilityForPlatform(input.platform) === "unsupported"
        ? "unsupported"
        : "draft_only";
    const texts = [body, ...(threadTexts ?? [])];
    const writing = {
      schemaVersion: 1 as const,
      idempotencyKey,
      surface,
      capability: { publish },
      units: buildWritingUnits(texts),
      platform: input.platform,
      ...(input.targetId ? { targetId: input.targetId } : {}),
      ...(input.origin
        ? {
            origin: input.origin,
            ...(input.origin.launchId ? { launchId: input.origin.launchId } : {}),
            ...(input.origin.variantId ? { variantId: input.origin.variantId } : {}),
          }
        : {}),
    };
    const id = nanoid();
    db.insert(contentItems)
      .values({
        id,
        body,
        title: input.title?.trim() || body.slice(0, 80),
        contentType: input.contentType,
        platformTarget: input.platform,
        status: "draft",
        origin: "authored",
        direction: "outbound",
        aiGenerated: true,
        platformAccountId: null,
        platformData: mergeContentWriting({}, writing),
      })
      .run();
    for (const assetId of input.mediaAssetIds ?? []) {
      linkMediaToContent(assetId, id, "agent:create_content_draft");
    }
    return {
      contentItemId: id,
      created: true,
      status: "draft" as const,
      surface,
      capability: { publish },
    };
  });

  return result;
}

function validateUpdateMedia(mediaAssetIds: string[] | undefined): void {
  for (const assetId of mediaAssetIds ?? []) {
    if (!getMediaAsset(assetId)) {
      throw new AgentToolError("NOT_FOUND", `Media asset not found: ${assetId}`);
    }
  }
}

export async function handleUpdateContentDraft(
  input: z.infer<typeof updateContentDraftSchema>,
) {
  const hasEdit = ["body", "title", "threadTexts", "mediaAssetIds"].some((key) =>
    Object.prototype.hasOwnProperty.call(input, key),
  );
  if (!hasEdit) throw new AgentToolError("VALIDATION_ERROR", "At least one editable field is required");

  return db.transaction(() => {
    const item = getContentItem(input.contentItemId);
    if (!item) throw new AgentToolError("NOT_FOUND", `Content item not found: ${input.contentItemId}`);
    const writing = readContentWriting(item);
    if (!writing) {
      throw new AgentToolError("VALIDATION_ERROR", "Only writing drafts can be edited by this tool", {
        reason: "not_a_writing_draft",
      });
    }
    if (!EDITABLE_STATUSES.has(item.status)) {
      throw new AgentToolError("CONFLICT", `Cannot edit content in "${item.status}" status`, {
        status: item.status,
      });
    }
    if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== item.updatedAt) {
      throw new AgentToolError("CONFLICT", "Content item changed since it was read", {
        currentUpdatedAt: item.updatedAt,
      });
    }
    if (input.threadTexts !== undefined && item.contentType !== "thread") {
      throw new AgentToolError("VALIDATION_ERROR", "threadTexts is only valid for a thread");
    }
    const continuations =
      input.threadTexts !== undefined
        ? normalizedThreadTexts(input.threadTexts)
        : writing.units.texts.slice(1);
    if (item.contentType === "thread" && !continuations?.length) {
      throw new AgentToolError("VALIDATION_ERROR", "A thread requires at least one continuation unit");
    }
    validateUpdateMedia(input.mediaAssetIds);

    const body =
      input.body !== undefined
        ? normalizedNonBlank(input.body, "body")
        : writing.units.texts[0];
    const units = buildWritingUnits([body, ...(continuations ?? [])]);
    const updatedAt = Math.max(Math.floor(Date.now() / 1000), item.updatedAt + 1);
    db.update(contentItems)
      .set({
        body,
        ...(input.title !== undefined ? { title: input.title.trim() || null } : {}),
        platformData: mergeContentWriting(item.platformData, { units }),
        updatedAt,
      })
      .where(eq(contentItems.id, item.id))
      .run();

    if (input.mediaAssetIds !== undefined) {
      db.delete(mediaAttachments)
        .where(
          and(
            eq(mediaAttachments.parentType, "content_item"),
            eq(mediaAttachments.parentId, item.id),
            eq(mediaAttachments.role, "attachment"),
          ),
        )
        .run();
      for (const assetId of input.mediaAssetIds) {
        linkMediaToContent(assetId, item.id, "agent:update_content_draft");
      }
    }

    return {
      contentItemId: item.id,
      status: item.status,
      updatedAt,
      units: { count: units.count, chars: units.chars },
      capability: writing.capability,
    };
  });
}

function sourceView(source: Record<string, unknown>, launchScope: string, includeLocalOnly: boolean) {
  const content =
    source.kind === "content_item" && typeof source.contentItemId === "string"
      ? getContentItem(source.contentItemId)
      : undefined;
  const sensitivity = effectiveSourceSensitivity({
    stored: source,
    launchScope,
    content: content
      ? { contentType: content.contentType, direction: content.direction }
      : undefined,
  });
  const approved = sensitivity.contextApproval === true;
  const redacted = sensitivity.level === "private" && !approved;
  // An item of another, private launch: as in get_content. The claims taken from it belong to this launch.
  const followsLaunch = Boolean(content) && launchScope !== "local_only" && !approved && !includeLocalOnly &&
    listPrivateLaunchItemIds([content!.id]).has(content!.id);
  const base = {
    ...(typeof source.id === "string" ? { id: source.id } : {}),
    ...(typeof source.kind === "string" ? { kind: source.kind } : {}),
    sensitivity,
  };

  if (source.kind === "content_item") {
    return {
      ...base,
      ...(typeof source.contentItemId === "string"
        ? { contentItemId: source.contentItemId }
        : {}),
      ...(typeof source.sha256 === "string" ? { sha256: source.sha256 } : {}),
      ...(typeof source.contentType === "string" ? { contentType: source.contentType } : {}),
      ...(source.direction === "inbound" || source.direction === "outbound" || source.direction === null
        ? { direction: source.direction }
        : {}),
      ...(redacted
        ? { redacted: true as const }
        : {
            ...(typeof source.title === "string" && !followsLaunch ? { title: source.title } : {}),
            body: followsLaunch && content?.status !== "published" ? null : content?.body ?? null,
            ...(followsLaunch ? { itemRedacted: true as const } : {}),
          }),
    };
  }
  if (source.kind === "url") {
    return {
      ...base,
      ...(typeof source.url === "string" ? { url: source.url } : {}),
      ...(typeof source.retrievedAt === "number" ? { retrievedAt: source.retrievedAt } : {}),
      ...(typeof source.sha256 === "string" ? { sha256: source.sha256 } : {}),
      ...(redacted
        ? { redacted: true as const }
        : {
            ...(typeof source.title === "string" ? { title: source.title } : {}),
            ...(typeof source.excerpt === "string" ? { excerpt: source.excerpt } : {}),
          }),
    };
  }
  if (source.kind === "file") {
    return {
      ...base,
      ...(typeof source.path === "string" ? { path: source.path } : {}),
      ...(typeof source.sha256 === "string" ? { sha256: source.sha256 } : {}),
      ...(redacted ? { redacted: true as const } : {}),
    };
  }
  if (source.kind === "note") {
    return {
      ...base,
      ...(typeof source.enteredAt === "number" ? { enteredAt: source.enteredAt } : {}),
      ...(redacted
        ? { redacted: true as const }
        : typeof source.text === "string"
          ? { text: source.text }
          : {}),
    };
  }
  if (source.kind === "brief") {
    return {
      ...base,
      ...(typeof source.launchId === "string" ? { launchId: source.launchId } : {}),
      ...(redacted ? { redacted: true as const } : {}),
    };
  }
  return { ...base, ...(redacted ? { redacted: true as const } : {}) };
}

function projectLaunchWriting(
  writing: Record<string, unknown> | null,
  sourceViews: ReturnType<typeof sourceView>[],
  spineView: ReturnType<typeof projectSpine>,
  includeSources: boolean,
): Record<string, unknown> | null {
  if (!writing) return null;
  const surfaces = parseArray(writing.surfaces).flatMap((entry) => {
    const surface = parseSurfaceId(entry.surface);
    if (!surface || typeof entry.platform !== "string") return [];
    return [
      {
        platform: entry.platform,
        surface,
        ...(typeof entry.targetId === "string" ? { targetId: entry.targetId } : {}),
      },
    ];
  });
  const runs = parseArray(writing.runs).flatMap((entry) => {
    if (typeof entry.workflowRunId !== "string" || typeof entry.startedAt !== "number") return [];
    return [
      {
        workflowRunId: entry.workflowRunId,
        ...(typeof entry.mode === "string" ? { mode: entry.mode } : {}),
        startedAt: entry.startedAt,
        ...(typeof entry.rtxThreadSlug === "string"
          ? { rtxThreadSlug: entry.rtxThreadSlug }
          : {}),
      },
    ];
  });
  return {
    ...(writing.schemaVersion === 1 ? { schemaVersion: 1 } : {}),
    ...(typeof writing.goal === "string" ? { goal: writing.goal } : {}),
    surfaces,
    ...(typeof writing.voicePrecedence === "string"
      ? { voicePrecedence: writing.voicePrecedence }
      : {}),
    ...(typeof writing.approvalPolicy === "string"
      ? { approvalPolicy: writing.approvalPolicy }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(writing, "voiceProfile")
      ? { voiceProfile: writing.voiceProfile }
      : {}),
    runs,
    ...(includeSources ? { sources: sourceViews } : {}),
    ...(spineView ? { spine: includeSources ? spineView : withoutSources(spineView) } : {}),
  };
}

/** The mark stands for the binding, which is a hash of the claim's text. The person's words can quote it. */
function boundApprovalView(value: unknown, hidden: boolean) {
  const { boundTo: _boundTo, ...stored } = parseObject(value);
  const approval: Record<string, unknown> = { ...stored, [GIVEN_BY_ID]: true };
  if (!hidden) return approval;
  const { note: _note, ...evidence } = parseObject(approval.evidence);
  return { ...approval, evidence };
}

function projectSpine(
  writing: Record<string, unknown> | null,
  launchScope: string,
  includeLocalOnly: boolean,
  isNicheHidden: boolean,
  hiddenTexts: ReadonlySet<string>,
) {
  const stored = parseObject(writing?.spine);
  if (!stored.id || !stored.hash) return null;
  const spine = withoutHiddenTexts(stored, hiddenTexts);
  const sourceViews = parseArray(spine.sources).map((source) => sourceView(source, launchScope, includeLocalOnly));
  const redacted = hiddenClaimSourceIds(writing ?? {}, launchScope);
  const privateItems = new Set<string>();
  for (const source of sourceViews) {
    if ("itemRedacted" in source && source.itemRedacted && typeof source.id === "string") {
      privateItems.add(source.id);
    }
  }
  const claims = parseArray(spine.claims).map((claim) => {
    const hidden = typeof claim.sourceId === "string" && redacted.has(claim.sourceId);
    return {
      ...(hidden ? hiddenClaimView(claim) : claim),
      ...(isBoundApproval(claim.outputApproval)
        ? { outputApproval: boundApprovalView(claim.outputApproval, hidden) }
        : {}),
    };
  });
  return {
    schemaVersion: spine.schemaVersion,
    id: spine.id,
    launchId: spine.launchId,
    goal: spine.goal,
    audience: spine.audience,
    // Only a part that is stored as a plain text is hidden as a whole.
    ...Object.fromEntries(Object.keys(SPINE_TEXTS).flatMap((part) => spine[`${part}Redacted`] === true ? [[`${part}Redacted`, true]] : [])),
    sources: sourceViews,
    claims,
    message: messageView(spine, redacted, {
      // Any reason can name the audience, so a niche that this answer hides hides them all.
      all: hiddenTexts.has(SELECTION) || isNicheHidden,
      items: privateItems,
    }),
    extractedBy: spine.extractedBy,
    hash: stored.hash,
  };
}

function withoutSources({ sources: _sources, ...spineView }: NonNullable<ReturnType<typeof projectSpine>>) {
  return spineView;
}

function describeVariantFacts(
  spineView: NonNullable<ReturnType<typeof projectSpine>>,
  locators: ReadonlyMap<unknown, unknown>,
  draft: VariantWritingProjection,
  objective: AccountObjective | null | undefined,
): FactUse {
  if (isRequestWithoutNote(draft)) return { needed: [], alsoUsed: [], sellerProof: [], noNote: true };
  return describeFactUse(spineView, draft.claimMap, objective, locators);
}

function resolveContextVoice(writing: Record<string, unknown> | null) {
  const pinned = parseObject(writing?.voiceProfile);
  if (typeof pinned.id === "string" && typeof pinned.version === "number") {
    try {
      const result = getVoiceProfile(pinned.id, pinned.version);
      return {
        profile: result.profile,
        status: result.profile.status === "superseded" ? "pinned_superseded" : "pinned",
        ...(result.active ? { activeVersion: result.active.version } : {}),
        candidates: [],
      };
    } catch {
      return { profile: null, status: "missing", candidates: [] };
    }
  }
  const active = resolveActiveVoiceProfileContext();
  return {
    profile: active.profile,
    status: active.status === "unclaimed_only"
      ? "unclaimed_only"
      : active.profile
        ? (active.ambiguous ? "ambiguous" : "active")
        : "none",
    candidates: active.candidates,
  };
}

function requestedWritingSurfaces(
  inputSurfaces: z.infer<typeof getWritingContextSchema>["surfaces"],
  writing: Record<string, unknown> | null,
) {
  const stored = parseArray(writing?.surfaces)
    .map((entry) => parseSurfaceId(entry.surface))
    .filter((surface): surface is NonNullable<typeof surface> => Boolean(surface));
  return [...new Set([...(inputSurfaces ?? []), ...stored])];
}

/** The intent fields the thread card reads (#549): goal, objective reference and ask. */
function projectVariantIntent(variant: { metadata: unknown }) {
  const record = readWritingIntentRecord(parseObject(parseObject(variant.metadata).writing).intent);
  if (!record) return null;
  return {
    goal: record.goal,
    objective: record.objective ?? null,
    ask: record.ask ?? null,
  };
}

export async function handleGetWritingContext(
  input: z.infer<typeof getWritingContextSchema>,
) {
  if (!getLaunchById(input.launchId)) throw new AgentToolError("NOT_FOUND", `Launch not found: ${input.launchId}`);
  // Observe the objective's workspace sources first (#549, ADR-549-24), so the variants below
  // already reflect any revocation a changed source caused.
  const objectiveObservation = await observeObjectiveSources(input.launchId);
  const evidenceKey = ensureEvidenceKey(input.launchId);
  const launch = getLaunchById(input.launchId)!;
  // The sources and the brief have a rule of their own: an approval, not the flag.
  const isHidden = launch.scope === "local_only" && !input.includeLocalOnly;
  const writing = launchWriting(launch);
  const sources = parseArray(writing?.sources);
  const surfaces = requestedWritingSurfaces(input.surfaces, writing);
  const audienceSpec = parseObject(launch.audienceSpec);
  const nicheIds = Array.isArray(audienceSpec.nicheIds)
    ? audienceSpec.nicheIds.filter((id): id is string => typeof id === "string")
    : [];
  const niches = isHidden ? [] : nicheIds.flatMap((id) => {
    const niche = getNicheById(id);
    if (!niche) return [];
    const redacted = niche.scope === "local_only" && !input.includeLocalOnly;
    return [{
      id: niche.id,
      name: redacted ? null : niche.name,
      description: redacted ? null : niche.description,
      scope: niche.scope,
      ...(redacted ? { redacted: true } : {}),
    }];
  });
  // The spine can name a niche that isn't in `niches`, so it has no mark there. An unknown one could be anything.
  const isNicheHidden = launchNicheIds(launch).some((id) => {
    const niche = getNicheById(id);
    return !niche || (niche.scope === "local_only" && !input.includeLocalOnly);
  });
  const platforms = new Set(surfaces.map((surface) => surface.split("/")[0]));
  const personality = await getPersonalityBindingView();
  const compatibleTargetIds = new Set(personality.status.compatibleTargets);
  const targets = listPlatformTargets().flatMap((target) => {
    if (!platforms.has(target.platform)) return [];
    const view = toPlatformTargetView(target);
    return [
      {
        id: view.id,
        platform: view.platform,
        kind: view.kind,
        name: view.name,
        handle: view.handle,
        isDefault: view.isDefault,
        status: view.status,
        capabilities: view.capabilities,
        represents: view.represents,
        compatible: compatibleTargetIds.has(view.id),
        ...(view.personalityDecision
          ? { bindingIdAtDecision: view.personalityDecision.bindingIdAtDecision }
          : {}),
      },
    ];
  });
  const capabilities = Object.fromEntries(
    surfaces.map((surface) => [surface, getSurfaceCapabilities(surface)]),
  );
  const hiddenTexts = hiddenLaunchTexts(launch, input.includeLocalOnly ?? false);
  const spineView = projectSpine(writing, launch.scope, input.includeLocalOnly ?? false, isNicheHidden, hiddenTexts);
  const locators = new Map(parseArray(parseObject(writing?.spine).claims).map((claim) => [claim.id, claim.locator]));
  const composition = launchCompositionSchema.safeParse(writing?.composition);
  const objective = composition.success ? composition.data.objective : null;
  const arePrivateEntriesThere = readPrivateEntriesCheck(launch, input.includeLocalOnly ?? false);
  const variants = listVariantsByLaunchId(launch.id).map((variant) => {
    const projection = readVariantWritingProjection(variant);
    const textJudgement = !isHidden && projection ? describeTextJudgement(projection, spineView) : null;
    const variantPersonality = projection?.personality;
    const currentPersonality = Boolean(
      variantPersonality
      && personality.status.binding?.id === variantPersonality.bindingId
      && personality.status.workspace.slug === variantPersonality.workspaceSlug
      && personality.status.binding.sourceHash === variantPersonality.bindingSourceHash
      && personality.status.binding.personalityHash === variantPersonality.personalityHash
      && personality.status.binding.identity.selfContactId === variantPersonality.identity.selfContactId
      && personality.status.binding.identity.representedOrgId
        === variantPersonality.identity.representedOrgId
      && personality.status.status !== "drifted"
      && personality.status.status !== "unavailable"
      && (!variantPersonality.target || targets.some((target) =>
        target.id === variantPersonality.target?.targetId
        && compatibleTargetIds.has(target.id)
        && JSON.stringify(target.represents) === JSON.stringify(variantPersonality.target.represents)))
      && auditPersonalityMatchesSnapshot(variantPersonality, projection?.audit?.personality)
      && projection?.audit?.personality?.currentSourceHash === personality.status.currentSourceHash
      && projection?.audit?.personality?.statusAtAudit === personality.status.status
      && (personality.status.status !== "source_stale" || (
        projection.approval?.by === "user"
        && Boolean(projection.approval.evidence)
        && hasExactPersonalitySourceStaleFinding(projection.audit?.findings ?? [], {
          bindingSourceHash: variantPersonality.bindingSourceHash,
          currentSourceHash: personality.status.currentSourceHash!,
        })
      ))
    );
    return {
      id: variant.id,
      label: isHidden ? null : variant.label,
      status: variant.status,
      ...(projection?.platform ? { platform: projection.platform } : {}),
      ...(projection?.surface ? { surface: projection.surface } : {}),
      ...(projection?.audit?.verdict ? { auditVerdict: projection.audit.verdict } : {}),
      ...(projection?.approval?.state ? { approvalState: projection.approval.state } : {}),
      ...(projection?.approval?.riskTier ? { riskTier: projection.approval.riskTier } : {}),
      ...(typeof projection?.approval?.revokedReason === "string"
        ? { revokedReason: projection.approval.revokedReason }
        : {}),
      auditStale: Boolean(
        projection?.audit &&
          projection.audit.inputHash !== computeAuditInputHash(variant.body, projection),
      ),
      materializedContentItemId: projection?.materializedContentItemId ?? variant.contentItemId,
      revisionRequest: isHidden ? null : projection?.revisionRequest ?? null,
      contentItemStatus: variant.contentItemId ? getContentItem(variant.contentItemId)?.status ?? null : null,
      lineage: projection?.lineage ?? null,
      ...repostForAgent(projection, launch),
      intent: isHidden ? null : projectVariantIntent(variant),
      // Computed on read, so it also holds for older drafts. A draft of an earlier spine has none,
      // and a private launch shows them like its intents.
      facts: !isHidden && spineView && projection?.spine?.hash === spineView.hash
        ? describeVariantFacts(spineView, locators, projection, objective)
        : null,
      // The agent's own view of the text (#552). Nothing that decides about approval or sending reads it.
      textJudgement: textJudgement && !arePrivateEntriesThere(projection?.textJudgement)
        ? withoutReasons(textJudgement)
        : textJudgement,
      personality: variantPersonality ?? null,
      personalityState: !variantPersonality
        ? "legacy_unbound"
        : currentPersonality
          ? personality.status.status
          : "stale",
      ...outdatedDecision(launch, variant),
      updatedAt: variant.updatedAt,
    };
  });

  const { level: briefLevel, contextApproval: isBriefApproved } = briefSensitivity(launch);
  const briefRedacted = briefLevel === "private" && isBriefApproved !== true;
  const includeLocalOnly = input.includeLocalOnly ?? false;
  const sourceViews = sources.map((source) => sourceView(source, launch.scope, includeLocalOnly));
  const writingView = projectLaunchWriting(writing, sourceViews, spineView, input.includeSources);
  if (writingView && writing && evidenceKey) {
    // approve_launch_evidence asks for it, so that what was read is what gets approved (#562).
    writingView.evidenceRevision = evidenceRevision(launch.id, writing, evidenceKey);
  }
  if (writingView && composition.success) {
    // The stamped scope, projected so the agent reads the operator's objective from Signals rather
    // than only from the brief (#549, ADR-549-12). The scope token is never stored in plaintext.
    writingView.composition = {
      consumer: composition.data.consumer,
      mandate: composition.data.mandate,
      workflowRunId: composition.data.workflowRunId,
      surfaces: composition.data.surfaces,
      objective: isHidden ? null : composition.data.objective ?? null,
    };
    writingView.objectiveSource = composition.data.objective && !isHidden
      ? objectiveObservation?.objectiveSource ?? null
      : null;
  }
  const voice = resolveContextVoice(writing);

  const answer = {
    launch: {
      id: launch.id,
      name: isHidden ? null : launch.name,
      status: launch.status,
      scope: launch.scope,
      primaryPlatform: launch.primaryPlatform,
      audienceSpec: isHidden ? null : audienceSpec,
      ...(isHidden
        ? {
            redacted: true as const,
            message: "This launch is private: its name, audience, message texts, variant labels, intents, facts, text judgements, revision requests and reasons for sources and claims are left out. includeLocalOnly: true returns them, for work on this launch.",
          }
        : {}),
      brief: briefRedacted ? null : launch.brief,
      ...(briefRedacted ? { briefRedacted: true as const } : {}),
      writing: writingView,
    },
    niches,
    ...(input.includeSources
      ? { sources: sourceViews }
      : {}),
    targets,
    capabilities,
    variants,
    voiceProfile: voice.profile,
    voice: {
      status: voice.status,
      candidates: voice.candidates,
      ...("activeVersion" in voice && voice.activeVersion
        ? { activeVersion: voice.activeVersion }
        : {}),
    },
    personality: personality.status,
    approvalPolicy: typeof writing?.approvalPolicy === "string" ? writing.approvalPolicy : getWritingApprovalPolicy(),
  };
  // Decided from the finished answer. The two source lists are looked at also when the caller left them out.
  // `briefRedacted` is set for a private launch without a brief, too, and then it hides nothing.
  const { briefRedacted: _briefRedacted, ...launchView } = answer.launch;
  const isBriefHidden = briefRedacted && Boolean(launch.brief?.trim());
  if (!isBriefHidden && !isNicheHidden && !hidesText([{ ...answer, launch: launchView }, sourceViews, spineView])) return answer;
  return {
    ...answer,
    variants: variants.map((variant) => ({
      ...variant,
      textJudgement: variant.textJudgement && withoutReasons(variant.textJudgement),
    })),
  };
}
