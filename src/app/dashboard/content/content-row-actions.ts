export type ContentRowActionKind =
  | "edit"
  | "retry"
  | "open-thread"
  | "open-platform"
  | "mark-failed";

/** Whether a job posts more than the editor knows, which is the text and the media. */
export function isMoreThanText(payload: { kind?: string; threadTexts?: string[] } | undefined): boolean {
  return (payload?.kind ?? "original") !== "original" || Boolean(payload?.threadTexts?.length);
}

/** Whether a post comes from the writing workflow. Only an approval lets it out, which a failed post doesn't have. */
export function isFromWritingWorkflow(platformData: string | null | undefined): boolean {
  try {
    const data: unknown = JSON.parse(platformData ?? "null");
    return typeof data === "object" && data !== null && Object.hasOwn(data, "writing");
  } catch {
    return false;
  }
}

interface ContentRowActionOptions {
  status: string;
  hasRetryPayload: boolean;
  hasThread: boolean;
  hasPlatformUrl: boolean;
  stale: boolean;
  hasJob: boolean;
  /** The last job failed, and the editor would send only a part of it. */
  editorLosesPart?: boolean;
  /** Retry would always be refused. */
  fromWritingWorkflow?: boolean;
}

export function getContentRowActionKinds({
  status,
  hasRetryPayload,
  hasThread,
  hasPlatformUrl,
  stale,
  hasJob,
  editorLosesPart = false,
  fromWritingWorkflow = false,
}: ContentRowActionOptions): ContentRowActionKind[] {
  const actions: ContentRowActionKind[] = [];

  if (status === "draft") actions.push(editorLosesPart && !fromWritingWorkflow ? "retry" : "edit");
  if (status === "failed" && hasRetryPayload && !fromWritingWorkflow) actions.push("retry");
  if (hasThread) actions.push("open-thread");
  if (hasPlatformUrl) actions.push("open-platform");
  if ((status === "failed" || stale) && hasJob) actions.push("mark-failed");

  return actions;
}

export function getOpenPlatformLabel(platform: string | null): string {
  return platform ? `Open on ${platform}` : "Open on platform";
}
