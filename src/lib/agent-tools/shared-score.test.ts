import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { runDedupeMerge } from "@/lib/contacts/dedupe/run-merge";
import { recalcContactEnrichment } from "@/lib/db/contact-enrichment-recalc";
import { db } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact, getContactById, listContacts } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { contacts, orgs, workflowSteps } from "@/lib/db/schema";
import * as provisioning from "@/lib/rtx/cli-provisioning";
import * as sessions from "@/lib/rtx/runtime-sessions";
import * as threads from "@/lib/rtx/template-thread";
import { resetCoreTables } from "@/test/db";

type Answer = Record<string, any>;
const invoke = async (tool: string, input: object) => (await invokeAgentTool(tool, input)) as Answer;
const setContact = (id: string, values: Partial<typeof contacts.$inferInsert>) => db.update(contacts).set(values).where(eq(contacts.id, id)).run();
const channel = (contactId: string, channelType: "email" | "phone", value: string, scope: "shared" | "local_only", isVerified = false) => {
  createContactChannel({ contactId, channelType, value, scope, isVerified, source: "test" });
  recalcContactEnrichment(contactId);
};
const job = (contactId: string, orgName: string, scope: "shared" | "local_only") => {
  const orgId = createOrg({ name: orgName }).id;
  createContactEmployment({ contactId, orgId, title: "Cook", scope, source: "test" });
  recalcContactEnrichment(contactId);
  return orgId;
};
/** 10 for the full name. */
const person = (name = "Ada Lane") => createContact({ name }).id;
const stored = (id: string) => getContactById(id)!.enrichmentScore;

beforeEach(() => resetCoreTables());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the enrichment score that a tool answers with", () => {
  const PRIVATE: [string, number, (id: string) => void][] = [
    ["an address", 10, (id) => channel(id, "email", "ada@example.com", "local_only")],
    ["a verified address", 15, (id) => channel(id, "email", "ada@example.com", "local_only", true)],
    ["a phone number", 10, (id) => channel(id, "phone", "+15550100", "local_only")],
    ["a job", 10, (id) => job(id, "Acme", "local_only")],
    ["a job at a private company", 10, (id) => {
      const orgId = job(id, "Acme", "shared");
      db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
    }],
    ["an address with a picture at Gravatar", 15, (id) => {
      setContact(id, { metadata: JSON.stringify({ avatarEnrich: { gravatarVerifiedAt: 1_700_000_000 } }) });
      channel(id, "email", "ada@example.com", "local_only");
    }],
  ];

  it.each(PRIVATE)("counts %s that is private (%d) only for a caller who asks for private entries", async (_kind, points, add) => {
    const id = person();
    add(id);
    expect(stored(id)).toBe(10 + points);
    for (const [input, score] of [[{}, 10], [{ includeLocalOnly: true }, 10 + points]] as const) {
      expect((await invoke("get_contact", { contactId: id, ...input })).enrichmentScore).toBe(score);
      expect((await invoke("query_contacts", { contactId: id, ...input })).contacts[0].score).toBe(score);
      expect((await invoke("get_contact_arpp", { contactId: id, ...input })).signals.enrichmentScore).toBe(score);
      const count = async (filter: object) => (await invoke("query_contacts", { ...filter, ...input })).total;
      expect([await count({ minEnrichmentScore: 11 }), await count({ maxEnrichmentScore: 10 })]).toEqual(score > 10 ? [1, 0] : [0, 1]);
    }
  });

  it("counts shared entries beside private ones", async () => {
    const id = person();
    channel(id, "email", "ada@example.com", "shared");
    channel(id, "email", "own@example.com", "local_only", true);
    expect(stored(id)).toBe(25);
    expect((await invoke("get_contact", { contactId: id })).enrichmentScore).toBe(20);
  });

  it("counts the picture of a shared address beside a private number", async () => {
    const id = person();
    setContact(id, { metadata: JSON.stringify({ avatarEnrich: { gravatarVerifiedAt: 1_700_000_000 } }) });
    channel(id, "email", "ada@example.com", "shared");
    channel(id, "phone", "+15550100", "local_only");
    expect(stored(id)).toBe(35);
    expect((await invoke("get_contact", { contactId: id })).enrichmentScore).toBe(25);
  });

  it("is the stored one of a contact without private entries", async () => {
    const id = person();
    setContact(id, { enrichmentScore: 77 });
    expect((await invoke("get_contact", { contactId: id })).enrichmentScore).toBe(77);
    expect((await invoke("query_contacts", { minEnrichmentScore: 77 })).total).toBe(1);
  });

  it("counts shared entries in the answers of the writing tools, the duplicates and the latest contacts", async () => {
    const [id, other] = [person(), person()];
    channel(id, "phone", "+15550100", "local_only");
    setContact(other, { createdAt: 1 });
    expect((await invoke("update_contact", { contactId: id, funnelStage: "engaged" })).enrichmentScore).toBe(10);
    expect((await invoke("update_contact", { contactId: id, funnelStage: "engaged", includeLocalOnly: true })).enrichmentScore).toBe(20);
    expect((await invoke("query_analytics", {})).recentContacts[0]).toMatchObject({ id, score: 10 });

    channel(id, "email", "ada@example.com", "shared");
    channel(other, "email", "ada@example.com", "shared");
    const members = async (input: object) => ((await invoke("find_duplicate_contacts", input)).candidates[0].contacts as Answer[])
      .find((member) => member.id === id)!.enrichmentScore;
    expect(await members({})).toBe(20);
    expect(await members({ includeLocalOnly: true })).toBe(30);
  });

  it("counts shared entries before and after enrich_contact", async () => {
    const id = person();
    channel(id, "phone", "+15550100", "local_only");
    expect(await invoke("enrich_contact", { contactId: id, email: "ada@example.com" })).toMatchObject({ previousScore: 10, newScore: 20 });
    expect(await invoke("enrich_contact", { contactId: id, headline: "Baker", includeLocalOnly: true })).toMatchObject({ previousScore: 30 });
    expect(await invoke("enrich_contact", { contactId: id })).toMatchObject({ previousScore: 20, newScore: 20 });
  });

  it("counts shared entries before enrich_contact gives a name", async () => {
    const id = createContact({ name: "ada@example.com" }).id;
    channel(id, "email", "ada@example.com", "shared");
    channel(id, "phone", "+15550100", "local_only");
    const before = (await invoke("get_contact", { contactId: id })).enrichmentScore;
    expect(before).toBe(stored(id) - 10);
    expect(await invoke("enrich_contact", { contactId: id, person: { name: "Ada Lane" } })).toMatchObject({ previousScore: before });
  });

  it("counts shared entries after a merge, also in what the run records and says in its thread", async () => {
    const [kept, second, third, fourth] = [person(), person(), person(), person()];
    channel(kept, "phone", "+15550100", "local_only");
    expect((await invoke("merge_contacts", { primaryContactId: kept, secondaryContactIds: [second] })).enrichmentScore).toBe(10);
    expect((await invoke("merge_contacts", { primaryContactId: kept, secondaryContactIds: [fourth], includeLocalOnly: true })).enrichmentScore).toBe(20);

    const { id: templateId } = createTemplate({ name: "Deduplicate", templateType: "pruning", config: "{}" });
    vi.stubEnv("RTX_APP_ID", "signals-test");
    vi.spyOn(provisioning, "ensureRtxWorkspace").mockResolvedValue("signals");
    vi.spyOn(threads, "getOrCreateTemplateThread").mockResolvedValue({ threadSlug: "thread" } as never);
    const say = vi.spyOn(sessions, "appendRtxThreadMessage").mockResolvedValue(undefined as never);
    const run = await runDedupeMerge({ templateId, groups: [{ primaryContactId: kept, secondaryContactIds: [third] }] });
    expect(say.mock.calls[0]![0].message).toMatch(/ · score 10\n/);
    expect(run.groups).toMatchObject([{ ok: true, result: { enrichmentScore: 20 } }]);
    const [step] = db.select().from(workflowSteps).where(eq(workflowSteps.tool, "merge_contacts")).all();
    expect(JSON.parse(step!.output!)).toMatchObject({ primaryContactId: kept, enrichmentScore: 10 });
  });

  it("counts shared entries for a contact that was merged into another one, in every tool that answers with it", async () => {
    const [gone, kept] = [person(), person()];
    channel(gone, "phone", "+15550100", "local_only");
    channel(gone, "email", "ada@example.com", "local_only", true);
    job(gone, "Acme", "local_only");
    await invoke("merge_contacts", { primaryContactId: kept, secondaryContactIds: [gone] });
    expect(stored(gone)).toBe(45);
    for (const [input, score] of [[{}, 10], [{ includeLocalOnly: true }, 45]] as const) {
      const ask = (tool: string, more: object = {}) => invoke(tool, { contactId: gone, ...more, ...input });
      expect((await ask("get_contact")).enrichmentScore).toBe(score);
      expect((await ask("query_contacts")).contacts).toMatchObject([{ id: gone, score }]);
      expect((await ask("query_contacts", { minEnrichmentScore: 30 })).total).toBe(score > 30 ? 1 : 0);
      expect((await ask("get_contact_arpp")).signals.enrichmentScore).toBe(score);
    }
  });

  it("counts shared entries in a run that merges a contact away again", async () => {
    const [first, second, third] = [person("Ada One"), person("Ada Two"), person("Ada Three")];
    channel(first, "phone", "+15550100", "local_only");
    const { id: templateId } = createTemplate({ name: "Deduplicate", templateType: "pruning", config: "{}" });
    vi.stubEnv("RTX_APP_ID", "signals-test");
    vi.spyOn(provisioning, "ensureRtxWorkspace").mockResolvedValue("signals");
    vi.spyOn(threads, "getOrCreateTemplateThread").mockResolvedValue({ threadSlug: "thread" } as never);
    const say = vi.spyOn(sessions, "appendRtxThreadMessage").mockResolvedValue(undefined as never);
    const run = await runDedupeMerge({ templateId, groups: [
      { primaryContactId: first, secondaryContactIds: [third], isClear: false },
      { primaryContactId: second, secondaryContactIds: [first], isClear: false },
    ] });
    expect(run).toMatchObject({ merged: 2, failed: 0 });
    expect(stored(first)).toBe(20);
    expect(say.mock.calls[0]![0].message.match(/score \d+/g)).toEqual(["score 10", "score 10"]);
    const steps = db.select().from(workflowSteps).where(eq(workflowSteps.tool, "merge_contacts")).all();
    expect(steps.map((step) => JSON.parse(step.output!).enrichmentScore)).toEqual([10, 10]);
  });
});

describe("query_contacts by enrichment score", () => {
  let ids: Record<"plain" | "hidden" | "shared", string>;
  const names = async (input: object) => {
    const { total, contacts: rows } = await invoke("query_contacts", input);
    expect(total).toBeGreaterThanOrEqual(rows.length);
    return (rows as Answer[]).map((row) => Object.entries(ids).find(([, id]) => id === row.id)?.[0]);
  };

  beforeEach(() => {
    // Stored in another order than that of their IDs.
    ids = { hidden: "id-2", plain: "id-1", shared: "id-3" };
    for (const [id, firstName, lastName] of [[ids.hidden, "Bea", "Moss"], [ids.plain, "Cy", "North"], [ids.shared, "Di", "Olsen"]] as const) {
      db.insert(contacts).values({ id, name: `${firstName} ${lastName}`, firstName, lastName }).run();
      recalcContactEnrichment(id);
    }
    channel(ids.hidden, "phone", "+15550100", "local_only");
    channel(ids.hidden, "email", "bea@example.com", "local_only", true);
    channel(ids.shared, "phone", "+15550101", "shared");
  });

  it("filters by shared entries, and by all for a caller who asks for private ones", async () => {
    expect(await names({ minEnrichmentScore: 20 })).toEqual(["shared"]);
    expect((await names({ maxEnrichmentScore: 19 })).sort()).toEqual(["hidden", "plain"]);
    expect(await names({ minEnrichmentScore: 21 })).toEqual([]);
    expect(await names({ minEnrichmentScore: 21, includeLocalOnly: true })).toEqual(["hidden"]);
    expect((await names({ maxEnrichmentScore: 20, includeLocalOnly: true })).sort()).toEqual(["plain", "shared"]);
  });

  it("sorts by shared entries, equal ones by their ID", async () => {
    expect(await names({ sort: "enrichmentScore" })).toEqual(["plain", "hidden", "shared"]);
    expect(await names({ sort: "enrichmentScore", order: "desc" })).toEqual(["shared", "plain", "hidden"]);
    expect(await names({ sort: "enrichmentScore", includeLocalOnly: true })).toEqual(["plain", "shared", "hidden"]);
  });

  it("gives the owner a place by score, and each contact on one page", async () => {
    setContact(ids.shared, { isSelf: true });
    expect(await names({ sort: "enrichmentScore" })).toEqual(["plain", "hidden", "shared"]);
    const pages = [1, 2, 3, 4].map((page) => invoke("query_contacts", { sort: "enrichmentScore", page, pageSize: 1 }));
    const answers = await Promise.all(pages);
    expect(answers.map(({ total }) => total)).toEqual([3, 3, 3, 3]);
    expect(answers.map(({ contacts: rows }) => rows[0]?.id)).toEqual([ids.plain, ids.hidden, ids.shared, undefined]);
  });

  it("keeps the other filters and the order by time", async () => {
    setContact(ids.hidden, { tags: '["tea"]', createdAt: 1 });
    setContact(ids.plain, { tags: '["tea"]', createdAt: 2 });
    expect(await names({ maxEnrichmentScore: 19, tags: ["tea"] })).toEqual(["plain", "hidden"]);
    expect(await names({ maxEnrichmentScore: 19, tags: ["tea"], order: "asc" })).toEqual(["hidden", "plain"]);
  });

  it("leaves the pages of the app with the stored score", () => {
    expect(listContacts({ minEnrichmentScore: 21 }).data).toMatchObject([{ id: ids.hidden, enrichmentScore: 35 }]);
    expect(listContacts({ sort: "enrichmentScore", order: "desc" }).data[0]!.id).toBe(ids.hidden);
    expect(mergeContacts({ primaryContactId: ids.hidden, secondaryContactIds: [ids.plain] }).enrichmentScore).toBe(35);
  });
});
