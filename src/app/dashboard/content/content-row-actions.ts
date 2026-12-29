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
  /** An attempt of this post, the last or an earlier one, hasn't reported anything for a long time. */
  hasStalledJob: boolean;
  /** A post is recorded for every profile of the last job, or that job is published and the text was changed since. */
  isRecorded?: boolean;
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
  hasStalledJob,
  isRecorded = false,
  editorLosesPart = false,
  fromWritingWorkflow = false,
}: ContentRowActionOptions): ContentRowActionKind[] {
  const actions: ContentRowActionKind[] = [];

  if (status === "draft") actions.push(editorLosesPart && !fromWritingWorkflow ? "retry" : "edit");
  if (status === "failed" && hasRetryPayload && !fromWritingWorkflow) {
    // Retry would always be refused then. The editor sends the text as the person has it now.
    if (!isRecorded) actions.push("retry");
    else if (!editorLosesPart) actions.push("edit");
  }
  if (hasThread) actions.push("open-thread");
  if (hasPlatformUrl) actions.push("open-platform");
  if (hasStalledJob) actions.push("mark-failed");

  return actions;
}

export function getOpenPlatformLabel(platform: string | null): string {
  return platform ? `Open on ${platform}` : "Open on platform";
}
