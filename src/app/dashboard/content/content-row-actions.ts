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

interface ContentRowActionOptions {
  status: string;
  hasRetryPayload: boolean;
  hasThread: boolean;
  hasPlatformUrl: boolean;
  stale: boolean;
  hasJob: boolean;
  /** The last job failed, and the editor would send only a part of it. */
  editorLosesPart?: boolean;
}

export function getContentRowActionKinds({
  status,
  hasRetryPayload,
  hasThread,
  hasPlatformUrl,
  stale,
  hasJob,
  editorLosesPart = false,
}: ContentRowActionOptions): ContentRowActionKind[] {
  const actions: ContentRowActionKind[] = [];

  if (status === "draft") actions.push(editorLosesPart ? "retry" : "edit");
  if (status === "failed" && hasRetryPayload) actions.push("retry");
  if (hasThread) actions.push("open-thread");
  if (hasPlatformUrl) actions.push("open-platform");
  if ((status === "failed" || stale) && hasJob) actions.push("mark-failed");

  return actions;
}

export function getOpenPlatformLabel(platform: string | null): string {
  return platform ? `Open on ${platform}` : "Open on platform";
}
