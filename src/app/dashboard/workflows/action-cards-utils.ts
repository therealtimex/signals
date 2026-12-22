/** X enrich cards show RTX migration steps even when Signals X OAuth is disconnected. */
export const ENRICH_ACTION_IDS = new Set(["x-enrich", "x-enrich-low"]);

export function actionNeedsPlatformConnection(
  actionId: string,
  actionType: "api" | "upload",
  isConnected: boolean,
  isLoading: boolean
): boolean {
  if (actionType === "upload") return false;
  if (ENRICH_ACTION_IDS.has(actionId)) return false;
  return !isConnected && !isLoading;
}

/**
 * What to tell someone whose data was imported but whose run, or one of whose
 * runs, could not be recorded (`historyWarning` in the import routes' answers).
 */
export function importHistoryNotice(
  imported: "contacts" | "archive",
  result: { added: number; updated: number; workflowRunId: string | null }
): string {
  const wrote = result.added + result.updated > 0;
  const outcome = imported === "contacts" ? "Your contacts are imported." : "Your archive is imported.";
  // An X archive records two runs, so one of them can be there.
  if (result.workflowRunId) {
    return wrote
      ? `${outcome} Only part of the history is missing, so Runs doesn't show all of this import.`
      : "Part of this import's history is missing, so Runs doesn't show all of it.";
  }
  return wrote
    ? `${outcome} Only the history entry is missing, so this import isn't listed in Runs.`
    : "This import's history entry is missing, so it isn't listed in Runs.";
}

export function getActionRunButtonLabel(
  actionId: string,
  opts: {
    needsConnection: boolean;
    restrictionNavigateTo?: string;
    hasRestriction: boolean;
    isRunning: boolean;
    isUpload?: boolean;
  }
): string {
  if (opts.needsConnection) return "Connect first";
  if (opts.restrictionNavigateTo) return "Go to Settings";
  if (opts.hasRestriction) return "Restricted";
  if (opts.isRunning) return "Running...";
  if (ENRICH_ACTION_IDS.has(actionId)) return "Show RTX steps";
  if (opts.isUpload) return "Import…";
  return "Run";
}
