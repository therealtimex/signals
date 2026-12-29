/**
 * Rule test for both merges: every reference to a contact or an org follows the merge.
 *
 * The references come from the migrated schema, not from a list in this file:
 *  - every foreign key that targets `contacts` or `orgs` (`PRAGMA foreign_key_list`), and
 *  - every polymorphic reference, a `<x>_type` + `<x>_id` column pair (graph edges, embeddings,
 *    media attachments). A new pair fails the first test until it is listed in POLYMORPHIC.
 *
 * For each reference the test seeds one row pointing at the secondary, merges, and expects the
 * row to exist and point at the survivor. A reference that merge leaves in place on purpose
 * goes in the allowlist with a reason. So a new table that references contacts or orgs fails
 * here until a merge moves it or the allowlist says why not.
 */
import { nanoid } from "nanoid";
import { describe, expect, it, vi } from "vitest";
import { sqlite } from "@/lib/db/client";
import { handleCompletePersonaJob } from "@/lib/agent-tools/persona-job-handlers";
import { createIdentity } from "@/lib/db/queries/identities";
import { assemblePersonaEvidence } from "@/lib/db/queries/persona-evidence";
import { createPersonaJob, getPersonaJobById, markPersonaJobRunning } from "@/lib/db/queries/persona-jobs";
import * as personaQueries from "@/lib/db/queries/personas";
import { getActivePersona } from "@/lib/db/queries/personas";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import * as personaTerminalTeardown from "@/lib/rtx/persona-terminal-teardown";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { mergeContacts } from "./merge";

type Node = "contact" | "org";
const NODE_TABLE: Record<Node, string> = { contact: "contacts", org: "orgs" };

/** Every `<x>_type` + `<x>_id` pair in the schema, and the type value that means a contact or an org. */
const POLYMORPHIC: { table: string; prefix: string }[] = [
  { table: "embeddings", prefix: "node" },
  { table: "graph_edges", prefix: "dst" },
  { table: "graph_edges", prefix: "src" },
  { table: "media_attachments", prefix: "parent" },
];

/**
 * References a merge deliberately leaves on the merged-away record, as `table.column` (a foreign
 * key) or `table.prefix_*` (a polymorphic pair), each with the reason. (The merge tombstone lives in
 * the secondary's own `metadata`, not in another table.)
 */
const LEFT_IN_PLACE: Record<Node, Record<string, string>> = {
  contact: {
    "persona_jobs.contact_id":
      "A job is the history of a persona built for the contact it ran on; `mergePersonas` moves the " +
      "personas. Moved, the secondary's jobs would count as newer jobs of the survivor, and " +
      "`claimPersonaJobCompletion` would then supersede the survivor's own running job. The " +
      "secondary's jobs that could still finish end first (`supersedePersonaJobsForMergedContact`).",
    "runbook_jobs.contact_id":
      "A job is the history of the research on the contact it ran on; `mergeRunbooks` moves the runbooks. " +
      "Moved while open, it could collide with the survivor's own open job for the same goal. Open ones " +
      "end first (`supersedeRunbookJobsForMergedContact`).",
  },
  org: {},
};

type Column = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };
type ForeignKey = { table: string; from: string; to: string | null };

const columnsOf = (table: string) => sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Column[];
const foreignKeysOf = (table: string) =>
  sqlite.prepare(`PRAGMA foreign_key_list("${table}")`).all() as ForeignKey[];

function userTables(): string[] {
  return (
    sqlite
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name`,
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
}

function foreignKeyReferences(node: Node): string[] {
  return userTables()
    .flatMap((table) =>
      foreignKeysOf(table)
        .filter((fk) => fk.table === NODE_TABLE[node])
        .map((fk) => `${table}.${fk.from}`),
    )
    .sort();
}

function polymorphicPairs(): { table: string; prefix: string }[] {
  return userTables()
    .flatMap((table) => {
      const names = new Set(columnsOf(table).map((column) => column.name));
      return [...names]
        .filter((name) => name.endsWith("_type") && names.has(`${name.slice(0, -5)}_id`))
        .map((name) => ({ table, prefix: name.slice(0, -5) }));
    })
    .sort((a, b) => `${a.table}.${a.prefix}`.localeCompare(`${b.table}.${b.prefix}`));
}

let counter = 0;

/** A value for a NOT NULL column with no default; unique, so a unique index can't refuse it. */
function placeholder(column: Column): unknown {
  counter += 1;
  const type = column.type.toUpperCase();
  if (type.includes("INT")) return counter;
  if (type.includes("REAL") || type.includes("FLOA") || type.includes("DOUB")) return counter + 0.5;
  if (type.includes("BLOB")) return Buffer.from([counter % 256]);
  return `ref-${column.name}-${nanoid(8)}`;
}

/**
 * Insert one row into `table` with `values`, filling every other NOT NULL column: a foreign key
 * gets a new generic parent row, anything else a placeholder. Returns the row's primary key.
 */
function insertRow(table: string, values: Record<string, unknown> = {}): string {
  const row: Record<string, unknown> = { ...values };
  const foreignKeys = foreignKeysOf(table);
  for (const column of columnsOf(table)) {
    if (column.name in row) continue;
    const fk = foreignKeys.find((candidate) => candidate.from === column.name);
    if (column.pk > 0 && !column.type.toUpperCase().includes("INT")) {
      row[column.name] = nanoid();
    } else if (fk && column.notnull && fk.table !== table) {
      row[column.name] = insertRow(fk.table);
    } else if (column.notnull && column.dflt_value === null && column.pk === 0) {
      row[column.name] = placeholder(column);
    }
  }
  const names = Object.keys(row);
  const sql = `INSERT INTO "${table}" (${names.map((name) => `"${name}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`;
  try {
    const { lastInsertRowid } = sqlite.prepare(sql).run(...names.map((name) => row[name]));
    const pk = columnsOf(table).find((column) => column.pk === 1)!.name;
    return String(
      (sqlite.prepare(`SELECT "${pk}" AS id FROM "${table}" WHERE rowid = ?`).get(lastInsertRowid) as { id: unknown }).id,
    );
  } catch (error) {
    throw new Error(`can't seed ${table}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

type Seeded = { reference: string; table: string; column: string; rowId: string };

/** One row per reference to `secondaryId`: every foreign key, and every polymorphic pair. */
function seedReferences(node: Node, secondaryId: string): Seeded[] {
  const seeded: Seeded[] = [];
  for (const reference of foreignKeyReferences(node)) {
    const [table, column] = reference.split(".");
    seeded.push({ reference, table, column, rowId: insertRow(table, { [column]: secondaryId }) });
  }
  // An event role is a graph edge from the contact or org to an event (`attended`, `sponsored`).
  const event = insertRow("events");
  const other = insertRow(NODE_TABLE[node]);
  const edgeTypes = node === "contact" ? ["attended", "knows"] : ["sponsored", "partner_of"];
  const polymorphicRows: Record<string, Record<string, unknown>> = {
    "embeddings.node": { node_type: node, node_id: secondaryId },
    "graph_edges.src": { edge_type: edgeTypes[0], src_type: node, src_id: secondaryId, dst_type: "event", dst_id: event },
    "graph_edges.dst": { edge_type: edgeTypes[1], src_type: node, src_id: other, dst_type: node, dst_id: secondaryId },
    "media_attachments.parent": { parent_type: node, parent_id: secondaryId },
  };
  for (const { table, prefix } of POLYMORPHIC) {
    const reference = `${table}.${prefix}`;
    seeded.push({ reference, table, column: `${prefix}_id`, rowId: insertRow(table, polymorphicRows[reference]) });
  }
  return seeded;
}

/** Where each seeded row points after the merge: `kept` / `moved` / `left` / `gone`. */
function outcome(seeded: Seeded, primaryId: string, secondaryId: string): string {
  const pk = columnsOf(seeded.table).find((column) => column.pk === 1)!.name;
  const row = sqlite
    .prepare(`SELECT "${seeded.column}" AS value FROM "${seeded.table}" WHERE "${pk}" = ?`)
    .get(seeded.rowId) as { value: unknown } | undefined;
  if (!row) return "gone";
  if (row.value === primaryId) return "moved";
  if (row.value === secondaryId) return "left";
  return `points at ${String(row.value)}`;
}

function newPair(node: Node): [string, string] {
  const name = `Refs ${nanoid(6)}`;
  if (node === "contact") {
    return [createContact({ name }).id, createContact({ name }).id];
  }
  // createOrg returns the existing org for a name it already has, so insert the duplicate directly.
  return [createOrg({ name }).id, insertRow("orgs", { name })];
}

describe("merge references (rule test)", () => {
  it("knows every polymorphic contact/org reference in the schema", () => {
    expect(polymorphicPairs()).toEqual(POLYMORPHIC);
  });

  it("allowlists only references the schema has", () => {
    for (const node of ["contact", "org"] as const) {
      const known = [...foreignKeyReferences(node), ...POLYMORPHIC.map(({ table, prefix }) => `${table}.${prefix}`)];
      expect(Object.keys(LEFT_IN_PLACE[node]).filter((reference) => !known.includes(reference))).toEqual([]);
    }
  });

  it("finds the foreign keys it seeds from the schema", () => {
    // Sanity: the enumeration is live, not empty, and includes the audit's four.
    expect(foreignKeyReferences("contact")).toEqual(
      expect.arrayContaining([
        "contact_email_candidates.contact_id",
        "org_activities.contact_id",
        "orgs.owner_contact_id",
        "snowball_candidates.promoted_contact_id",
      ]),
    );
    expect(foreignKeyReferences("org")).toEqual(
      expect.arrayContaining(["snowball_candidates.promoted_org_id", "org_domains.org_id"]),
    );
  });

  for (const node of ["contact", "org"] as const) {
    it(`${node} merge moves every reference to the survivor (or the allowlist says why not)`, () => {
      const [primaryId, secondaryId] = newPair(node);
      const seeded = seedReferences(node, secondaryId);

      const result =
        node === "contact"
          ? mergeContacts({ primaryContactId: primaryId, secondaryContactIds: [secondaryId] })
          : mergeOrgs({ primaryOrgId: primaryId, secondaryOrgIds: [secondaryId] });
      expect(result.merged.map((member) => member.status)).toEqual(["merged"]);

      const wrong = seeded
        .map((row) => ({ reference: row.reference, outcome: outcome(row, primaryId, secondaryId) }))
        .filter(({ reference, outcome }) =>
          reference in LEFT_IN_PLACE[node] ? outcome !== "left" : outcome !== "moved",
        )
        .map(({ reference, outcome }) => `${reference}: ${outcome}`);
      expect(wrong).toEqual([]);
    });
  }
});

/** Rows of `table` whose `column` is `id`, as `{ id, ...picked }`, sorted by id. */
function rowsWhere(table: string, column: string, id: string, pick: string[]): Record<string, unknown>[] {
  const rows = sqlite
    .prepare(`SELECT ${["id", ...pick].map((name) => `"${name}"`).join(", ")} FROM "${table}" WHERE "${column}" = ?`)
    .all(id) as { id: string }[];
  // Sorted the way the expectations are, not by SQLite's binary collation.
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

describe("merge references: rows both records hold", () => {
  it("email candidates: one per address; a probe result (verified/invalid) beats a guess, else the survivor's row stays", () => {
    const [primaryId, secondaryId] = newPair("contact");
    const org = insertRow("orgs");
    const candidate = (contactId: string, address: string, status: string, promotedChannelId?: string) =>
      insertRow("contact_email_candidates", {
        contact_id: contactId,
        org_id: org,
        address,
        address_normalized: address,
        status,
        confidence: "high",
        source: "test",
        ...(promotedChannelId ? { promoted_channel_id: promotedChannelId } : {}),
      });
    const channel = (contactId: string, address: string) =>
      insertRow("contact_channels", {
        contact_id: contactId,
        channel_type: "email",
        value: address,
        value_normalized: address,
        source: "test",
      });

    // a@: the survivor only guessed, the secondary verified it and promoted it to a channel the
    // survivor already holds. b@: the survivor verified, the secondary guessed. c@: only the secondary.
    const survivorChannelA = channel(primaryId, "a@x.test");
    const secondaryChannelA = channel(secondaryId, "a@x.test");
    candidate(primaryId, "a@x.test", "predicted");
    const verifiedA = candidate(secondaryId, "a@x.test", "verified", secondaryChannelA);
    const verifiedB = candidate(primaryId, "b@x.test", "verified");
    candidate(secondaryId, "b@x.test", "predicted");
    const onlyC = candidate(secondaryId, "c@x.test", "uncertain");

    const result = mergeContacts({ primaryContactId: primaryId, secondaryContactIds: [secondaryId] });

    expect(rowsWhere("contact_email_candidates", "contact_id", primaryId, ["address", "status", "promoted_channel_id"])).toEqual(
      [
        { id: verifiedA, address: "a@x.test", status: "verified", promoted_channel_id: survivorChannelA },
        { id: verifiedB, address: "b@x.test", status: "verified", promoted_channel_id: null },
        { id: onlyC, address: "c@x.test", status: "uncertain", promoted_channel_id: null },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(rowsWhere("contact_email_candidates", "contact_id", secondaryId, [])).toEqual([]);
    expect(result.moved.contactEmailCandidates).toBe(2);
    expect(result.dropped.contactEmailCandidates).toBe(2);
  });

  for (const node of ["contact", "org"] as const) {
    it(`${node} media attachments: one avatar (the survivor's), and an asset already attached in the same role is dropped`, () => {
      const [primaryId, secondaryId] = newPair(node);
      const [assetA, assetB, assetC] = [insertRow("media_assets"), insertRow("media_assets"), insertRow("media_assets")];
      const attach = (parentId: string, asset: string, role: string) =>
        insertRow("media_attachments", { media_asset_id: asset, parent_type: node, parent_id: parentId, role });

      const survivorAvatar = attach(primaryId, assetA, "avatar");
      attach(primaryId, assetC, "attachment");
      attach(secondaryId, assetB, "avatar");
      const evidence = attach(secondaryId, assetA, "evidence");
      attach(secondaryId, assetC, "attachment");

      const result =
        node === "contact"
          ? mergeContacts({ primaryContactId: primaryId, secondaryContactIds: [secondaryId] })
          : mergeOrgs({ primaryOrgId: primaryId, secondaryOrgIds: [secondaryId] });

      const attached = sqlite
        .prepare(`SELECT id, media_asset_id AS asset, role FROM media_attachments WHERE parent_type = ? AND parent_id = ? ORDER BY role`)
        .all(node, primaryId);
      expect(attached).toEqual([
        { id: expect.any(String), asset: assetC, role: "attachment" },
        { id: survivorAvatar, asset: assetA, role: "avatar" },
        { id: evidence, asset: assetA, role: "evidence" },
      ]);
      expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM media_attachments WHERE parent_type = ? AND parent_id = ?`).get(node, secondaryId)).toEqual({ n: 0 });
      expect(result.moved.mediaAttachments).toBe(1);
      expect(result.dropped.mediaAttachments).toBe(2);
    });
  }

  it("contact media attachments: the secondary's avatar moves when the survivor has none", () => {
    const [primaryId, secondaryId] = newPair("contact");
    const avatar = insertRow("media_attachments", {
      media_asset_id: insertRow("media_assets"),
      parent_type: "contact",
      parent_id: secondaryId,
      role: "avatar",
    });
    mergeContacts({ primaryContactId: primaryId, secondaryContactIds: [secondaryId] });
    expect(rowsWhere("media_attachments", "parent_id", primaryId, ["role"])).toEqual([{ id: avatar, role: "avatar" }]);
  });

  it("contact media attachments: the secondary's avatar moves when the survivor has only other attachments", () => {
    const [primaryId, secondaryId] = newPair("contact");
    const attach = (parentId: string, role: string) =>
      insertRow("media_attachments", { media_asset_id: insertRow("media_assets"), parent_type: "contact", parent_id: parentId, role });
    attach(primaryId, "attachment");
    const avatar = attach(secondaryId, "avatar");
    mergeContacts({ primaryContactId: primaryId, secondaryContactIds: [secondaryId] });
    expect(rowsWhere("media_attachments", "parent_id", primaryId, ["role"])).toContainEqual({ id: avatar, role: "avatar" });
  });

  it("org embeddings: the survivor's vector wins on the same kind and model, as for contacts", () => {
    const [primaryId, secondaryId] = newPair("org");
    const embedding = (orgId: string, kind: string) =>
      insertRow("embeddings", { node_type: "org", node_id: orgId, kind, model: "m1" });
    const survivors = embedding(primaryId, "profile");
    embedding(secondaryId, "profile");
    const moved = embedding(secondaryId, "summary");

    const result = mergeOrgs({ primaryOrgId: primaryId, secondaryOrgIds: [secondaryId] });

    expect(rowsWhere("embeddings", "node_id", primaryId, ["kind"])).toEqual(
      [{ id: survivors, kind: "profile" }, { id: moved, kind: "summary" }].sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(result.moved.embeddings).toBe(1);
    expect(result.dropped.embeddings).toBe(1);
  });

  it("contact avatar: the survivor keeps the picture it shows, even when that comes from a linked profile", () => {
    const [primaryId, secondaryId] = newPair("contact");
    insertRow("contact_identities", {
      contact_id: primaryId,
      platform: "linkedin",
      platform_user_id: `in-${nanoid(8)}`,
      is_primary: 1,
      avatar_url: "https://media.example.test/survivor.jpg",
    });
    insertRow("media_attachments", {
      media_asset_id: insertRow("media_assets"),
      parent_type: "contact",
      parent_id: secondaryId,
      role: "avatar",
    });
    expect(getContactById(primaryId)?.avatarUrl).toBe("https://media.example.test/survivor.jpg");

    const result = mergeContacts({ primaryContactId: primaryId, secondaryContactIds: [secondaryId] });

    expect(getContactById(primaryId)?.avatarUrl).toBe("https://media.example.test/survivor.jpg");
    expect(rowsWhere("media_attachments", "parent_id", primaryId, [])).toEqual([]);
    expect(rowsWhere("media_attachments", "parent_id", secondaryId, [])).toEqual([]);
    expect(result.dropped.mediaAttachments).toBe(1);
  });

  it.each([
    ["stays active when the survivor has none, though another contact has one", null],
    ["stays active when the survivor has only a superseded one", "superseded"],
    ["is superseded when the survivor has an active one", "active"],
  ])("personas: the secondary's active persona %s", (_name, survivorStatus) => {
    const [primaryId, secondaryId] = newPair("contact");
    const persona = (contactId: string, status = "active") => insertRow("contact_personas", { contact_id: contactId, status });
    persona(createContact({ name: "Another contact" }).id);
    const survivors = survivorStatus ? persona(primaryId, survivorStatus) : null;
    const secondarys = persona(secondaryId);
    mergeContacts({ primaryContactId: primaryId, secondaryContactIds: [secondaryId] });
    const staysActive = survivorStatus !== "active";
    expect(getActivePersona(primaryId)?.id).toBe(staysActive ? secondarys : survivors);
    expect(rowsWhere("contact_personas", "contact_id", primaryId, ["status"])).toContainEqual({
      id: secondarys,
      status: staysActive ? "active" : "superseded",
    });
  });

  it("persona jobs: the secondary's jobs that could still complete end and stay with it, so none writes the survivor's persona", async () => {
    const [primaryId, secondaryId] = newPair("contact");
    const job = (contactId: string, status: string) => {
      const run = insertRow("workflow_runs", { status: "running" });
      return { id: insertRow("persona_jobs", { contact_id: contactId, status, workflow_run_id: run, provenance: "{}" }), run };
    };
    const survivorRunning = job(primaryId, "running");
    const running = job(secondaryId, "running");
    const queued = job(secondaryId, "queued");
    const timedOut = job(secondaryId, "timeout");
    const completing = job(secondaryId, "completing");
    const completed = job(secondaryId, "completed");

    mergeContacts({ primaryContactId: primaryId, secondaryContactIds: [secondaryId] });

    const jobRow = (id: string) =>
      sqlite.prepare(`SELECT contact_id, status, error_code FROM persona_jobs WHERE id = ?`).get(id);
    const runStatus = (id: string) =>
      (sqlite.prepare(`SELECT status FROM workflow_runs WHERE id = ?`).get(id) as { status: string }).status;
    for (const ended of [running, queued, timedOut, completing]) {
      expect(jobRow(ended.id)).toEqual({ contact_id: secondaryId, status: "superseded", error_code: "contact_merged" });
    }
    expect(runStatus(running.run)).toBe("failed");
    expect(runStatus(queued.run)).toBe("failed");
    expect(runStatus(completing.run)).toBe("failed");
    // History stays as it was, and the survivor's own job is untouched.
    expect(jobRow(completed.id)).toEqual({ contact_id: secondaryId, status: "completed", error_code: null });
    expect(jobRow(survivorRunning.id)).toEqual({ contact_id: primaryId, status: "running", error_code: null });
    expect(runStatus(survivorRunning.run)).toBe("running");

    // A late callback from the merged-away contact's agent is refused, so it can't write a persona.
    for (const ended of [running, timedOut]) {
      expect(await handleCompletePersonaJob({ jobId: ended.id, success: true, synthesis: "{}" })).toMatchObject({
        success: false,
        code: "PERSONA_JOB_NOT_ACTIVE",
      });
    }
  });

  it("persona jobs: the survivor's own running job still completes after a merge, though the secondary's jobs are newer", async () => {
    stubPersonaTeardown();
    const [primaryId, secondaryId] = newPersonaPair();
    const survivorJob = runningJob(primaryId); // older
    const secondaryRunning = runningJob(secondaryId); // newer
    insertRow("persona_jobs", {
      contact_id: secondaryId,
      status: "completed",
      workflow_run_id: insertRow("workflow_runs", { status: "completed" }),
      provenance: "{}",
    }); // newer, finished

    mergeContacts({ primaryContactId: primaryId, secondaryContactIds: [secondaryId] });

    const done = await handleCompletePersonaJob({
      jobId: survivorJob.id,
      success: true,
      model: "test",
      synthesis: synthesis("The survivor's own"),
    });

    expect(done).toMatchObject({ accepted: true, status: "completed" });
    expect(getPersonaJobById(survivorJob.id)?.status).toBe("completed");
    expect(getActivePersona(primaryId)?.archetype).toBe("The survivor's own");
    expect(getPersonaJobById(secondaryRunning.id)).toMatchObject({ contactId: secondaryId, status: "superseded" });
  });

  // The completion handler claims the job (`completing`), reads the active persona, and only then
  // persists in its own transaction. These run the merge at that read: claim, merge, persist.
  function mergeDuringCompletion(primaryId: string, secondaryId: string): void {
    const realGetActivePersona = personaQueries.getActivePersona;
    vi.spyOn(personaQueries, "getActivePersona").mockImplementationOnce((contactId, options) => {
      mergeContacts({ primaryContactId: primaryId, secondaryContactIds: [secondaryId] });
      return realGetActivePersona(contactId, options);
    });
  }

  function mergedInto(contactId: string): unknown {
    return JSON.parse(getContactById(contactId)?.metadata ?? "{}").mergedIntoContactId;
  }

  it("persona jobs: a secondary's job claimed before the merge doesn't write its persona after it", async () => {
    stubPersonaTeardown();
    const [primaryId, secondaryId] = newPersonaPair();
    const secondaryJob = runningJob(secondaryId);
    mergeDuringCompletion(primaryId, secondaryId);

    const done = await handleCompletePersonaJob({
      jobId: secondaryJob.id,
      success: true,
      model: "test",
      synthesis: synthesis("Written for the merged-away contact"),
    });

    expect(mergedInto(secondaryId)).toBe(primaryId);
    expect(done).toMatchObject({ success: false, code: "PERSONA_JOB_NOT_ACTIVE", status: "superseded" });
    expect(getPersonaJobById(secondaryJob.id)).toMatchObject({
      contactId: secondaryId,
      status: "superseded",
      errorCode: "contact_merged",
    });
    const personaRows = sqlite
      .prepare(`SELECT contact_id FROM contact_personas WHERE contact_id IN (?, ?)`)
      .all(primaryId, secondaryId);
    expect(personaRows).toEqual([]);
    expect(
      (sqlite.prepare(`SELECT status FROM workflow_runs WHERE id = ?`).get(secondaryJob.workflowRunId) as { status: string })
        .status,
    ).toBe("failed");
  });

  it("persona jobs: the survivor's own job claimed before the merge still writes after it", async () => {
    stubPersonaTeardown();
    const [primaryId, secondaryId] = newPersonaPair();
    const survivorJob = runningJob(primaryId);
    mergeDuringCompletion(primaryId, secondaryId);

    const done = await handleCompletePersonaJob({
      jobId: survivorJob.id,
      success: true,
      model: "test",
      synthesis: synthesis("The survivor's, across the merge"),
    });

    expect(mergedInto(secondaryId)).toBe(primaryId);
    expect(done).toMatchObject({ accepted: true, status: "completed" });
    expect(getPersonaJobById(survivorJob.id)?.status).toBe("completed");
    expect(getActivePersona(primaryId)?.archetype).toBe("The survivor's, across the merge");
  });
});

function stubPersonaTeardown(): void {
  vi.spyOn(personaTerminalTeardown, "releasePersonaJobTerminalSession").mockResolvedValue({
    terminalSessionTeardown: { scheduled: false },
    browserSessionTeardown: { stopped: [], failed: [] },
    completionThreadMessage: { posted: false },
    skippedSharedSession: false,
  });
}

/** Two contacts, each with an identity, so persona evidence can be assembled for either. */
function newPersonaPair(): [string, string] {
  const pair = newPair("contact");
  for (const contactId of pair) {
    createIdentity({ contactId, platform: "x", platformUserId: nanoid(), platformHandle: `p-${nanoid(6)}`, isActive: 1 });
  }
  return pair;
}

function runningJob(contactId: string) {
  const bundle = assemblePersonaEvidence(contactId);
  const run = createWorkflowRun({ workflowType: "persona", status: "running", trigger: "user" });
  const queued = createPersonaJob({
    id: `pa_${nanoid()}`,
    contactId,
    trigger: "user",
    force: false,
    promptVersion: 1,
    agentPromptVersion: 1,
    evidenceHash: bundle.provenance.evidenceHash,
    provenance: bundle.provenance,
    supersededPersonaId: null,
    workflowRunId: run.id,
  });
  return markPersonaJobRunning(queued.id, {
    rtxWorkspaceSlug: "signals",
    rtxThreadSlug: `persona-${contactId}`,
    rtxRuntimeSessionId: "",
    agentModel: "test",
  })!;
}

function synthesis(archetype: string) {
  return {
    archetype,
    tone: "Direct",
    summary: "Built from the contact's evidence",
    interests: ["merges"],
    conversionTriggers: ["demos"],
    engagementFormats: ["threads"],
    confidence: 0.7,
  };
}
