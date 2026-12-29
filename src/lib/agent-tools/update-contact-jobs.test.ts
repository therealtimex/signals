import type { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { PATCH, PUT } from "@/app/api/contacts/[id]/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContactEmployment, getContactEmploymentById, listContactEmployments, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { orgs } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

type Answer = { warnings?: string[]; notStored?: unknown[]; message?: string };
const warning = (...entries: number[]) =>
  `${entries.map((entry) => `employments[${entry}]`).join(", ")} not stored: an entry needs the id of one of this contact's jobs (of a private one only with includeLocalOnly: true), or orgId or orgName`;
const NONE_DELETED = ". No job was deleted.";
const REPLACES = ". The list replaces the contact's jobs: a shared job that it doesn't name is deleted.";

let contactId: string;
let chief: string;
let advisor: string;
let foreign: string;

function job(contact: string, company: string, title: string, scope: "shared" | "local_only" = "shared") {
  const orgId = createOrg({ name: company, source: "test" }).id;
  return createContactEmployment({ contactId: contact, orgId, title, startedAt: 100, source: "test", scope }).id;
}
const jobs = () => listContactEmployments(contactId).map(({ id, title, startedAt }) => [id, title, startedAt]).sort();
const update = async (employments: object[], more: object = {}) =>
  (await invokeAgentTool("update_contact", { contactId, employments, ...more })) as Answer;
const both = () => [[chief, "Chief", 100], [advisor, "Advisor", 100]].sort();

beforeEach(() => {
  resetCoreTables();
  contactId = createContact({ name: "Ida" }).id;
  chief = job(contactId, "Acme", "Chief");
  advisor = job(contactId, "Birch", "Advisor");
  foreign = job(createContact({ name: "Bea" }).id, "Cedar", "Editor");
});

describe("the list of jobs in update_contact (#561)", () => {
  it("changes a job that it names by id alone, and keeps its company and the rest", async () => {
    const orgId = listContactEmployments(contactId).find(({ id }) => id === chief)!.orgId;
    expect(await update([{ id: chief, title: "Chair" }, { id: advisor }])).not.toHaveProperty("warnings");
    expect(jobs()).toEqual([[chief, "Chair", 100], [advisor, "Advisor", 100]].sort());
    expect(listContactEmployments(contactId).find(({ id }) => id === chief)!.orgId).toBe(orgId);
  });

  it("takes the ids that get_contact returns, and those of private jobs only for a caller who asks for them", async () => {
    const own = job(contactId, "Dune", "Founder", "local_only");
    const ids = async (flag = {}) =>
      ((await invokeAgentTool("get_contact", { contactId, ...flag })) as { employments: { id: string }[] }).employments.map(({ id }) => id).sort();
    expect(await ids()).toEqual([chief, advisor].sort());
    expect(await ids({ includeLocalOnly: true })).toEqual([chief, advisor, own].sort());
    await update((await ids()).map((id) => (id === chief ? { id, title: "Chair" } : { id })));
    expect(jobs()).toEqual([[chief, "Chair", 100], [advisor, "Advisor", 100], [own, "Founder", 100]].sort());
  });

  it("keeps a former job that it names by id alone a former one", async () => {
    updateContactEmployment(advisor, { isCurrent: false, endedAt: 200 });
    await update([{ id: chief }, { id: advisor, title: "Mentor" }]);
    expect(getContactEmploymentById(advisor)).toMatchObject({ title: "Mentor", isCurrent: false, endedAt: 200 });
  });

  it.each([["", ""], [" ", " "]])("keeps the company of a job that comes with a blank one (%j)", async (_what, orgName) => {
    await update([{ id: chief, orgName, title: "Chair" }]);
    expect(jobs()).toEqual([[chief, "Chair", 100]]);
  });

  it("adds a job when the one with the same company, title and start is named by id in another entry", async () => {
    await update([{ id: chief, title: "Chair" }, { orgName: "Acme", title: "Chief", startedAt: 100 }]);
    expect(getContactEmploymentById(chief)).toMatchObject({ title: "Chair" });
    expect(jobs().map(([, title]) => title).sort()).toEqual(["Chair", "Chief"]);
  });

  it("deletes a job that it doesn't name", async () => {
    await update([{ id: chief }]);
    expect(jobs()).toEqual([[chief, "Chief", 100]]);
  });

  it("deletes all jobs when it is empty", async () => {
    expect(await update([])).not.toHaveProperty("warnings");
    expect(jobs()).toEqual([]);
  });

  it.each<[string, () => object]>([
    ["a title only", () => ({ title: "Chair" })],
    ["an unknown id", () => ({ id: "nope", title: "Chair" })],
    ["the id of somebody else's job", () => ({ id: foreign, title: "Chair" })],
  ])("deletes nothing and says so when it has nothing but %s", async (_what, entry) => {
    const answer = await update([entry()], { funnelStage: "engaged" });
    expect(answer).toMatchObject({ funnelStage: "engaged", warnings: [`${warning(0)}${NONE_DELETED}`] });
    expect(jobs()).toEqual(both());
    expect(getContactEmploymentById(foreign)).toMatchObject({ title: "Editor" });
  });

  it("names the entries that it leaves out, beside one that it stores", async () => {
    const answer = await update([{ title: "Chair" }, { id: chief }, { id: "nope" }]);
    expect(answer.warnings).toEqual([`${warning(0, 2)}${REPLACES}`]);
    expect(jobs()).toEqual([[chief, "Chief", 100]]);
    const all = await update([{ title: "Chair" }, { id: chief }], { includeLocalOnly: true });
    expect(all.warnings).toEqual([`${warning(0)}. The list replaces the contact's jobs: a job that it doesn't name is deleted.`]);
  });

  it("says it beside a profile field that isn't stored", async () => {
    const answer = await update([{ title: "Chair" }], { headline: "New" });
    expect(answer.warnings).toEqual([
      "headline not stored: contact has no platform identity; add one with upsert_contact_identity",
      `${warning(0)}${NONE_DELETED}`,
    ]);
    expect(jobs()).toEqual(both());
  });

  it("refuses an unknown id that comes with a company", async () => {
    await expect(update([{ id: "nope", orgName: "Acme" }])).rejects.toThrow("Employment not found: nope");
    expect(jobs()).toEqual(both());
  });

  it("leaves a private job as it is, unless the call asks for private entries", async () => {
    const own = job(contactId, "Dune", "Founder", "local_only");
    const named = await update([{ id: chief }, { id: own, title: "Chair" }]);
    expect(named.warnings).toEqual([`${warning(1)}${REPLACES}`]);
    expect(jobs()).toEqual([[chief, "Chief", 100], [own, "Founder", 100]].sort());
    await update([{ id: chief }, { id: own, title: "Chair" }], { includeLocalOnly: true });
    expect(jobs()).toEqual([[chief, "Chief", 100], [own, "Chair", 100]].sort());
  });
});

describe.each([[false], [true]])("an entry without an id (beside a job of another scope: %s) (#561)", (isBeside) => {
  const at = () => getContactEmploymentById(chief)!.orgId;
  const same = { orgName: "Acme", title: "Chief", startedAt: 100 };
  const shared = () => listContactEmployments(contactId).filter(({ scope }) => scope === "shared");
  /** Sends the list, with a private job stored that is equal to `entry`, and checks that this one stays as it is. */
  const send = async (list: object[], entry: { title?: string | null; startedAt?: number | null } = same) => {
    const own = isBeside
      ? createContactEmployment({ contactId, orgId: at(), title: entry.title, startedAt: entry.startedAt, source: "test", scope: "local_only" })
      : undefined;
    expect(await update(list)).not.toHaveProperty("warnings");
    expect(own && getContactEmploymentById(own.id)).toEqual(own);
  };

  it("keeps the stored job that has the same company, title and start", async () => {
    await send([same]);
    expect(shared()).toMatchObject([{ id: chief, title: "Chief", startedAt: 100, isCurrent: true, endedAt: null }]);
  });

  it.each([
    ["no title and no start", { orgName: "Acme" }],
    ["no start", { orgName: "Acme", title: "Chief" }],
    ["an empty start", { orgName: "Acme", title: "Chief", startedAt: null }],
    ["another title", { orgName: "Acme", title: "Chair", startedAt: 100 }],
  ])("replaces the stored job when it has %s", async (_what, entry: { orgName: string; title?: string; startedAt?: number | null }) => {
    const orgId = at();
    await send([entry], entry);
    expect(shared()).toMatchObject([{ orgId, title: entry.title ?? null, startedAt: entry.startedAt ?? null, isCurrent: true }]);
    expect(shared()[0]!.id).not.toBe(chief);
  });

  it("is current unless it says otherwise, and keeps the end that it doesn't send", async () => {
    updateContactEmployment(chief, { isCurrent: false, endedAt: 200 });
    await send([{ ...same, isCurrent: false }]);
    expect(shared()).toMatchObject([{ id: chief, isCurrent: false, endedAt: 200 }]);
    await update([{ ...same, isCurrent: false, endedAt: 300 }]);
    expect(shared()).toMatchObject([{ id: chief, isCurrent: false, endedAt: 300 }]);
    await update([same]);
    expect(shared()).toMatchObject([{ id: chief, isCurrent: true, endedAt: null }]);
  });

  it("means one of two equal jobs, the one that ended as it says", async () => {
    const former = createContactEmployment({ contactId, orgId: at(), title: "Chief", startedAt: 100, isCurrent: false, endedAt: 200, source: "test" }).id;
    const ended = { ...same, isCurrent: false, endedAt: 200 };
    await send([ended, same]);
    expect(shared().map(({ id, endedAt }) => [id, endedAt]).sort()).toEqual([[chief, null], [former, 200]].sort());
    await update([ended]);
    expect(shared()).toMatchObject([{ id: former, endedAt: 200 }]);
  });

  it("means another one of two equal jobs than the entry before it", async () => {
    const second = createContactEmployment({ contactId, orgId: at(), title: "Chief", startedAt: 100, source: "test" }).id;
    await send([same, same]);
    expect(shared().map(({ id }) => id).sort()).toEqual([chief, second].sort());
  });

  it("doesn't mean a job at another company", async () => {
    await send([{ ...same, orgName: "Dune" }]);
    expect(shared()).toMatchObject([{ title: "Chief", startedAt: 100 }]);
    expect(shared()[0]!.id).not.toBe(chief);
  });

  it("adds no second job when the list has it twice", async () => {
    await send([same, { ...same, isCurrent: false, endedAt: 200 }]);
    expect(shared()).toMatchObject([{ id: chief, isCurrent: false, endedAt: 200 }]);
    await update([{ orgName: "Acme", title: "Chair" }, { orgName: "Acme", title: "Chair", isCurrent: false }]);
    expect(shared()).toMatchObject([{ title: "Chair", isCurrent: false }]);
  });

  it("means the shared job for a caller who asks for private entries, too", async () => {
    if (isBeside) createContactEmployment({ contactId, orgId: at(), title: "Chief", startedAt: 100, source: "test", scope: "local_only" });
    await update([same], { includeLocalOnly: true });
    expect(listContactEmployments(contactId)).toMatchObject([{ id: chief, scope: "shared" }]);
  });

  it("changes a job that the list has by id, too, whatever its scope, for a caller who asks for private entries", async () => {
    if (isBeside) updateContactEmployment(chief, { scope: "local_only" });
    await update([{ id: chief }, { ...same, isCurrent: false, endedAt: 200 }], { includeLocalOnly: true });
    expect(listContactEmployments(contactId)).toMatchObject([{ id: chief, isCurrent: false, endedAt: 200 }]);
  });
});

describe("an entry without an id, equal to a private job (#561)", () => {
  const same = { orgName: "Dune", title: "Founder", startedAt: 100 };
  const at = () => listContactEmployments(contactId).filter(({ title }) => title === "Founder");
  const patch = (handler: typeof PATCH) => (employments: object[]) =>
    handler({ json: async () => ({ employments }) } as unknown as NextRequest, { params: Promise.resolve({ id: contactId }) });

  it("never changes it, and is stored as a shared job, once", async () => {
    const own = getContactEmploymentById(job(contactId, "Dune", "Founder", "local_only"))!;
    const list = [{ id: chief }, { id: advisor }, { ...same, isCurrent: false, endedAt: 200 }];
    expect(await update(list)).not.toHaveProperty("warnings");
    const stored = at();
    expect(stored).toHaveLength(2);
    expect(stored.find(({ id }) => id === own.id)).toEqual(own);
    expect(stored.find(({ id }) => id !== own.id)).toMatchObject({ orgId: own.orgId, scope: "shared", isCurrent: false, endedAt: 200 });
    await update(list);
    expect(at().map(({ id }) => id)).toEqual(stored.map(({ id }) => id));
  });

  it("never changes it, and adds none, at a private company", async () => {
    const own = getContactEmploymentById(job(contactId, "Dune", "Founder", "local_only"))!;
    db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, own.orgId)).run();
    await update([{ id: chief }, { ...same, isCurrent: false }]);
    expect(at()).toEqual([own]);
    updateContactEmployment(own.id, { scope: "shared" });
    await update([{ id: chief }, { ...same, isCurrent: false }]);
    expect(at()).toMatchObject([{ id: own.id, scope: "shared", isCurrent: true }]);
  });

  it.each<[string, (list: object[]) => Promise<unknown>]>([
    ["update_contact with includeLocalOnly", (list) => update(list, { includeLocalOnly: true })],
    ["PATCH", patch(PATCH)],
    ["PUT", patch(PUT)],
  ])("%s keeps it, with its id and scope", async (_what, send) => {
    const own = job(contactId, "Dune", "Founder", "local_only");
    await send([{ ...same, isCurrent: false, endedAt: 200 }]);
    expect(listContactEmployments(contactId)).toMatchObject([{ id: own, scope: "local_only", isCurrent: false, endedAt: 200 }]);
    const shared = createContactEmployment({ contactId, orgId: at()[0]!.orgId, title: "Founder", startedAt: 100, source: "test" }).id;
    await send([same, same]);
    expect(at().map(({ id, scope }) => [id, scope]).sort()).toEqual([[own, "local_only"], [shared, "shared"]].sort());
    await send([{ ...same, isCurrent: false }]);
    expect(listContactEmployments(contactId)).toMatchObject([{ id: shared, scope: "shared", isCurrent: false }]);

    // Now the company is private.
    db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, at()[0]!.orgId)).run();
    await send([{ ...same, isCurrent: false, endedAt: 300 }]);
    expect(listContactEmployments(contactId)).toMatchObject([{ id: shared, scope: "shared", isCurrent: false, endedAt: 300 }]);
  });
});

describe.each<[string, () => string]>([
  ["a private job", () => job(contactId, "Dune", "Founder", "local_only")],
  ["a job at a private company", () => {
    const id = job(contactId, "Dune", "Founder");
    db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, getContactEmploymentById(id)!.orgId)).run();
    return id;
  }],
])("the id of %s, without a company (#561)", (_what, add) => {
  it("counts as unknown, unless the call asks for private entries", async () => {
    const own = add();
    const stored = [...both(), [own, "Founder", 100]].sort();
    expect((await update([{ id: own, title: "Chair" }])).warnings).toEqual([`${warning(0)}${NONE_DELETED}`]);
    expect(jobs()).toEqual(stored);

    const rest = [{ id: chief }, { id: advisor }];
    const named = await update([{ id: own, title: "Chair" }, ...rest]);
    expect(named.warnings).toEqual((await update([{ id: "nope", title: "Chair" }, ...rest])).warnings);
    expect(jobs()).toEqual(stored);

    expect(await update([{ id: own, title: "Chair" }, ...rest], { includeLocalOnly: true })).not.toHaveProperty("warnings");
    expect(jobs()).toEqual([...both(), [own, "Chair", 100]].sort());
  });
});

describe.each([["PATCH", PATCH], ["PUT", PUT]] as const)("the list of jobs in %s /api/contacts/[id] (#561)", (_method, handler) => {
  const send = async (employments: object[]) => {
    const response = await handler({ json: async () => ({ employments }) } as unknown as NextRequest, { params: Promise.resolve({ id: contactId }) });
    expect(response.status).toBe(200);
    return (await response.json()) as Answer;
  };

  it("changes a job that it names by id alone", async () => {
    expect(await send([{ id: chief, title: "Chair" }, { id: advisor }])).not.toHaveProperty("notStored");
    expect(jobs()).toEqual([[chief, "Chair", 100], [advisor, "Advisor", 100]].sort());
  });

  it("keeps a job that an entry without an id has with the same company, title and start", async () => {
    await send([{ orgName: "Acme", title: "Chief", startedAt: 100 }]);
    expect(jobs()).toEqual([[chief, "Chief", 100]]);
  });

  it("deletes nothing and says so when no entry can be stored", async () => {
    expect((await send([{ title: "Chair" }])).notStored).toEqual([{ field: "employments", reason: "no_company", entries: [0] }]);
    expect(jobs()).toEqual(both());
  });
});
