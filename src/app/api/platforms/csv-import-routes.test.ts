/**
 * The four upload routes that read a CSV: LinkedIn and Gmail Takeout, each with an import and a
 * preview. (The X import and preview routes read an X archive zip of JSON, not CSV.) Each is sent a
 * file whose quoted field spans several lines, the way LinkedIn writes a multi-line Position and
 * Excel saves a cell with Alt+Enter, and must keep one contact per record with the full text.
 */
import { NextRequest } from "next/server";
import { zipSync, strToU8 } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POST as xImport } from "@/app/api/platforms/x/import/route";
import { POST as gmailImport } from "@/app/api/platforms/gmail/import/route";
import { POST as gmailPreview } from "@/app/api/platforms/gmail/import/preview/route";
import { POST as linkedinImport } from "@/app/api/platforms/linkedin/import/route";
import { POST as linkedinPreview } from "@/app/api/platforms/linkedin/import/preview/route";
import { sqlite } from "@/lib/db/client";
import { findContactByChannel } from "@/lib/db/queries/contact-channels";
import { listContactEmployments } from "@/lib/db/queries/contact-employments";
import { resetCoreTables } from "@/test/db";

const MULTI_LINE_POSITION = "Head of Growth\nAPAC & Japan";
const QUOTED_COMPANY = 'Acme, Inc. ("the Lab")';

type Eol = "\n" | "\r\n";
const EOLS: Array<[string, Eol]> = [
  ["LF", "\n"],
  ["CRLF", "\r\n"],
];

/** A cell break inside a quoted field keeps the file's own line ending, as Excel writes it. */
function linkedinCsv(eol: Eol): string {
  const position = MULTI_LINE_POSITION.replace("\n", eol);
  return [
    "Notes:",
    '"When exporting your connection data, you may notice that some of the email addresses are missing."',
    "",
    "First Name,Last Name,URL,Email Address,Company,Position,Connected On",
    "Ada,Lovelace,https://www.linkedin.com/in/ada-t6,ada.t6@example.com,Analytical Engines,Countess,01 Jan 2020",
    `Linh,Nguyễn,https://www.linkedin.com/in/linh-t6,linh.t6@example.com,"Acme, Inc. (""the Lab"")","${position}",02 Feb 2021`,
    "Grace,Hopper,https://www.linkedin.com/in/grace-t6,grace.t6@example.com,Navy,RDML,03 Mar 2022",
  ].join(eol) + eol;
}

const TAKEOUT_HEADER =
  "Name,Given Name,Family Name,E-mail 1 - Value,Phone 1 - Value,Organization 1 - Name,Organization 1 - Title";

function takeoutCsv(eol: Eol): string {
  const position = MULTI_LINE_POSITION.replace("\n", eol);
  return [
    TAKEOUT_HEADER,
    "Ada Lovelace,Ada,Lovelace,ada.t6@example.com,,Analytical Engines,Countess",
    `Linh Nguyễn,Linh,Nguyễn,linh.t6@example.com,,"Acme, Inc. (""the Lab"")","${position}"`,
    "Grace Hopper,Grace,Hopper,grace.t6@example.com,,Navy,RDML",
  ].join(eol) + eol;
}

/** A double quote inside an unquoted cell is a literal character, not the start of a quoted field. */
const TAKEOUT_STRAY_QUOTE = [
  TAKEOUT_HEADER,
  'Ada Lovelace,Ada,Lovelace,ada.t6@example.com,,27" Displays Ltd,Countess',
  "Linh Nguyễn,Linh,Nguyễn,linh.t6@example.com,,Acme,Founder",
  "Grace Hopper,Grace,Hopper,grace.t6@example.com,,Navy,RDML",
].join("\n");

/**
 * A hand-edited LinkedIn file: Fay's Company opens a quote that never closes, and a later row
 * quotes its Company, as LinkedIn and Excel quote any company with a comma or a quote.
 */
function linkedinUnclosedQuoteCsv(eol: Eol): string {
  return [
    "First Name,Last Name,URL,Email Address,Company,Position,Connected On",
    'Fay,Pham,https://www.linkedin.com/in/fay-t6,fay.t6@example.com,"Open Corp,CEO,06 Jun 2024',
    'Chi,Phạm,https://www.linkedin.com/in/chi-t6,chi.t6@example.com,"Gamma ""Labs""",Head of AI,07 Jul 2024',
    "Dana,Lee,https://www.linkedin.com/in/dana-t6,dana.t6@example.com,Delta,CTO,08 Aug 2024",
  ].join(eol) + eol;
}

function takeoutUnclosedQuoteCsv(eol: Eol): string {
  return [
    TAKEOUT_HEADER,
    'Fay Pham,Fay,Pham,fay.t6@example.com,,"Open Corp,CEO',
    'Binh Tran,Binh,Tran,binh.t6@example.com,,"Beta, Inc.",Founder',
    "Chi Phạm,Chi,Phạm,chi.t6@example.com,,Gamma,Head of AI",
  ].join(eol) + eol;
}

function upload(path: string, file: File): NextRequest {
  const form = new FormData();
  form.append("file", file);
  return new NextRequest(`http://localhost${path}`, { method: "POST", body: form });
}

function csv(name: string, text: string): File {
  return new File([text], name, { type: "text/csv" });
}

function contactCount(): number {
  return (sqlite.prepare("SELECT COUNT(*) AS n FROM contacts").get() as { n: number }).n;
}

function currentTitle(email: string): string | null {
  const contact = findContactByChannel("email", email);
  expect(contact, email).toBeDefined();
  return listContactEmployments(contact!.id).find((row) => row.isCurrent)?.title ?? null;
}

function currentCompany(email: string): string | null {
  const contact = findContactByChannel("email", email);
  expect(contact, email).toBeDefined();
  return contact!.company ?? null;
}

describe("import outcomes when workflow history is unavailable", () => {
  function expectNoDanglingRuns() {
    expect(sqlite.prepare(`SELECT id FROM contacts WHERE created_workflow_run_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = contacts.created_workflow_run_id)`).all()).toEqual([]);
  }

  beforeEach(() => {
    resetCoreTables();
    sqlite.exec(`CREATE TEMP TRIGGER reject_history BEFORE INSERT ON workflow_runs
      WHEN NEW.workflow_type = 'import' AND json_extract(NEW.config, '$.importSubType') != 'x_archive_posts'
      BEGIN SELECT RAISE(ABORT, 'private database failure'); END`);
  });
  afterEach(() => {
    sqlite.exec("DROP TRIGGER IF EXISTS temp.reject_history");
  });

  it.each([
    ["linkedin", linkedinImport, "Connections.csv", linkedinCsv],
    ["gmail", gmailImport, "contacts.csv", takeoutCsv],
  ] as const)("keeps the committed %s results and warns about the missing run", async (platform, route, name, rows) => {
    const response = await route(upload("/api/platforms/" + platform + "/import", csv(name, rows("\n"))));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true, workflowRunId: null, result: { added: 3, errors: [] },
      historyWarning: expect.stringMatching(/history/i),
    });
    expect(contactCount()).toBe(3);
    expectNoDanglingRuns();
  });

  it("preserves the original validation failure", async () => {
    const response = await linkedinImport(upload("/api/platforms/linkedin/import", csv("Connections.csv",
      "First Name,Last Name,URL,Email Address,Company,Position,Connected On\n")));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/^No valid rows/);
  });

  it("continues the X posts phase and returns only the saved run ID", async () => {
    const archive = zipSync({
      "data/follower.js": strToU8('window.YTD.follower.part0 = [{"follower":{"accountId":"111"}}]'),
      "data/tweets.js": strToU8('window.YTD.tweets.part0 = [{"tweet":{"id_str":"9001","full_text":"Test","created_at":"Wed Oct 10 20:19:24 +0000 2018"}}]'),
    });
    const response = await xImport(upload("/api/platforms/x/import", new File([new Uint8Array(archive)], "archive.zip")));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      success: true, contacts: { added: 1 }, posts: { added: 1 },
      workflowRunId: expect.any(String), workflowRunIds: [body.workflowRunId],
      historyWarning: expect.stringMatching(/history/i),
    });
    expectNoDanglingRuns();
  });
});

describe("CSV import routes keep a record whose quoted field spans several lines", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  for (const [eolName, eol] of EOLS) {
    it(`LinkedIn import (${eolName}): one contact per record, with the full position`, async () => {
      const before = contactCount();
      const res = await linkedinImport(upload("/api/platforms/linkedin/import", csv("Connections.csv", linkedinCsv(eol))));
      const body = await res.json();

      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.totalRows).toBe(3);
      expect(body.result).toMatchObject({ added: 3, updated: 0, skipped: 0, errors: [] });
      expect(contactCount() - before).toBe(3);
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM contacts WHERE created_workflow_run_id = ?")
        .get(body.workflowRunId)).toEqual({ n: 3 });
      expect(currentTitle("linh.t6@example.com")).toBe(MULTI_LINE_POSITION.replace("\n", eol));
      expect(currentCompany("linh.t6@example.com")).toBe(QUOTED_COMPANY);
      expect(currentTitle("grace.t6@example.com")).toBe("RDML");
    });

    it(`LinkedIn import from a Basic Data Export zip (${eolName}): the same`, async () => {
      const zipped = zipSync({ "Connections.csv": strToU8(linkedinCsv(eol)) });
      const file = new File([Uint8Array.from(zipped)], "Basic_LinkedInDataExport.zip", { type: "application/zip" });
      const res = await linkedinImport(upload("/api/platforms/linkedin/import", file));
      const body = await res.json();

      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.result).toMatchObject({ added: 3, errors: [] });
      expect(currentTitle("linh.t6@example.com")).toBe(MULTI_LINE_POSITION.replace("\n", eol));
    });

    it(`LinkedIn preview (${eolName}): counts three rows`, async () => {
      const res = await linkedinPreview(upload("/api/platforms/linkedin/import/preview", csv("Connections.csv", linkedinCsv(eol))));
      const body = await res.json();

      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.preview).toMatchObject({ source: "csv", totalRows: 3 });
      expect(contactCount()).toBe(0);
    });

    it(`Gmail Takeout import (${eolName}): one contact per record, with the full title`, async () => {
      const res = await gmailImport(upload("/api/platforms/gmail/import", csv("contacts.csv", takeoutCsv(eol))));
      const body = await res.json();

      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.totalRows).toBe(3);
      expect(contactCount()).toBe(3);
      expect(currentTitle("linh.t6@example.com")).toBe(MULTI_LINE_POSITION.replace("\n", eol));
      expect(currentCompany("linh.t6@example.com")).toBe(QUOTED_COMPANY);
    });

    it(`Gmail Takeout preview (${eolName}): counts three rows`, async () => {
      const res = await gmailPreview(upload("/api/platforms/gmail/import/preview", csv("contacts.csv", takeoutCsv(eol))));
      const body = await res.json();

      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.preview).toMatchObject({ source: "csv", totalRows: 3 });
      expect(contactCount()).toBe(0);
    });
  }

  it("Gmail Takeout import: a stray double quote in an unquoted cell doesn't swallow the rows after it", async () => {
    const res = await gmailImport(upload("/api/platforms/gmail/import", csv("contacts.csv", TAKEOUT_STRAY_QUOTE)));
    const body = await res.json();

    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.totalRows).toBe(3);
    expect(contactCount()).toBe(3);
    expect(currentCompany("ada.t6@example.com")).toBe('27" Displays Ltd');
    expect(currentTitle("grace.t6@example.com")).toBe("RDML");
  });

  for (const [eolName, eol] of EOLS) {
    it(`LinkedIn import (${eolName}): an unclosed quote doesn't take the next contact`, async () => {
      const res = await linkedinImport(
        upload("/api/platforms/linkedin/import", csv("Connections.csv", linkedinUnclosedQuoteCsv(eol))),
      );
      const body = await res.json();

      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.totalRows).toBe(3);
      expect(body.result).toMatchObject({ added: 3, errors: [] });
      expect(currentTitle("fay.t6@example.com")).toBe("CEO");
      expect(currentTitle("chi.t6@example.com")).toBe("Head of AI");
      expect(currentCompany("chi.t6@example.com")).toBe('Gamma "Labs"');
      expect(currentTitle("dana.t6@example.com")).toBe("CTO");
    });

    it(`Gmail Takeout import (${eolName}): an unclosed quote doesn't take the next contact`, async () => {
      const res = await gmailImport(upload("/api/platforms/gmail/import", csv("contacts.csv", takeoutUnclosedQuoteCsv(eol))));
      const body = await res.json();

      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.totalRows).toBe(3);
      expect(contactCount()).toBe(3);
      expect(currentTitle("fay.t6@example.com")).toBe("CEO");
      expect(currentCompany("binh.t6@example.com")).toBe("Beta, Inc.");
      expect(currentTitle("binh.t6@example.com")).toBe("Founder");
      expect(currentTitle("chi.t6@example.com")).toBe("Head of AI");
    });
  }

  it("Gmail Takeout preview: the same file counts three rows", async () => {
    const res = await gmailPreview(upload("/api/platforms/gmail/import/preview", csv("contacts.csv", TAKEOUT_STRAY_QUOTE)));
    const body = await res.json();

    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.preview).toMatchObject({ totalRows: 3 });
  });
});
