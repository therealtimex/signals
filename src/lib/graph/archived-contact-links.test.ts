import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, or } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { encrypt } from "@/lib/auth/crypto";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { runGraphBackfillsAtBoot } from "@/lib/db/backfills";
import { db, sqlite } from "@/lib/db/client";
import { runGraphIntegrityJobAtBoot } from "@/lib/db/graph-integrity";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { archiveContact, createContact, getContactById, restoreContact, restoreContactsByWorkflowRun, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { contactIdentities, graphEdges, platformAccounts, workflowRuns } from "@/lib/db/schema";
import { importLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import { syncContactsFromPlatform } from "@/lib/platforms/sync-contacts";
import { syncContactsFromLinkedIn } from "@/lib/platforms/sync-linkedin-contacts";
import { importXArchiveContacts } from "@/lib/platforms/x/archive-import";
import { resetCoreTables } from "@/test/db";

/** Runs whenever Signals looks whether a contact is archived. */
const look = vi.hoisted(() => ({ during: () => {} }));
vi.mock("@/lib/db/contact-archive", async (original) => {
  const real = await original<typeof import("@/lib/db/contact-archive")>();
  return { isContactArchived: (metadata: string | null | undefined) => { look.during(); return real.isContactArchived(metadata); } };
});

let ada = "";
const links = (id = ada) =>
  db.select().from(graphEdges).where(or(eq(graphEdges.srcId, id), eq(graphEdges.dstId, id))).all()
    // Which end of a connection comes first depends on the random ids.
    .map((edge) => edge.edgeType === "connected_to" ? edge.edgeType : `${edge.edgeType} ${edge.srcId === id ? "from" : "to"}`)
    .sort();
const goal = () => getContactById(ada)!.relationshipGoalStatus;
const answer = (body: (url: string) => unknown) =>
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(body(url))));

const WAYS: [string, () => unknown, { links: string[]; goal: string }][] = [
  ["an X sync", () => {
    answer((url) => url.includes("/users/me?")
      ? { data: { id: "100", username: "brand", name: "Brand" } }
      : { data: [{ id: "7", username: "ada", name: "Ada Example" }], meta: {} });
    return syncContactsFromPlatform("x-account");
  }, { links: ["follows to"], goal: "in_progress" }],
  ["an X archive", () => importXArchiveContacts([{ accountId: "7", userLink: null, follower: true, following: true }]),
    { links: ["follows from", "follows to"], goal: "in_progress" }],
  ["a LinkedIn sync", () => {
    answer(() => ({
      elements: [{ id: "li-7", localizedFirstName: "Ada", localizedLastName: "Example", vanityName: "ada-example" }],
      paging: { start: 0, count: 50, total: 1 },
    }));
    return syncContactsFromLinkedIn("linkedin-account");
  }, { links: ["connected_to"], goal: "achieved" }],
  ["a LinkedIn file", () => importLinkedInCsv([{
    firstName: "Ada", lastName: "Example", url: "https://www.linkedin.com/in/ada-example", email: "",
    company: "Example Robotics", position: "Engineer", connectedOn: "",
  }]), { links: ["connected_to"], goal: "achieved" }],
];

beforeEach(() => {
  resetCoreTables();
  db.delete(platformAccounts).run();
  const credentialsEncrypted = encrypt(JSON.stringify({ accessToken: "token", expiresAt: 4_000_000_000 }));
  db.insert(platformAccounts).values([
    { id: "x-account", platform: "x", displayName: "@brand", authType: "oauth", credentialsEncrypted },
    { id: "linkedin-account", platform: "linkedin", displayName: "Brand", authType: "oauth", credentialsEncrypted },
  ]).run();
  createContact({ name: "Owner", isSelf: true });
  ada = createContact({ name: "Ada Example", company: "Example Robotics", title: "Engineer" }).id;
  createIdentity({ contactId: ada, platform: "x", platformUserId: "7" });
  createIdentity({ contactId: ada, platform: "linkedin", platformUserId: "li-7" });
  createIdentity({ contactId: ada, platform: "linkedin", platformUserId: "ada-example" });
  updateContact(ada, { relationshipGoal: "connect", relationshipGoalStatus: "in_progress" });
});
afterEach(() => {
  look.during = () => {};
  vi.unstubAllGlobals();
});

describe("the links of an archived contact", () => {
  it.each(WAYS)("%s writes none and leaves the goal, and brings both back after a restore", async (_way, bring, after) => {
    archiveContact(ada, "not a fit");
    expect(links()).toEqual([]);

    expect(await bring()).toMatchObject({ added: 0, errors: [] });
    expect(links()).toEqual([]);
    expect(goal()).toBe("in_progress");

    restoreContact(ada);
    expect(links()).toEqual(["works_at from"]);
    expect(goal()).toBe("in_progress");

    expect(await bring()).toMatchObject({ added: 0, errors: [] });
    expect(links()).toEqual([...after.links, "works_at from"]);
    expect(goal()).toBe(after.goal);
  });

  it.each(WAYS)("%s writes none to a contact that was merged into another one", async (_way, bring) => {
    const kept = createContact({ name: "Ada Example" }).id;
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [ada] });
    // Its accounts moved with the merge. One that an older version left behind still finds it.
    db.update(contactIdentities).set({ contactId: ada }).run();
    await bring();
    expect(links()).toEqual([]);
  });

  it.each([["a few jobs", 1], ["many jobs", 30]])("a start writes none to a contact with %s, and a restore brings all", async (_name, jobs) => {
    for (let i = 1; i < jobs; i++) {
      createContactEmployment({ contactId: ada, orgId: createOrg({ name: `Example Company ${i}` }).id, title: "Advisor", source: "test" });
    }
    expect(links()).toHaveLength(jobs);
    archiveContact(ada, "not a fit");

    expect((await runGraphBackfillsAtBoot()).worksAt.upserted).toBe(0);
    expect(links()).toEqual([]);

    restoreContact(ada);
    expect(links()).toHaveLength(jobs);
    expect((await runGraphBackfillsAtBoot()).worksAt.upserted).toBe(0);
  });

  it.each([
    ["wasn't archived", false, undefined, []],
    ["wasn't archived and has a job elsewhere", false, "Example Robotics", ["works_at from"]],
    ["was linked by hand while archived", true, undefined, []],
  ])(
    "a restore keeps the only record of an employer, when the contact %s",
    async (_name, isArchived, company, others) => {
      const { id } = createContact({ name: "Bea Example", company });
      if (isArchived) archiveContact(id, "not a fit");
      await invokeAgentTool("upsert_edge", {
        srcType: "contact", srcId: id, dstType: "org", dstId: createOrg({ name: "Example Labs" }).id, edgeType: "works_at",
      });
      expect(links(id)).toEqual(["works_at from", ...others]);
      restoreContact(id);
      expect(links(id)).toEqual(["works_at from", ...others]);
    },
  );

  it("restoring everybody whom a run archived brings the links to their employers back", () => {
    const run = db.insert(workflowRuns).values({ id: "prune", workflowType: "agent", status: "completed" }).returning().get();
    const bea = createContact({ name: "Bea Example", company: "Example Labs" }).id;
    for (const id of [ada, bea]) archiveContact(id, "not a fit", run.id);
    expect([...links(), ...links(bea)]).toEqual([]);
    expect(restoreContactsByWorkflowRun(run.id)).toBe(2);
    expect([links(), links(bea)]).toEqual([["works_at from"], ["works_at from"]]);
  });

  it("a job that an agent adds gets the same answer, and its link with the restore", async () => {
    const orgId = createOrg({ name: "Example Labs" }).id;
    const add = async (contactId: string) => {
      const { employment, message } = (await invokeAgentTool("link_contact_to_org", { contactId, orgId, title: "Advisor" })) as {
        employment: Record<string, unknown>; message: string;
      };
      return { message, title: employment.title, scope: employment.scope, fields: Object.keys(employment).sort() };
    };
    const { id } = createContact({ name: "Bea Example" });
    archiveContact(id, "not a fit");
    expect(await add(id)).toEqual(await add(createContact({ name: "Cy Example" }).id));
    expect(links(id)).toEqual([]);
    restoreContact(id);
    expect(links(id)).toEqual(["works_at from"]);
  });

  it("lets nobody archive the contact between the look and the link", async () => {
    const [, bring] = WAYS[0];
    const other = new Database(sqlite.name, { timeout: 0 });
    const tries: string[] = [];
    look.during = () => {
      try {
        other.prepare("UPDATE contacts SET metadata = '{\"archived\":1}' WHERE id = ?").run(ada);
        tries.push("archived");
      } catch (error) {
        tries.push((error as { code: string }).code);
      }
    };
    await bring();
    other.close();
    expect(new Set(tries)).toEqual(new Set(["SQLITE_BUSY"]));
    expect(links()).toEqual(["follows to", "works_at from"]);
  });

  it("an agent can still record a connection, and the link goes at the next start", async () => {
    archiveContact(ada, "not a fit");
    expect(await invokeAgentTool("enrich_contact", { contactId: ada, linkedinConnection: true })).toMatchObject({
      connectionProjected: true, fields: [{ field: "linkedinConnection", outcome: "written" }],
    });
    expect(links()).toEqual(["connected_to"]);
    await runGraphIntegrityJobAtBoot();
    expect(links()).toEqual([]);
  });
});
