import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, sqlite } from "@/lib/db/client";
import { recalcContactEnrichment } from "@/lib/db/contact-enrichment-recalc";
import { runMigrations } from "@/lib/db/migrate";
import { loadContactAvatarUploadAssetId } from "@/lib/db/queries/contact-dto";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact, getContactById, getContactsByIds, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { mediaAssets, mediaAttachments, orgs } from "@/lib/db/schema";
import { databaseRows, resetCoreTables } from "@/test/db";

beforeEach(resetCoreTables);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A contact with a shared and a private row of each kind, a former job and two pictures. */
function fullContact(name: string): string {
  const { id } = createContact({ name: `${name} Hill` });
  const at = name.toLowerCase();
  createIdentity({ contactId: id, platform: "x", platformUserId: `x-${at}`, platformHandle: `@${at}` });
  createIdentity({ contactId: id, platform: "linkedin", platformUserId: `li-${at}`, platformHandle: at });
  createContactChannel({ contactId: id, channelType: "email", value: `${at}@example.com`, source: "test" });
  createContactChannel({ contactId: id, channelType: "email", value: `${at}@private.example`, scope: "local_only", source: "test" });
  const [open, secret] = [`Open ${name}`, `Secret ${name}`].map((orgName) => createOrg({ name: orgName, source: "test" }).id);
  db.insert(orgs).values({ id: `hidden-${at}`, name: `Hidden ${name}`, scope: "local_only", source: "test" }).run();
  createContactEmployment({ contactId: id, orgId: open!, title: "Engineer", isCurrent: true, startedAt: 100, source: "test" });
  createContactEmployment({ contactId: id, orgId: open!, title: "Trainee", isCurrent: false, startedAt: 10, endedAt: 99, source: "test" });
  createContactEmployment({ contactId: id, orgId: secret!, title: "Adviser", scope: "local_only", startedAt: 200, source: "test" });
  createContactEmployment({ contactId: id, orgId: `hidden-${at}`, title: "Owner", startedAt: 300, source: "test" });
  for (const [picture, updatedAt] of [[`old-${at}`, 1000], [`new-${at}`, 2000]] as const) {
    db.insert(mediaAssets).values({ id: picture, filename: "a.png", storagePath: `${picture}.png`, mimeType: "image/png", fileSize: 1 }).run();
    db.insert(mediaAttachments).values({ id: `at-${picture}`, mediaAssetId: picture, parentType: "contact", parentId: id, role: "avatar", updatedAt }).run();
  }
  return id;
}

describe("the queries behind one contact, which are built once", () => {
  it.each([undefined, { sharedOnly: true }])("give one contact what they give several (%o)", (opts) => {
    const ids = [fullContact("Alice"), fullContact("Bob")];
    const several = getContactsByIds(ids, opts);
    expect(several).toHaveLength(2);
    for (const id of ids) {
      const one = getContactById(id, opts)!;
      expect(one).toEqual(several.find((contact) => contact.id === id));
      expect([one.identities.length, one.channels.length, one.employments.length]).toEqual(opts ? [2, 1, 2] : [2, 2, 4]);
      expect(one.company).toMatch(opts ? /^Open / : /^Hidden /);
      const newest = `new-${one.name.split(" ")[0]!.toLowerCase()}`;
      expect([one.resolvedAvatarUrl, loadContactAvatarUploadAssetId(id)]).toEqual([`/api/media/${newest}`, newest]);
      if (opts) expect(JSON.stringify(one)).not.toMatch(/private\.example|Secret|Hidden/);
    }
  });

  it("aren't built again, and see a row that has changed since", () => {
    const id = fullContact("Alice");
    getContactById(id);
    const prepare = vi.spyOn(sqlite, "prepare");
    sqlite.exec("update contacts set last_name = 'Moss', name = 'Alice Moss'");
    expect(getContactById(id)!.name).toBe("Alice Moss");
    // Only the query for several companies at once is built each time.
    expect(prepare.mock.calls.filter(([text]) => !String(text).includes('from "orgs"'))).toEqual([]);
  });

  it("see what a transaction wrote, and the old rows after its rollback", () => {
    const id = fullContact("Alice");
    const [before, rows] = [getContactById(id), databaseRows()];
    expect(() =>
      db.transaction(() => {
        updateContact(id, { firstName: "Alicia", phone: "+15550100", company: "Open Bob" });
        const inside = getContactById(id)!;
        expect(inside).toMatchObject({ name: "Alicia Hill", phone: "+15550100" });
        expect(inside.employments.map((job) => job.orgName)).toContain("Open Bob");
        expect(inside.enrichmentScore).toBe(before!.enrichmentScore + 10);
        throw new Error("undo");
      }),
    ).toThrow("undo");
    expect(getContactById(id)).toEqual(before);
    expect(databaseRows()).toEqual(rows);
    updateContact(id, { firstName: "Alma" });
    expect(getContactById(id)!.name).toBe("Alma Hill");
  });

  it.each([
    ["Alice", 0],
    ["Alice Hill", 10],
  ])("store the score of %s as the whole number %i, with the time in seconds", (name, score) => {
    const { id } = createContact({ name });
    sqlite.prepare("update contacts set enrichment_score = 77, updated_at = 1 where id = ?").run(id);
    vi.spyOn(Date, "now").mockReturnValue(1_772_323_200_999);
    recalcContactEnrichment(id);
    expect(
      sqlite
        .prepare("select enrichment_score score, typeof(enrichment_score) type, updated_at at, typeof(updated_at) atType from contacts where id = ?")
        .get(id),
    ).toEqual({ score, type: "integer", at: 1_772_323_200, atType: "integer" });
  });

  it("count every account of the contact for its score", () => {
    const { id } = createContact({ name: "Alice Hill" });
    const scores = (["x", "linkedin"] as const).map((platform) => {
      createIdentity({ contactId: id, platform, platformUserId: "alice", platformHandle: "alice" });
      recalcContactEnrichment(id);
      return getContactById(id)!.enrichmentScore;
    });
    // One point for each handle, and ten for a second account.
    expect(scores).toEqual([11, 22]);
  });

  it("belong to the database that their module was loaded with", async () => {
    const { id } = createContact({ name: "Alice Hill" });
    const other = join(process.env.SIGNALS_DATA_DIR!, "other");
    runMigrations(other);
    vi.stubEnv("SIGNALS_DATA_DIR", other);
    vi.resetModules();
    const [client, contacts] = [await import("@/lib/db/client"), await import("@/lib/db/queries/contacts")];
    try {
      expect(client.sqlite.name).not.toBe(sqlite.name);
      const theirs = contacts.createContact({ name: "Bob Moss" }).id;
      expect([contacts.getContactById(theirs)?.name, contacts.getContactById(id)]).toEqual(["Bob Moss", undefined]);
      expect([getContactById(id)?.name, getContactById(theirs)]).toEqual(["Alice Hill", undefined]);
    } finally {
      client.sqlite.close();
    }
  });
});
