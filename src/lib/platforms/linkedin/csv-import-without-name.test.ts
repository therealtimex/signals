import { NextRequest } from "next/server";
import { beforeEach, expect, it } from "vitest";
import { POST } from "@/app/api/platforms/linkedin/import/route";
import { importResultMessage } from "@/app/dashboard/workflows/action-cards-utils";
import { sqlite } from "@/lib/db/client";
import { resetCoreTables } from "@/test/db";

beforeEach(resetCoreTables);

const HEADER = "First Name,Last Name,URL,Email Address,Company,Position,Connected On";

async function bring(lines: string[]) {
  const form = new FormData();
  form.append("file", new File([lines.join("\r\n")], "Connections.csv", { type: "text/csv" }));
  const response = await POST(new NextRequest("http://localhost/api/platforms/linkedin/import", { method: "POST", body: form }));
  expect(response.status).toBe(200);
  return response.json();
}

it("names the lines of the rows without a name, and stores them with the run", async () => {
  const { result, totalRows, workflowRunId } = await bring([
    "Notes:",
    '"Some addresses\nare missing."',
    "",
    HEADER,
    ",,https://www.linkedin.com/in/gone,,,,01 Jan 2026",
    'Ann,Hill,https://www.linkedin.com/in/ann-hill,,"Acme\nLabs",,02 Jan 2026',
    " , ,,,,,03 Jan 2026",
    ",,,,,,",
    "",
  ]);
  expect({ result, totalRows }).toEqual({
    result: { added: 1, updated: 0, skipped: 0, errors: [], linesWithoutName: [6, 9] },
    totalRows: 1,
  });
  const run = sqlite.prepare("SELECT result FROM workflow_runs WHERE id = ?").get(workflowRunId) as { result: string };
  expect(JSON.parse(run.result).linesWithoutName).toEqual([6, 9]);
  expect(importResultMessage({ ...result, failed: 0, fileName: "Connections.csv" })).toBe(
    "Imported Connections.csv: 1 added, 0 updated, 0 skipped. Rows left out because they have no name: 2 (lines 6, 9).",
  );
});

it("says nothing when every row has a name", async () => {
  const { result } = await bring([HEADER, "Ann,,,,,,", ",Hill,,,,,", ",,,,,,", ""]);
  expect(result).toEqual({ added: 2, updated: 0, skipped: 0, errors: [] });
});

it("names one line, and only the first ten of many", () => {
  const counts = { fileName: "Connections.csv", added: 0, updated: 0, skipped: 0, failed: 0 };
  const message = (linesWithoutName: number[]) => importResultMessage({ ...counts, linesWithoutName }).split(". ")[1];
  expect(message([4])).toBe("Rows left out because they have no name: 1 (line 4).");
  expect(message([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])).toBe(
    "Rows left out because they have no name: 12 (lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 2 more).",
  );
});
