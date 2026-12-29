import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signalsPpCliBinaryPath } from "../../../scripts/lib/signals-pp-cli-binary.mjs";
import { GET } from "@/app/api/agent-tools/route";
import { POST } from "@/app/api/agent-tools/invoke/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { resetCoreTables } from "@/test/db";
import { allNames, HOME, wholeState } from "@/test/shared-address";

/**
 * The built signals-pp-cli against this Signals, so that the import meets the real rule for names (#766). The binary is built
 * apart, so `npm run test:signals-pp-cli` runs this file and fails without one; an ordinary unit run leaves it out.
 */
const binary = signalsPpCliBinaryPath(process.cwd());
const isAsked = process.env.SIGNALS_PP_CLI_NAMES === "1";

type Row = Record<string, unknown>;
type RowReport = { row: number; outcome: string; action: string; contactId?: string; reason?: string; notes?: string };
type Report = { rows: RowReport[]; created?: number; enriched?: number; skipped?: number; failed?: number };

const OTHER = "office@hill-family.example";
const at = (name: string, email = HOME, more: Row = {}): Row => ({ name, email, ...more });
const gmail = (name: string, handle: string): Row => ({ name, platform: "gmail", platform_handle: handle });
const outcome = ({ outcome, action }: RowReport) => `${outcome} ${action}`;
/** The words of a reason in any order: a conflict can list its contacts in another one. */
const wordsOf = (reason = "") => reason.split(/[\s,;]+/).sort();

let server: Server | undefined;
let dir: string | undefined;
let files = 0;

/** Not the synchronous form: this process also has to answer the tool. */
async function run(args: string[], rows: Row[]): Promise<Report> {
  const file = join(dir!, `rows-${files++}.json`);
  writeFileSync(file, JSON.stringify(rows));
  const env = {
    ...process.env,
    SIGNALS_BASE_URL: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`,
    SIGNALS_PP_CLI_CONFIG: join(dir!, "absent.toml"),
  };
  const output = await new Promise<string>((resolve, reject) => {
    execFile(binary, [...args, "--file", file], { env, encoding: "utf8" }, (error, stdout, stderr) =>
      error ? reject(new Error(`${args.join(" ")}: ${error.message}\n${stdout}\n${stderr}`)) : resolve(stdout));
  });
  return JSON.parse(output.trim().split("\n").at(-1)!) as Report;
}

/** Dry run, `reconcile` and import of one file. They have to agree on every row, and a second import changes nothing. */
async function importRows(rows: Row[]): Promise<Report> {
  const stateOf = () => Object.fromEntries(allIds().map((id) => [id, wholeState(id)]));
  const before = stateOf();
  const preview = await run(["import", "contacts", "--dedupe", "--dry-run"], rows);
  const reconciled = await run(["reconcile"], rows);
  expect(stateOf()).toEqual(before);

  const real = await run(["import", "contacts", "--dedupe"], rows);
  const created = new Map(real.rows.map((row) => [`row:${row.row}`, row.contactId]));
  const inPreview = (row: RowReport) => {
    const contactId = created.get(row.contactId ?? "") ?? row.contactId ?? (row.action === "create" ? created.get(`row:${row.row}`) : undefined);
    return [outcome(row), contactId, wordsOf(row.reason?.replace(/row:\d+/g, (id) => created.get(id) ?? id)), row.notes];
  };
  const done = real.rows.map((row) => [outcome(row), row.contactId, wordsOf(row.reason), row.notes]);
  expect(preview.rows.map(inPreview)).toEqual(done);
  expect(reconciled.rows.map(inPreview)).toEqual(done);
  expect([preview.created, preview.enriched, preview.skipped, preview.failed]).toEqual([real.created, real.enriched, real.skipped, 0]);

  const after = stateOf();
  const again = await run(["import", "contacts", "--dedupe"], rows);
  expect([again.created, stateOf()]).toEqual([0, after]);
  return real;
}

let allIds: () => string[] = () => [];

describe.runIf(isAsked)("the import of signals-pp-cli", () => {
  beforeAll(async () => {
    if (!existsSync(binary)) throw new Error(`signals-pp-cli is missing at ${binary}: npm run build:signals-pp-cli`);
    const { db } = await import("@/lib/db/client");
    const { contacts } = await import("@/lib/db/schema");
    allIds = () => db.select({ id: contacts.id }).from(contacts).all().map(({ id }) => id).sort();
    dir = mkdtempSync(join(tmpdir(), "signals-import-cli-"));
    server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const [url, headers] = [`http://${request.headers.host}${request.url}`, { host: request.headers.host!, "content-type": "application/json" }];
      const answer = request.method === "GET"
        ? await GET(new NextRequest(url, { headers }))
        : await POST(new NextRequest(url, { method: "POST", headers, body: Buffer.concat(chunks) }));
      response.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  });
  afterAll(async () => {
    try {
      if (server) await new Promise((resolve) => server!.close(resolve));
      if (dir) rmSync(dir, { recursive: true, force: true });
    } finally {
      // Windows can't remove the data dir while the database is open.
      (await import("@/lib/db/client")).sqlite.close();
    }
  });
  beforeEach(resetCoreTables);

  it.each<[string, string[], Row[], string[]]>([
    ["a contact called like its address", [HOME], [at("Alice Hill"), at("Bob Hill"), at("Alice Hill")], ["Alice Hill", "Bob Hill"]],
    ["a contact called Unknown", ["Unknown"], [at("Alice Hill"), at("Bob Hill")], ["Alice Hill", "Bob Hill"]],
    ["a last name", ["Hill"], [at("Alice Hill"), at("Bob Hill"), at("A. Hill")], ["Alice Hill", "Bob Hill"]],
    ["an initial", ["B. Hill"], [at("Brian Hill"), at("Bob Hill")], ["Bob Hill", "Brian Hill"]],
    ["a suffix", ["Hill Jr."], [at("Bob Hill"), at("Carl Hill")], ["Bob Hill Jr.", "Carl Hill"]],
    ["a full name", ["Alice Hill"], [at("A. Hill"), at("Alice M. Hill"), at("Bob Hill")], ["Alice Hill", "Bob Hill"]],
    ["names that say no more", ["Hill"], [at("Hill"), at(HOME), at("Unknown"), at("Alice (Acme)")], ["Alice (Acme)", "Hill"]],
    ["nobody: the file has the short name", [], [at("Hill"), at("Alice Hill"), at("Bob Hill"), at("A. Hill")], ["Alice Hill", "Bob Hill"]],
    ["nobody: the file has the address as a name", [], [at(HOME), at("Alice Hill"), at("Bob Hill")], ["Alice Hill", "Bob Hill"]],
    ["nobody: a Chinese name written apart", [], [at("伟 王"), at("王伟明"), at("王芳")], ["伟 王", "王芳"]],
    ["two people, one of them without a name", ["Alice Hill", HOME], [at("Bob Hill"), at("Carl Moss"), at("Alice Hill")], ["Alice Hill", "Bob Hill", "Carl Moss"]],
  ])("%s at the address %j: each row ends where create_contact puts it", async (_what, known, rows, expected) => {
    for (const name of known) createContact({ name, email: HOME });
    await importRows(rows);
    expect(allNames()).toEqual(expected);

    resetCoreTables();
    for (const name of known) createContact({ name, email: HOME });
    for (const { name, email } of rows) await invokeAgentTool("create_contact", { name, email });
    expect(allNames()).toEqual(expected);
  });

  it("the report says which name a contact gets", async () => {
    const { id } = createContact({ name: "Hill", email: HOME });
    const { rows } = await importRows([at("Alice Hill"), at("Bob Hill"), at("Hill")]);
    expect(rows[0]).toMatchObject({ outcome: "match", contactId: id, reason: `the address and the name fit contact ${id}, which gets the name "Alice Hill"` });
    expect(rows.slice(1).map(outcome)).toEqual(["new create", "conflict skip"]);
  });

  it("a contact that is found by one address is somebody at its other address, too", async () => {
    const { id } = createContact({ name: "Unknown", email: HOME });
    createIdentity({ contactId: id, platform: "gmail", platformUserId: "hillfamily", platformHandle: "hillfamily" });
    createIdentity({ contactId: id, platform: "gmail", platformUserId: "c101", platformHandle: OTHER });
    await importRows([at("Alice Hill"), gmail("Bob Hill", "hillfamily"), gmail("Carl Hill", OTHER), gmail("Alice Hill", OTHER)]);
    expect(allNames()).toEqual(["Alice Hill", "Bob Hill", "Carl Hill"]);
    expect(wholeState(id).accounts).toEqual(["gmail c101", "gmail hillfamily"]);
  });

  const X = { platform: "x", platform_user_id: "alicehill" };
  const GOOGLE = { platform: "gmail", platform_user_id: "c101", platform_handle: HOME };
  it.each<[string, string | undefined, (id?: string) => Row[]]>([
    ["an account and the address", "Hill", () => [at("Alice Hill", HOME, X), at("Bob Hill")]],
    ["an account alone", "Hill", () => [{ name: "Alice Hill", ...X }, at("Bob Hill")]],
    ["an account alone, with the address in the next row", "Hill", () => [{ name: "Alice Hill", ...X }, at("Alice Hill"), at("Bob Hill")]],
    ["an account of a contact without a name", HOME, () => [{ name: "Alice Hill", ...X }, at("Bob Hill")]],
    ["the ID of a Google account", "Hill", () => [{ name: "Alice Hill", ...GOOGLE }, at("Bob Hill")]],
    ["contactId", "Hill", (contactId) => [{ name: "Alice Hill", contactId }, at("Bob Hill")]],
    ["contactId and a new account", "Hill", (contactId) => [{ name: "Alice Hill", contactId, platform: "x", platform_user_id: "alice2" }, at("Bob Hill")]],
    ["contactId of a contact without a name", "Unknown", (contactId) => [{ name: "Alice Hill", contactId }, at("Bob Hill")]],
    ["an account that the file brings", undefined, () => [at("Hill", HOME, X), at("Alice Hill", HOME, X), at("Bob Hill")]],
  ])("a contact that is found by %s has the name of the row, and the next person with the address is somebody else", async (_what, name, rowsFor) => {
    const id = name && createContact({ name, email: HOME }).id;
    if (id) {
      createIdentity({ contactId: id, platform: "x", platformUserId: "alicehill" });
      createIdentity({ contactId: id, platform: "gmail", platformUserId: "c101", platformHandle: HOME });
    }
    await importRows(rowsFor(id));
    expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
  });

  it.each([[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]])("every order of the rows has the same preview and import: %i, %i, %i", async (...order) => {
    const { id } = createContact({ name: "Hill", email: HOME });
    createIdentity({ contactId: id, platform: "x", platformUserId: "alicehill" });
    const rows = [{ name: "Alice Hill", ...X }, at("Bob Hill"), at("Alice Hill")];
    await importRows(order.map((index) => rows[index]!));
    // Until a row says who "Hill" is, the first one that fits is.
    expect(allNames()).toEqual(order[0] === 1 ? expect.arrayContaining(["Bob Hill"]) : ["Alice Hill", "Bob Hill"]);
  });

  it("a name that doesn't fit the short one leaves it, whatever found the contact", async () => {
    const { id } = createContact({ name: "Hill", email: HOME });
    createIdentity({ contactId: id, platform: "x", platformUserId: "alicehill" });
    await importRows([{ name: "Carl Moss", ...X }, { name: "Hill, Alice", contactId: id }]);
    expect(allNames()).toEqual(["Hill"]);
  });

  it("a row that names a Google account by its address leaves its page and picture", async () => {
    const { id } = createContact({ name: "Alice Hill" });
    createIdentity({ contactId: id, platform: "gmail", platformUserId: "c101", platformHandle: HOME, platformUrl: "https://contacts.google.com/person/c101", avatarUrl: "https://pictures.example/one.jpg" });
    await importRows([{ ...gmail("Alice Hill", HOME), profile_url: "https://alice.example/page", avatar_url: "https://pictures.example/two.jpg" }]);
    expect(listIdentitiesByContact(id)).toMatchObject([{ platformUserId: "c101", platformUrl: "https://contacts.google.com/person/c101", avatarUrl: "https://pictures.example/one.jpg" }]);
    expect(listIdentitiesByContact(id)).toHaveLength(1);
  });

  it("somebody who got a name comes before a contact without one", async () => {
    const [first] = [HOME, HOME].map((name) => createContact({ name, email: HOME }).id);
    createIdentity({ contactId: first!, platform: "x", platformUserId: "alicehill" });
    const { rows } = await importRows([{ name: "Alice Hill", platform: "x", platform_user_id: "alicehill" }, at("Hill")]);
    expect(rows.map((row) => row.contactId)).toEqual([first, first]);
  });

  it.each(["Signals", "the file"])("a later row without an address is compared with the name that a contact got, not with the one it had in %s", async (where) => {
    if (where === "Signals") createContact({ name: "Hill", email: HOME });
    const { rows } = await importRows([...(where === "Signals" ? [] : [at("Hill")]), at("Alice Hill"), { name: "Alice Hill" }, { name: "Hill" }]);
    expect(rows.slice(-3).map(outcome)).toEqual(["match update", "possible_duplicate skip", "new create"]);
    expect(allNames()).toEqual(["Alice Hill", "Hill"]);
  });

  it("a row that names the contact gives it a name when it has none", async () => {
    const { id } = createContact({ name: "Unknown", email: HOME });
    await importRows([{ name: "Alice Hill", contactId: id }, at("Bob Hill")]);
    expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
  });

  const notesOf = (id = "") => (JSON.parse(getContactById(id)!.metadata ?? "{}") as Row).notes;

  it("the notes of a row are stored on a new contact and on one that is there, once each (#119)", async () => {
    const known = [undefined, "Met at the fair"].map((notes, index) => createContact({ name: `Known ${index}`, email: `known${index}@one.example`, metadata: JSON.stringify({ notes }) }).id);
    const { rows } = await importRows([
      at("Known 0", "known0@one.example", { notes: "Likes tea" }), at("Known 1", "known1@one.example", { notes: "Likes\r\ncoffee" }),
      at("New One", "new@one.example", { notes: "First" }), at("New One", "new@one.example", { notes: "Second" }), at("Known 0", "known0@one.example"),
    ]);
    expect(rows.map((row) => `${outcome(row)} ${row.notes}`)).toEqual(["match update stored", "match update stored", "new create stored", "match update stored", "match update undefined"]);
    expect(known.map(notesOf)).toEqual(["Likes tea", "Met at the fair\n\nLikes\ncoffee"]);
    expect(notesOf(rows[2]!.contactId)).toBe("First\n\nSecond");
  });

  it("an import without --dedupe adds the notes to the contact that create_contact finds (#119)", async () => {
    const { id } = createContact({ name: "Alice Hill", email: HOME, metadata: JSON.stringify({ notes: "Met at the fair" }) });
    for (let round = 0; round < 2; round++) {
      const { rows } = await run(["import", "contacts"], [at("Alice Hill", HOME, { notes: "Likes tea" })]);
      expect(rows).toMatchObject([{ contactId: id, notes: "stored" }]);
    }
    expect(notesOf(id)).toBe("Met at the fair\n\nLikes tea");
  });
});
