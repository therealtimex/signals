import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { AgentToolError, type AgentToolContext } from "@/lib/agent-tools/types";
import { createContentItem, getContentItem } from "@/lib/db/queries/content";
import { getLaunchById } from "@/lib/db/queries/launches";
import { getMediaAsset, MEDIA_DIR } from "@/lib/db/queries/media";
import { resolveTargetById } from "@/lib/db/queries/platform-targets";
import { listPrivateLaunchItemIds } from "@/lib/db/queries/private-entries";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { validateMediaFile, validateMediaSet } from "@/lib/media/constraints";
import { storeMediaUpload } from "@/lib/media/store-upload";
import {
  isPublishPlatformTarget,
  PUBLISH_JOB_KINDS,
  PUBLISH_PLATFORM_TARGETS,
} from "@/lib/publish/payload";
import { sendContentToAgent } from "@/lib/publish/send-to-agent";
import type { PublishPlatformTarget } from "@/lib/publish/types";
import { isProfilePublishTemplateConfig, readProfilePublishConfig } from "@/lib/workflows/profile-publish";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { readContentWriting, readContentWritingState } from "@/lib/writing/content-writing";
import { repostForAgent } from "@/lib/writing/repost-source";

export const uploadPublishMediaSchema = z.object({
  filename: z.string().min(1).max(255).regex(/^[^/\\]+$/),
  mimeType: z.string().min(1),
  dataBase64: z.string().min(1).describe("Standard base64 bytes without a data URL prefix or line breaks."),
  platformTarget: z.enum(PUBLISH_PLATFORM_TARGETS),
}).strict();

const continuations = z.array(z.string().trim().min(1).max(4000)).min(1).max(24);

export const createPublishDraftSchema = z.object({
  workflowRunId: z.string().min(1),
  targetId: z.string().min(1),
  contentType: z.enum(["post", "thread"]),
  title: z.string().max(300).optional(),
  body: z.string().max(65_536).describe("Post text or thread opener. May be empty for an X repost."),
  threadTexts: continuations.optional().describe("Ordered continuation posts. Required only for original X threads."),
}).strict();

export const sendContentToAgentSchema = z.object({
  contentItemId: z.string().min(1),
  targetId: z.string().min(1),
  mediaAssetIds: z.array(z.string().min(1)).max(10).optional(),
  kind: z.enum(PUBLISH_JOB_KINDS).optional(),
  sourcePostUrl: z.string().min(1).optional(),
  sourcePostId: z.string().min(1).optional(),
}).strict();

export async function handleUploadPublishMedia(input: z.infer<typeof uploadPublishMediaSchema>) {
  const { filename, mimeType, dataBase64, platformTarget } = input;
  // Reject oversize uploads before allocating the decoded file. Buffer.from alone
  // silently accepts malformed base64 and can produce a truncated upload.
  const padding = dataBase64.endsWith("==") ? 2 : dataBase64.endsWith("=") ? 1 : 0;
  const size = dataBase64.length * 3 / 4 - padding;
  const error = validateMediaFile({ name: filename, type: mimeType, size }, platformTarget);
  if (error) throw new AgentToolError("VALIDATION_ERROR", error);
  const bytes = Buffer.from(dataBase64, "base64");
  if (!bytes.length || bytes.toString("base64") !== dataBase64) {
    throw new AgentToolError("VALIDATION_ERROR", "Invalid base64 file data");
  }
  const file = new File([bytes], filename, { type: mimeType });
  const result = await storeMediaUpload(file, "compose", platformTarget);
  if (result.error !== undefined) throw new AgentToolError("VALIDATION_ERROR", result.error);
  return { mediaAssetId: result.asset.id };
}

function profilePlatform(workflowRunId: string, targetId: string) {
  const run = getWorkflowRun(workflowRunId);
  const config = parseTemplateConfig(run?.config);
  if (run?.status !== "running" || !isProfilePublishTemplateConfig(config)
    || !readProfilePublishConfig(config).targetIds.includes(targetId)) {
    throw new AgentToolError("VALIDATION_ERROR", "Expected a running Profile Publishing workflow and selected target");
  }
  const target = resolveTargetById(targetId);
  if (!target || target.status !== "active" || !isPublishPlatformTarget(target.platform)) {
    throw new AgentToolError("VALIDATION_ERROR", "Invalid publish target");
  }
  return target.platform;
}

export async function handleCreatePublishDraft(input: z.infer<typeof createPublishDraftSchema>) {
  const { workflowRunId, targetId, contentType, title, body, threadTexts } = input;
  const platformTarget = profilePlatform(workflowRunId, targetId);
  if (contentType === "thread" && (platformTarget !== "x" || !threadTexts || !body.trim())) {
    throw new AgentToolError("VALIDATION_ERROR", "A thread requires an X target, an opener and at least one continuation");
  }
  if (contentType === "post" && threadTexts) {
    throw new AgentToolError("VALIDATION_ERROR", "Only threads take continuation posts");
  }
  // B8 owns approval for these new items. Never rewrite an existing writing artifact.
  const item = createContentItem({
    contentType, title, body, platformTarget,
    status: "draft",
    origin: "authored",
    direction: "outbound",
    platformData: JSON.stringify({ workflowRunId, targetId, threadTexts }),
  });
  return { contentItemId: item.id, status: item.status };
}

function checkMedia(ids: string[], platform: PublishPlatformTarget) {
  const assets = ids.map((id) => {
    const asset = getMediaAsset(id);
    if (!asset || asset.scope !== "shared" || !existsSync(join(MEDIA_DIR, asset.storagePath))) {
      throw new AgentToolError("VALIDATION_ERROR", "Publish media is missing or private");
    }
    const error = validateMediaFile({
      name: asset.filename, type: asset.mimeType, size: asset.fileSize,
    }, platform);
    if (error) throw new AgentToolError("VALIDATION_ERROR", error);
    return asset;
  });
  const error = validateMediaSet(assets, platform);
  if (error) throw new AgentToolError("VALIDATION_ERROR", error);
}

export async function handleSendContentToAgent(
  input: z.infer<typeof sendContentToAgentSchema>,
  context?: AgentToolContext,
) {
  const { targetId, ...request } = input;
  const item = getContentItem(input.contentItemId);
  if (!item) throw new AgentToolError("NOT_FOUND", "Content item not found");
  let threadTexts: string[] | undefined;
  if (readContentWritingState(item).kind === "absent") {
    const data = parseTemplateConfig(item.platformData);
    if (typeof data.workflowRunId !== "string" || data.targetId !== targetId
      || item.origin !== "authored" || item.direction !== "outbound"
      || (item.contentType !== "post" && item.contentType !== "thread")) {
      throw new AgentToolError("VALIDATION_ERROR", "Expected a Profile Publishing draft for this target");
    }
    const platform = profilePlatform(data.workflowRunId, targetId);
    if (item.platformTarget !== platform) {
      throw new AgentToolError("VALIDATION_ERROR", "Draft platform does not match the target");
    }
    if (item.contentType === "thread") {
      const saved = continuations.safeParse(data.threadTexts);
      if (!saved.success) throw new AgentToolError("VALIDATION_ERROR", "Missing or invalid thread continuations");
      threadTexts = saved.data;
    }
    checkMedia(input.mediaAssetIds ?? [], platform);
  } else if (input.mediaAssetIds) {
    throw new AgentToolError("VALIDATION_ERROR", "Writing items use the approved media");
  }

  const result = await sendContentToAgent({
    ...request,
    text: item.body ?? "",
    threadTexts,
    platforms: [],
    targets: [{ targetId }],
    signalsBaseUrl: context?.signalsBaseUrl,
  });
  if (!result.success) {
    const code = result.errorCode === "writing_approval_required" ? "APPROVAL_REQUIRED"
      : result.httpStatus === 409 ? "CONFLICT"
      : result.httpStatus === 400 ? "VALIDATION_ERROR"
      : result.httpStatus === 404 ? "NOT_FOUND"
      : "EXECUTION_ERROR";
    throw new AgentToolError(code, result.error, { errorCode: result.errorCode });
  }
  const payload: Partial<typeof result.payload> = { ...result.payload };
  if (listPrivateLaunchItemIds([item.id]).has(item.id)) delete payload.title;
  // The agent that sends the item isn't the one that publishes it: a private source stays hidden here (#563).
  const writing = readContentWriting(item);
  if (!payload.sourcePost || !repostForAgent(writing, writing?.launchId ? getLaunchById(writing.launchId) : null).repostOfRedacted) {
    return { ...result, payload };
  }
  delete payload.sourcePost;
  delete payload.sourcePostUrl;
  return { ...result, payload: { ...payload, sourcePostRedacted: true as const } };
}
