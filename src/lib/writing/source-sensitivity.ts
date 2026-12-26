import { getContentItem } from "@/lib/db/queries/content";
import { contextApprovalHolds } from "@/lib/writing/evidence-approval";

export type SensitivityReason =
  | "public_default"
  | "private_content_type"
  | "inbound"
  | "user_marked"
  | "launch_local_only";

export type Sensitivity = {
  level: "public" | "private";
  reason: SensitivityReason;
  contextApproval?: true;
};

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function baseSensitivity(item: {
  contentType: string;
  direction: string | null;
}): Sensitivity {
  if (item.contentType === "email" || item.contentType === "dm") {
    return { level: "private", reason: "private_content_type" };
  }
  if (item.direction === "inbound") return { level: "private", reason: "inbound" };
  return { level: "public", reason: "public_default" };
}

export function effectiveSourceSensitivity(input: {
  stored: Record<string, unknown>;
  launchScope: string;
  content?: { contentType: string; direction: string | null };
}): Sensitivity {
  const stored = object(input.stored.sensitivity);
  const contextApproval = contextApprovalHolds(input.stored);
  if (input.launchScope === "local_only") {
    return {
      level: "private",
      reason: "launch_local_only",
      ...(contextApproval ? { contextApproval: true as const } : {}),
    };
  }
  if (input.content) {
    const base = baseSensitivity(input.content);
    if (base.level === "private") {
      return { ...base, ...(contextApproval ? { contextApproval: true as const } : {}) };
    }
  }
  if (stored.level === "private") {
    return {
      level: "private",
      reason:
        stored.reason === "private_content_type" ||
        stored.reason === "inbound" ||
        stored.reason === "launch_local_only"
          ? stored.reason
          : "user_marked",
      ...(contextApproval ? { contextApproval: true as const } : {}),
    };
  }
  return { level: "public", reason: "public_default" };
}

/** The sensitivity a stored source has for an agent, with the content item it points to. */
export function storedSourceSensitivity(source: Record<string, unknown>, launchScope: string): Sensitivity {
  const item = source.kind === "content_item" && typeof source.contentItemId === "string"
    ? getContentItem(source.contentItemId)
    : undefined;
  return effectiveSourceSensitivity({
    stored: source,
    launchScope,
    content: item ? { contentType: item.contentType, direction: item.direction } : undefined,
  });
}

/** Whether `get_writing_context` leaves the source's text out. */
export function isHiddenSource(source: Record<string, unknown>, launchScope: string): boolean {
  const sensitivity = storedSourceSensitivity(source, launchScope);
  return sensitivity.level === "private" && sensitivity.contextApproval !== true;
}

/** IDs of the sources whose claims are shown without their text. */
export function hiddenSourceIds(sources: unknown, launchScope: string): Set<unknown> {
  const ids = new Set<unknown>();
  for (const entry of Array.isArray(sources) ? sources : []) {
    const source = object(entry);
    if (isHiddenSource(source, launchScope)) ids.add(source.id);
  }
  return ids;
}

/**
 * IDs of the hidden sources that a claim can come from. A launch without a schema version can name in a
 * claim a source that stands only in the launch's own list.
 */
export function hiddenClaimSourceIds(writing: { sources?: unknown; spine?: unknown }, launchScope: string): Set<unknown> {
  const spineSources = object(writing.spine).sources;
  const inSpine = new Set((Array.isArray(spineSources) ? spineSources : []).map((entry) => object(entry).id));
  const others = [...hiddenSourceIds(writing.sources, launchScope)].filter((id) => !inSpine.has(id));
  return new Set([...hiddenSourceIds(spineSources, launchScope), ...others]);
}
