import { NextRequest, NextResponse } from "next/server";
import { readLinkedInCsv, importLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import {
  getImportKind,
  readConnectionsCsv,
  type ImportKind,
} from "@/lib/platforms/linkedin/import-file";
import { IMPORT_HISTORY_WARNING, runContactImport, tryRecordImportRun } from "@/lib/workflows/record-import-run";

const LINKEDIN_IMPORT_SUBTYPE = "linkedin_connections";

export async function POST(req: NextRequest) {
  let file: File | null = null;
  let kind: ImportKind | null = null;
  const startedAt = Math.floor(Date.now() / 1000);

  try {
    const formData = await req.formData();
    file = formData.get("file") as File | null;

    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    kind = getImportKind(file.name);
    if (!kind) {
      return NextResponse.json(
        { error: "File must be a .csv or .zip LinkedIn export" },
        { status: 400 }
      );
    }

    const text = await readConnectionsCsv(file, kind);
    const { rows, linesWithoutName } = readLinkedInCsv(text);

    if (rows.length === 0) {
      throw new Error(
        "No valid rows found in CSV. Make sure it's a LinkedIn Connections export."
      );
    }

    const { result, run } = runContactImport({
      platform: "linkedin",
      importSubType: LINKEDIN_IMPORT_SUBTYPE,
      source: kind,
      fileName: file.name,
      startedAt,
      totalRows: rows.length,
    }, (runId) => ({
      ...importLinkedInCsv(rows, runId),
      ...(linesWithoutName.length > 0 ? { linesWithoutName } : {}),
    }));

    return NextResponse.json({
      success: true,
      result,
      totalRows: rows.length,
      source: kind,
      workflowRunId: run?.id ?? null,
      historyWarning: run ? undefined : IMPORT_HISTORY_WARNING,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Import failed";

    // Record failed attempts once we know a plausible export file was uploaded.
    if (file && kind) {
      tryRecordImportRun({
        platform: "linkedin",
        importSubType: LINKEDIN_IMPORT_SUBTYPE,
        source: kind,
        fileName: file.name,
        startedAt,
        error: message,
      });
    }

    const status =
      message.startsWith("File too large") ||
      message.includes("too large") ||
      message.startsWith("No valid rows")
        ? 400
        : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
