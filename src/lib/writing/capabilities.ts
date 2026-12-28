import type { Platform } from "@/lib/db/platforms";
import { REPOST_SURFACE, SURFACE_IDS, type SurfaceId } from "@/lib/writing/surfaces";

export type PublishCapability =
  | "direct"
  | "beta"
  | "draft_only"
  | "export_only"
  | "unsupported";

export type CapabilityState = "supported" | "beta" | "unsupported";

export type SurfaceCapabilities = {
  research: CapabilityState;
  draft: CapabilityState;
  audit: CapabilityState;
  export: CapabilityState;
  target: CapabilityState;
  publish: PublishCapability;
  metrics: CapabilityState;
  engage: CapabilityState;
  /**
   * Mandate the surface itself carries.
   *
   * Composed replies, comments and direct messages stay proposals. Standalone X replies keep
   * this mandate for publishing and require separate explicit engagement approval. A
   * caller cannot recover policy approval by pointing `generationMetadata.agent.workflowRunId` at
   * some other run — changing the mandate would mean changing what the artifact *is*.
   */
  mandate: "assist_only" | null;
  notes?: string;
};

const supportedPublish = (
  publish: "direct" | "beta",
  metrics: CapabilityState,
  notes: string,
): SurfaceCapabilities => ({
  research: "supported",
  draft: "supported",
  audit: "supported",
  export: "supported",
  target: "supported",
  publish,
  metrics,
  engage: "unsupported",
  mandate: null,
  notes,
});

/**
 * Nurture proposals stay assist-only. A standalone X reply additionally has
 * an engagement adapter, separate from timeline publishing.
 */
const assistOnlySurface = (notes: string): SurfaceCapabilities => ({
  research: "supported",
  draft: "supported",
  audit: "supported",
  export: "supported",
  target: "supported",
  publish: "draft_only",
  metrics: "unsupported",
  engage: "unsupported",
  mandate: "assist_only",
  notes,
});

const futureSurface = (
  publish: "draft_only" | "export_only",
  target: CapabilityState,
  notes: string,
): SurfaceCapabilities => ({
  research: "unsupported",
  draft: "unsupported",
  audit: "unsupported",
  export: publish === "export_only" ? "supported" : "unsupported",
  target,
  publish,
  metrics: "unsupported",
  engage: "unsupported",
  mandate: null,
  notes,
});

export const WRITING_SURFACE_CAPABILITIES: Record<SurfaceId, SurfaceCapabilities> = {
  "x/post": supportedPublish("direct", "supported", "x-publish.cjs"),
  "x/thread": supportedPublish("direct", "supported", "x-publish.cjs"),
  "x/reply": {
    ...assistOnlySurface("Standalone X replies require per-reply user approval via x-reply.cjs or the dashboard. Nurture proposals remain assist-only."),
    engage: "supported",
  },
  "x/quote": futureSurface(
    "draft_only",
    "supported",
    "Quote publish exists; its writing overlay lands in #353.",
  ),
  "x/direct_message": assistOnlySurface("Draft/audit only; DM sending has no adapter."),
  "linkedin/post": supportedPublish(
    "beta",
    "unsupported",
    "Shared connections are verify-only; use a dedicated connection for multiple members.",
  ),
  "linkedin/quote": {
    ...supportedPublish("beta", "unsupported", "Repost with your own words. Draft, audit and approval only: Signals has no publisher for it yet."),
    publish: "draft_only",
  },
  "linkedin/comment": assistOnlySurface("Draft/audit only; comment submission has no adapter."),
  "linkedin/direct_message": assistOnlySurface(
    "Draft/audit only; message and InMail sending have no adapter.",
  ),
  "facebook/post": supportedPublish(
    "direct",
    "unsupported",
    "Target kind may be profile or page; publisher is facebook-publish.cjs.",
  ),
  "facebook/comment": assistOnlySurface("Draft/audit only; comment submission has no adapter."),
  "facebook/direct_message": assistOnlySurface(
    "Draft/audit only; message sending has no adapter.",
  ),
  "threads/post": futureSurface("draft_only", "unsupported", "No target adapter or publisher."),
  "threads/thread": futureSurface("draft_only", "unsupported", "No target adapter or publisher."),
  "instagram/caption": futureSurface("draft_only", "unsupported", "No target adapter or publisher."),
  "instagram/carousel": futureSurface("draft_only", "unsupported", "No target adapter or publisher."),
  "tiktok/caption": futureSurface("draft_only", "unsupported", "No target adapter or publisher."),
  "tiktok/script": futureSurface("draft_only", "unsupported", "No target adapter or publisher."),
  "youtube/title": futureSurface("draft_only", "unsupported", "No target adapter or publisher."),
  "youtube/description": futureSurface("draft_only", "unsupported", "No target adapter or publisher."),
  "youtube/community_post": futureSurface("draft_only", "unsupported", "No target adapter or publisher."),
  "youtube/hook_script": futureSurface("draft_only", "unsupported", "No target adapter or publisher."),
  "youtube/thumbnail_brief": futureSurface(
    "export_only",
    "unsupported",
    "Exportable brief; no target adapter or publisher.",
  ),
};

export function getSurfaceCapabilities(surface: SurfaceId): SurfaceCapabilities {
  return WRITING_SURFACE_CAPABILITIES[surface];
}

/**
 * Whether a surface may reach a publish/send adapter at all.
 *
 * The publish lane asks this instead of re-deriving the `direct | beta` pair, so a surface added
 * with `draft_only`/`export_only`/`unsupported` is unreachable by construction.
 */
export function canReachPublishAdapter(capability: PublishCapability): boolean {
  return capability === "direct" || capability === "beta";
}

/**
 * Whether the surface is an assist-only proposal surface.
 *
 * Intrinsic to the artifact, so it holds even when the caller's run pointer is wrong or forged.
 */
export function isAssistOnlySurface(surface: SurfaceId): boolean {
  return WRITING_SURFACE_CAPABILITIES[surface].mandate === "assist_only";
}

/**
 * Whether only a person can approve a draft of this surface, whatever policy the launch has. A repost
 * puts the account's name next to somebody else's post (#563).
 */
export function needsExplicitApproval(surface: SurfaceId): boolean {
  return isAssistOnlySurface(surface) || surface === REPOST_SURFACE;
}

export const ASSIST_ONLY_SURFACES: readonly SurfaceId[] = SURFACE_IDS.filter(isAssistOnlySurface);

const PUBLISH_RANK: Record<PublishCapability, number> = {
  unsupported: 0,
  export_only: 1,
  draft_only: 2,
  beta: 3,
  direct: 4,
};

export function publishCapabilityForPlatform(platform: Platform): PublishCapability {
  let capability: PublishCapability = "draft_only";
  for (const surface of SURFACE_IDS) {
    if (!surface.startsWith(`${platform}/`)) continue;
    const candidate = WRITING_SURFACE_CAPABILITIES[surface].publish;
    if (PUBLISH_RANK[candidate] > PUBLISH_RANK[capability]) capability = candidate;
  }
  return capability;
}

function collectPublishCapablePlatforms(): readonly Platform[] {
  const platforms = new Set<Platform>();
  for (const surface of SURFACE_IDS) {
    const publish = WRITING_SURFACE_CAPABILITIES[surface].publish;
    if (publish === "direct" || publish === "beta") {
      platforms.add(surface.split("/")[0] as Platform);
    }
  }
  return [...platforms];
}

export const PUBLISH_CAPABLE_PLATFORMS = collectPublishCapablePlatforms();
