import type { SyncResult } from "@/lib/platforms/adapter";
import { sharedAddressNotes } from "@/lib/platforms/gmail/shared-address-notes";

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

type ImportCounts = { added: number; updated: number; skipped: number; failed: number };

/** Nothing written and at least one failed row: what the server records as a failed run. */
export function importFailedEntirely(result: ImportCounts): boolean {
  return result.failed > 0 && result.added + result.updated === 0;
}

const LINES_SHOWN = 10;

/** Which rows of the file were left out because they have no name. */
function withoutNameNote(lines: number[] = []): string | undefined {
  if (lines.length === 0) return undefined;
  const more = lines.length > LINES_SHOWN ? ` and ${lines.length - LINES_SHOWN} more` : "";
  const shown = lines.slice(0, LINES_SHOWN).join(", ");
  return `Rows left out because they have no name: ${lines.length} (${lines.length === 1 ? "line" : "lines"} ${shown}${more}).`;
}

/** "Imported contacts.csv: 3 added, 0 updated, 0 skipped", with the failed rows when there are any. */
export function importResultMessage(result: ImportCounts & Pick<SyncResult, "unclear" | "addedWithKnownAddress" | "rejectedCompanies" | "linesWithoutName"> & { fileName: string }): string {
  const counts = [
    `${result.added} added`,
    `${result.updated} updated`,
    `${result.skipped} skipped`,
    ...(result.failed > 0 ? [`${result.failed} failed`] : []),
  ].join(", ");
  const message = importFailedEntirely(result)
    ? `Import failed. ${result.fileName}: ${counts}`
    : `Imported ${result.fileName}: ${counts}`;
  const notes = [sharedAddressNotes(result), withoutNameNote(result.linesWithoutName)].filter(Boolean).join(" ");
  return notes ? `${message}. ${notes}` : message;
}

/**
 * What to tell someone whose data was imported but whose run, or one of whose
 * runs, could not be recorded (`historyWarning` in the import routes' answers).
 */
export function importHistoryNotice(
  imported: "contacts" | "archive",
  result: ImportCounts & { workflowRunId: string | null }
): string {
  // With failed rows, "only the history is missing" would be wrong.
  const complete = result.failed === 0 && result.added + result.updated > 0;
  const outcome = imported === "contacts" ? "Your contacts are imported." : "Your archive is imported.";
  // An X archive records two runs, so one of them can be there.
  if (result.workflowRunId) {
    return complete
      ? `${outcome} Only part of the history is missing, so Runs doesn't show all of this import.`
      : "Part of this import's history is missing, so Runs doesn't show all of it.";
  }
  return complete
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
