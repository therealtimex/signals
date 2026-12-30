import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment, listContactEmployments } from "@/lib/db/queries/contact-employments";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createIdentity } from "@/lib/db/queries/identities";
import { logInteraction } from "@/lib/db/queries/interactions";
import { upsertNiche } from "@/lib/db/queries/niches";
import { logOrgActivity } from "@/lib/db/queries/org-activities";
import { createMediaAttachment } from "@/lib/db/queries/media-attachments";
import { createMediaAsset } from "@/lib/db/queries/media";
import { createOrg } from "@/lib/db/queries/orgs";
import { contactEmailCandidates, contactEmployments, contactPersonas, contactRunbooks, contacts, embeddings, mediaAttachments, orgs } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

type Scope = "shared" | "local_only";
type Answer = Record<string, any>;
const invoke = async (tool: string, input: object) => (await invokeAgentTool(tool, input)) as Answer;
const SCOPES: Scope[] = ["shared", "local_only"];

function company(name: string, scope: Scope = "shared"): string {
  const { id } = createOrg({ name, source: "test" });
  db.update(orgs).set({ scope }).where(eq(orgs.id, id)).run();
  return id;
}
const person = (name: string) => createContact({ name }).id;
const job = (contactId: string, orgId: string, title: string, scope: Scope = "shared") =>
  createContactEmployment({ contactId, orgId, title, scope, source: "test" }).id;
const email = (contactId: string, value: string, scope: Scope) =>
  createContactChannel({ contactId, channelType: "email", value, scope, source: "test" });
function candidate(contactId: string, orgId: string, address: string, status: "predicted" | "verified" = "predicted") {
  db.insert(contactEmailCandidates).values({ id: nanoid(), contactId, orgId, address, addressNormalized: address, confidence: "low", status, source: "test" }).run();
}
function file(parentType: "contact" | "org", parentId: string, scope: Scope, role: "attachment" | "avatar" = "attachment") {
  const { id } = createMediaAsset({ filename: `${scope}.pdf`, storagePath: nanoid(), mimeType: "application/pdf", fileSize: 1, scope });
  createMediaAttachment({ mediaAssetId: id, parentType, parentId, role });
}
const vector = (nodeType: "contact" | "org", nodeId: string, scope: Scope, model: string = scope) =>
  db.insert(embeddings).values({ id: nanoid(), nodeType, nodeId, model, dims: 1, vector: Buffer.alloc(4), contentHash: "h", scope }).run();

beforeEach(() => resetCoreTables());

describe("merge_contacts", () => {
  /** Ida and her duplicate, who has a shared and a private row of each kind. */
  function pair() {
    const [kept, other] = [person("Ida"), person("Ida B")];
    const [open, hidden] = [company("Acme"), company("Birch", "local_only")];
    job(other, open, "Cook");
    job(other, open, "Baker", "local_only");
    job(other, hidden, "Chef");
    candidate(other, company("Cedar"), "ida@cedar.example");
    candidate(other, hidden, "ida@birch.example");
    logOrgActivity({ orgId: hidden, contactId: other, activityType: "note", title: "At a private company", source: "test", scope: "shared" });
    for (const [index, scope] of SCOPES.entries()) {
      file("contact", other, scope);
      vector("contact", other, scope);
      email(other, `${scope}@example.com`, scope);
      logInteraction({ contactId: other, interactionType: "call", scope });
      logOrgActivity({ orgId: open, contactId: other, activityType: "note", title: scope, source: "test", dedupeKey: scope, scope });
      db.insert(contactPersonas).values({ id: nanoid(), contactId: other, status: index ? "superseded" : "active", scope }).run();
      db.insert(contactRunbooks).values({
        id: nanoid(), contactId: other, goal: "connect", status: index ? "superseded" : "active", scope, archetype: "warm_intro" as never,
        recommendedChannel: "email", headline: "h", strategy: "s", confidence: 1, evidenceHash: "e", expiresAt: 0,
      }).run();
      db.update(orgs).set({ ownerContactId: other }).where(eq(orgs.id, index ? hidden : open)).run();
      upsertGraphEdge({ srcType: "contact", srcId: other, dstType: "contact", dstId: person(`Friend ${scope}`), edgeType: "knows", scope });
      const niche = upsertNiche({ name: `Tea ${scope}`, scope }).id;
      upsertGraphEdge({ srcType: "contact", srcId: other, dstType: "niche", dstId: niche, edgeType: "belongs_to_niche" });
    }
    return { primaryContactId: kept, secondaryContactIds: [other] };
  }
  const SHARED = {
    contactChannels: 1, contactEmployments: 1, contactPersonas: 1, contactRunbooks: 1,
    interactions: 1, orgActivities: 1, orgs: 1, embeddings: 1, mediaAttachments: 1,
  };
  const ALL = { ...SHARED, contactChannels: 2, contactEmailCandidates: 2, contactEmployments: 3, contactPersonas: 2, contactRunbooks: 2, interactions: 2, orgActivities: 3, orgs: 2, embeddings: 2, mediaAttachments: 2 };

  it("counts shared rows only", async () => {
    const { moved, dropped } = await invoke("merge_contacts", pair());
    // The links are to a friend, a niche and the company of the shared job.
    expect(moved).toEqual({ ...SHARED, graphEdges: 3 });
    expect(dropped).toEqual({});
  });

  it("counts private rows, too, for a caller who asks for them, and on the page", async () => {
    const asked = await invoke("merge_contacts", { ...pair(), includeLocalOnly: true });
    expect(asked.moved).toMatchObject(ALL);
    expect(asked.moved.graphEdges).toBeGreaterThan(3);
    resetCoreTables();
    expect(mergeContacts(pair()).moved).toEqual(asked.moved);
  });

  it.each(SCOPES)("counts an address that both have by the scopes of the two (kept: %s)", async (scope) => {
    const ids = [person("Ida"), person("Ida B"), person("Ida C")];
    email(ids[0]!, "ida@example.com", scope);
    for (const id of ids.slice(1)) email(id, "ida@example.com", "shared");
    const merge = await invoke("merge_contacts", { primaryContactId: ids[0], secondaryContactIds: ids.slice(1) });
    expect([merge.moved, merge.dropped]).toEqual(scope === "shared" ? [{}, { contactChannels: 2 }] : [{ contactChannels: 1 }, { contactChannels: 1 }]);
  });

  it.each(["contact", "org"] as const)("counts a vector that both have by the scopes of the two (%s)", async (type) => {
    for (const [kept, other, moved, dropped] of [["shared", "shared", {}, { embeddings: 1 }], ["local_only", "shared", { embeddings: 1 }, {}], ["shared", "local_only", {}, {}]] as const) {
      const ids = type === "contact" ? [person("Ida"), person("Ida B")] : [company(`Acme ${kept} ${other}`), company(`Acme ${kept} ${other} Inc`)];
      for (const [index, scope] of [kept, other].entries()) vector(type, ids[index]!, scope, "one");
      const merge = type === "contact"
        ? await invoke("merge_contacts", { primaryContactId: ids[0], secondaryContactIds: [ids[1]] })
        : await invoke("merge_orgs", { primaryOrgId: ids[0], secondaryOrgIds: [ids[1]], force: true });
      expect([merge.moved, merge.dropped]).toEqual([moved, dropped]);
    }
  });

  it.each(SCOPES)("counts a file that both have by its scope (%s)", async (scope) => {
    const ids = [person("Ida"), person("Ida B")];
    const { id: mediaAssetId } = createMediaAsset({ filename: "a.pdf", storagePath: nanoid(), mimeType: "application/pdf", fileSize: 1, scope });
    for (const parentId of ids) createMediaAttachment({ mediaAssetId, parentType: "contact", parentId });
    const { moved, dropped } = await invoke("merge_contacts", { primaryContactId: ids[0], secondaryContactIds: [ids[1]] });
    expect([moved, dropped]).toEqual([{}, scope === "shared" ? { mediaAttachments: 1 } : {}]);
  });

  it.each([
    ["shared", "shared", {}, { mediaAttachments: 1 }],
    ["local_only", "shared", { mediaAttachments: 1 }, {}],
    ["shared", "local_only", {}, {}],
  ] as const)("counts a profile picture beside the one that stays by the files of the two (kept: %s, other: %s)", async (kept, other, moved, dropped) => {
    const ids = [person("Ida"), person("Ida B")];
    for (const [index, scope] of [kept, other].entries()) file("contact", ids[index]!, scope, "avatar");
    const merge = await invoke("merge_contacts", { primaryContactId: ids[0], secondaryContactIds: [ids[1]] });
    expect([merge.moved, merge.dropped]).toEqual([moved, dropped]);
  });

  it("counts a profile picture as dropped when the contact that stays shows another one, too", async () => {
    const ids = [person("Ida"), person("Ida B")];
    createIdentity({ contactId: ids[0]!, platform: "x", platformUserId: "ida", platformHandle: "ida", avatarUrl: "https://example.com/ida.png" });
    for (const [index, scope] of (["local_only", "shared"] as const).entries()) file("contact", ids[index]!, scope, "avatar");
    const merge = await invoke("merge_contacts", { primaryContactId: ids[0], secondaryContactIds: [ids[1]] });
    expect(merge.dropped).toEqual({ mediaAttachments: 1 });
  });

  it.each([
    ["none", false, { moved: 1, dropped: 1 }],
    ["local_only", false, { moved: 1, dropped: 1 }],
    ["shared", false, { dropped: 2 }],
    ["local_only", true, { dropped: 2 }],
  ] as const)("counts profile pictures by the rows that the caller asks for (own address: %s, private entries: %s)", async (scope, includeLocalOnly, counts) => {
    const ids = [person("Ida"), person("Ida B"), person("Ida C")];
    db.update(contacts).set({ metadata: JSON.stringify({ avatarEnrich: { gravatarVerifiedAt: 1_700_000_000 } }) }).where(eq(contacts.id, ids[0]!)).run();
    if (scope !== "none") createContactChannel({ contactId: ids[0]!, channelType: "email", value: "ida@example.com", scope, source: "test" });
    for (const id of ids.slice(1)) file("contact", id, "shared", "avatar");
    const merge = await invoke("merge_contacts", { primaryContactId: ids[0], secondaryContactIds: ids.slice(1), includeLocalOnly });
    expect({ moved: merge.moved.mediaAttachments, dropped: merge.dropped.mediaAttachments }).toEqual({ moved: undefined, ...counts });
    expect(db.select().from(mediaAttachments).where(eq(mediaAttachments.parentId, ids[0]!)).all()).toHaveLength(scope === "none" ? 1 : 0);
  });

  it.each(["shared", "local_only"] as const)("counts predicted addresses only for a caller who asks for private entries (company: %s)", async (scope) => {
    for (const includeLocalOnly of [false, true]) {
      resetCoreTables();
      const ids = [person("Ida"), person("Ida B"), person("Ida C")];
      candidate(ids[0]!, company("Birch", scope), "ida@example.com", "verified");
      candidate(ids[1]!, company("Acme"), "ida@example.com");
      candidate(ids[2]!, company("Cedar"), "ida@example.com", "verified");
      candidate(ids[2]!, company("Cedar"), "ida.c@example.com");
      const merge = await invoke("merge_contacts", { primaryContactId: ids[1], secondaryContactIds: [ids[0], ids[2]], includeLocalOnly });
      expect([merge.moved, merge.dropped]).toEqual(includeLocalOnly ? [{ contactEmailCandidates: 2 }, { contactEmailCandidates: 2 }] : [{}, {}]);
    }
  });

  it.each([["shared", "local_only"], ["local_only", "shared"]] as const)("ends no current job of the other kind; an agent gets the shared one, the page the one stored last (kept: %s)", async (kept, other) => {
    const ids = [person("Ida"), person("Ida B")];
    job(ids[0]!, company("Acme"), "Cook", kept);
    const later = job(ids[1]!, company("Birch"), "Baker", other);
    db.update(contactEmployments).set({ createdAt: 9_999_999_999 }).where(eq(contactEmployments.id, later)).run();
    await invoke("merge_contacts", { primaryContactId: ids[0], secondaryContactIds: [ids[1]] });
    expect(await invoke("get_contact", { contactId: ids[0] })).toMatchObject(kept === "shared" ? { company: "Acme", title: "Cook" } : { company: "Birch", title: "Baker" });
    expect(getContactById(ids[0]!)).toMatchObject({ company: "Birch", title: "Baker" });
  });

  it("doesn't count a private address that goes because of an equal one", async () => {
    const ids = [person("Ida"), person("Ida B")];
    for (const [index, id] of ids.entries()) email(id, "ida@example.com", SCOPES[index]!);
    const input = { primaryContactId: ids[0], secondaryContactIds: [ids[1]] };
    const { moved, dropped } = await invoke("merge_contacts", input);
    expect([moved, dropped]).toEqual([{}, {}]);
  });

  it("doesn't count jobs that become one when they are private", async () => {
    const [kept, other, orgId] = [person("Ida"), person("Ida B"), company("Acme")];
    for (const id of [kept, other]) for (const scope of SCOPES) job(id, orgId, "Cook", scope);
    const { dropped } = await invoke("merge_contacts", { primaryContactId: kept, secondaryContactIds: [other] });
    expect(dropped.contactEmployments).toBe(1);
  });
});

describe("merge_orgs", () => {
  /** Acme and its duplicate, which has a shared and a private row of each kind, one of them equal to a job at Acme. */
  function pair() {
    const [kept, other] = [company("Acme"), company("Acme Inc")];
    const jobs = Object.fromEntries(SCOPES.map((scope) => {
      const [ida, bo] = [person(`Ida ${scope}`), person(`Bo ${scope}`)];
      job(ida, kept, "Cook", scope);
      file("org", other, scope);
      vector("org", other, scope);
      logInteraction({ contactId: ida, orgId: other, interactionType: "call", scope });
      logOrgActivity({ orgId: other, activityType: "note", title: scope, source: "test", scope });
      upsertGraphEdge({ srcType: "org", srcId: other, dstType: "org", dstId: company(`Partner ${scope}`), edgeType: "supplies", scope });
      return [scope, { folded: job(ida, other, "Cook", scope), moved: job(bo, other, "Baker", scope) }];
    }));
    candidate(person("Cy"), other, "cy@acme.example");
    return { input: { primaryOrgId: kept, secondaryOrgIds: [other], force: true }, jobs };
  }
  const plan = (answer: Answer) => answer.plan.employments.map((row: Answer) => row.foldedId ?? row.keptId).sort();

  it.each([true, false])("counts and plans shared rows only (dry run: %s)", async (dryRun) => {
    const { input, jobs } = pair();
    const answer = await invoke("merge_orgs", { ...input, dryRun });
    expect(answer.moved).toMatchObject({ contactEmployments: 1, interactions: 1, orgActivities: 1, embeddings: 1, mediaAttachments: 1 });
    expect(answer.moved.contactEmailCandidates).toBeUndefined();
    expect(answer.dropped).toMatchObject({ contactEmployments: 1 });
    expect(plan(answer)).toEqual(Object.values(jobs.shared!).sort());
    expect(answer.redacted).toBeUndefined();
  });

  it.each([true, false])("counts and plans private rows, too, for a caller who asks for them (dry run: %s)", async (dryRun) => {
    const { input, jobs } = pair();
    const answer = await invoke("merge_orgs", { ...input, dryRun, includeLocalOnly: true });
    expect(answer.moved).toMatchObject({ contactEmployments: 2, interactions: 2, orgActivities: 2, contactEmailCandidates: 1, embeddings: 2, mediaAttachments: 2 });
    expect(answer.dropped).toMatchObject({ contactEmployments: 2 });
    expect(plan(answer)).toEqual(SCOPES.flatMap((scope) => Object.values(jobs[scope]!)).sort());
  });

  it.each(SCOPES)("counts a link that both have by its scope at the company that is kept (%s)", async (scope) => {
    const [kept, other, partner] = [company("Acme"), company("Acme Inc"), company("Partner")];
    for (const [srcId, own] of [[kept, scope], [other, "shared"]] as const) {
      upsertGraphEdge({ srcType: "org", srcId, dstType: "org", dstId: partner, edgeType: "supplies", scope: own });
    }
    const { moved, dropped } = await invoke("merge_orgs", { primaryOrgId: kept, secondaryOrgIds: [other], force: true });
    expect([moved, dropped]).toEqual(scope === "shared" ? [{}, { graphEdges: 1 }] : [{ graphEdges: 1 }, {}]);
  });
});

describe("the same job at a private company", () => {
  const jobsOf = (contactId: string) => listContactEmployments(contactId).map(({ title, scope, isCurrent }) => [title, scope, isCurrent]);

  it.each([["shared", "local_only"], ["local_only", "shared"], ["shared", "shared"]] as const)("becomes one job (%s and %s)", async (kept, other) => {
    const expected = [["Cook", kept === other ? "shared" : "local_only", true]];
    const [ids, hidden] = [[person("Ida"), person("Ida B")], company("Hidden", "local_only")];
    for (const [index, scope] of [kept, other].entries()) job(ids[index]!, hidden, "Cook", scope);
    await invoke("merge_contacts", { primaryContactId: ids[0], secondaryContactIds: [ids[1]] });
    expect(jobsOf(ids[0]!)).toEqual(expected);

    for (const [name, scope] of [["Private", "local_only"], ["Shared", "shared"]] as const) {
      const [bo, stays, goes] = [person(`Bo ${name}`), company(`${name} One`, "local_only"), company(`${name} Two`, scope)];
      job(bo, stays, "Cook", kept);
      job(bo, goes, "Cook", other);
      await invoke("merge_orgs", { primaryOrgId: stays, secondaryOrgIds: [goes], force: true });
      expect(jobsOf(bo)).toEqual(expected);
    }
  });
});
