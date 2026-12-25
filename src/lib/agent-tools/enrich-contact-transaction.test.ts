import { createHook } from "node:async_hooks";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { enrichContactCall } from "@/lib/agent-tools/enrich-contact-call";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { enrichContactSync } from "@/lib/agents/tools/enrich-contact";
import { dataDir, db, sqlite } from "@/lib/db/client";
import { getContactById } from "@/lib/db/queries/contacts";
import { databaseRows, resetCoreTables } from "@/test/db";

const EVIDENCE = { evidenceUrl: "https://example.com/profile" };

async function person(name: string, extra: Record<string, unknown> = {}): Promise<string> {
  return ((await invokeAgentTool("create_contact", { name, ...extra })) as { id: string }).id;
}

async function everyField() {
  const ownerId = await person("Olga Owner");
  await invokeAgentTool("update_contact", { contactId: ownerId, is_self: true });
  const contactId = await person("Ann One", { platform: "x", platformUserId: "ann", platformHandle: "ann" });
  await invokeAgentTool("update_contact", { contactId, relationshipGoal: "connect" });
  return {
    contactId, company: "Acme", title: "CTO", email: "ann@x.example", phone: "+84 90", headline: "H", location: "L",
    website: "https://w.example", bio: "B", tags: ["t"], aliases: ["Annie"], metadata: { k: 1 }, linkedinConnection: true,
    observedEmails: [{ address: "o@x.example", evidenceText: "t", ...EVIDENCE }],
    employmentObservations: [{ orgName: "Globex", title: "PM", isCurrent: true, startedAt: 5, ...EVIDENCE }],
  };
}

/** Files of the data folder with their size and time, without those SQLite keeps for itself. */
function files(): string[] {
  return (readdirSync(dataDir, { recursive: true }) as string[])
    .filter((name) => !/^data\.db/.test(name))
    .map((name) => { const at = statSync(join(dataDir, name)); return `${name} ${at.size} ${at.mtimeMs}`; })
    .sort();
}

describe("enrich_contact is one transaction (#749)", () => {
  beforeEach(() => resetCoreTables());

  /**
   * A dry run takes back what is in the database at the end of the call, and nothing else. So this
   * path must not start work that goes on afterwards, such as a picture job, an event or a request,
   * and must not write a file. If you need that here, do it after the transaction, and not for a dry run.
   */
  it("starts no work that a rollback can't take back", async () => {
    const input = await everyField();
    const rows = databaseRows();
    const filesBefore = files();
    const started: string[] = [];
    // Sees every promise, timer, request, file access and process that is started while it is on.
    const hook = createHook({ init: (_id, type) => void started.push(type) });

    hook.enable();
    let answer;
    try {
      answer = enrichContactCall({ ...input, dryRun: true });
    } finally {
      hook.disable();
    }

    expect(started).toEqual([]);
    expect(answer.fields?.map((field) => field.outcome)).toEqual(Array(14).fill("written"));
    expect(databaseRows()).toEqual(rows);
    expect(files()).toEqual(filesBefore);
  });

  it("stores nothing when it fails in the middle", async () => {
    const { linkedinConnection: _connection, contactId, ...data } = await everyField();
    const rows = databaseRows();
    // The observed job is written last, after every other field.
    sqlite.exec(`create temp trigger fail_late before insert on contact_employments when new.title = 'PM'
      begin select raise(abort, 'disk trouble'); end`);
    try {
      expect(() => enrichContactSync(contactId, data)).toThrow("disk trouble");
      expect(databaseRows()).toEqual(rows);
      await expect(invokeAgentTool("enrich_contact", { contactId, ...data })).rejects.toMatchObject({ code: "EXECUTION_ERROR" });
      expect(databaseRows()).toEqual(rows);
    } finally {
      sqlite.exec("drop trigger fail_late");
    }
    expect(sqlite.inTransaction).toBe(false);
  });

  it("holds the write lock from the start", async () => {
    const contactId = await person("Ann One");
    const other = new (sqlite.constructor as new (path: string, options: object) => typeof sqlite)(sqlite.name, { timeout: 0 });
    try {
      other.exec("begin immediate");
      sqlite.pragma("busy_timeout = 1");
      expect(() => enrichContactSync(contactId, { tags: ["t"] })).toThrow(/locked/);
      // Even a call that has nothing to write waits for the lock, so it was taken before the first read.
      expect(() => enrichContactSync(contactId, {})).toThrow(/locked/);
      expect(() => enrichContactCall({ contactId })).toThrow(/locked/);
    } finally {
      other.exec("rollback");
      other.close();
      sqlite.pragma("busy_timeout = 10000");
    }
    expect(enrichContactSync(contactId, { tags: ["t"] }).fieldsUpdated).toEqual(["tags"]);
  });

  it("works inside a caller's transaction, which can still take it back", async () => {
    const contactId = await person("Ann One");
    db.transaction(() => { enrichContactSync(contactId, { tags: ["kept"] }); });
    expect(getContactById(contactId)?.tags).toBe('["kept"]');

    const rows = databaseRows();
    expect(() => db.transaction(() => {
      enrichContactSync(contactId, { company: "Acme" });
      throw new Error("caller");
    })).toThrow("caller");
    expect(databaseRows()).toEqual(rows);
  });

  it("a dry run inside a caller's transaction takes back only itself", async () => {
    const contactId = await person("Ann One");
    db.transaction(() => {
      enrichContactSync(contactId, { tags: ["kept"] });
      expect(enrichContactCall({ contactId, company: "Acme", dryRun: true }).fieldsUpdated).toEqual(["company"]);
    });
    expect(getContactById(contactId)).toMatchObject({ tags: '["kept"]', company: null });
  });

  it("create_contact still fills an existing contact and keeps notes on a new one", async () => {
    const account = { platform: "x", platformUserId: "ann", platformHandle: "ann" };
    const id = await person("Ann One", { ...account, notes: "met in Hanoi" });
    expect(JSON.parse(getContactById(id)!.metadata!)).toMatchObject({ notes: "met in Hanoi" });

    const again = (await invokeAgentTool("create_contact", { name: "Ann One", ...account, company: "Acme", title: "CTO", bio: "B" })) as Record<string, unknown>;

    expect(again).toMatchObject({ id, isExisting: true, company: "Acme" });
    expect(again).not.toHaveProperty("fields");
    expect(getContactById(id)).toMatchObject({ company: "Acme", title: "CTO", bio: "B" });
  });
});
