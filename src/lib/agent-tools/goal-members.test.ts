import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { archiveContact, updateContact } from "@/lib/db/queries/contacts";
import { addGoalContacts, getGoalRow } from "@/lib/db/queries/goals";
import { contacts, goals, graphEdges, orgs, tasks, workflowRuns } from "@/lib/db/schema";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";
import { edgesTo, linkMember, listMembers, makePrivate, org, person, tender, type Ref } from "@/test/goal-members";

/** upsert_goal: adding, changing and removing the companies and people of a goal (#628, gap 1). */

let goalId: string;
beforeEach(() => {
  resetCoreTables();
  goalId = tender();
});

const save = (input: Record<string, unknown>) =>
  invokeAgentTool("upsert_goal", { id: goalId, ...input }) as Promise<Record<string, unknown>>;
const list = () => listMembers(goalId);
const all = () => listMembers(goalId, { includeLocalOnly: true });
/** An edge as the customer's agent wrote it with upsert_edge. */
const candidate = (member: Ref, properties: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  invokeAgentTool("upsert_edge", {
    srcType: "goal", srcId: goalId, dstType: member.type, dstId: member.id, edgeType: "tender_partner_candidate", properties, ...extra,
  });

describe("upsert_goal members", () => {
  it("adds companies and people, lists them by name with role and status, and counts them", async () => {
    const [birch, alder, ada] = [org("Birch"), org("Alder"), person("Ada")];
    const answer = await save({
      members: [{ ...birch, role: "lead partner", status: "invited" }, { ...alder, status: "invited" }, ada],
    });
    expect(answer.members).toEqual([
      { ...birch, created: true }, { ...alder, created: true }, { ...ada, created: true },
    ]);

    const found = await list();
    expect(found.total).toBe(3);
    expect(found.members.map(({ links: _links, ...member }) => member)).toEqual([
      { ...ada, name: "Ada", role: null, status: null, scope: "shared" },
      { ...alder, name: "Alder", role: null, status: "invited", scope: "shared" },
      { ...birch, name: "Birch", role: "lead partner", status: "invited", scope: "shared" },
    ]);
    expect(found.members[2]!.links).toEqual([
      { edgeType: "has_member", scope: "shared", properties: { role: "lead partner", status: "invited" } },
    ]);
    expect(found.counts).toEqual({
      members: 3, orgs: 2, contacts: 1,
      byRole: [{ role: null, count: 2 }, { role: "lead partner", count: 1 }],
      byStatus: [{ status: "invited", count: 2 }, { status: null, count: 1 }],
    });
  });

  it("creates a goal with its members in one call, and a repeated call changes nothing", async () => {
    const alder = org("Alder");
    const call = { name: "Second tender", goalType: "lead_generation", targetValue: 1, unit: "partners", members: [{ ...alder, status: "asked" }] };
    const first = (await invokeAgentTool("upsert_goal", call)) as { id: string };
    const again = (await invokeAgentTool("upsert_goal", call)) as { id: string; members: unknown };
    expect(again).toMatchObject({ id: first.id, created: false, members: [{ ...alder, created: false }] });
    expect(edgesTo(alder)).toHaveLength(1);
  });

  it("changes only what is sent, and null removes a value", async () => {
    const alder = org("Alder");
    await save({ members: [{ ...alder, role: "subcontractor", status: "asked" }] });
    await save({ members: [{ ...alder, status: "confirmed" }] });
    expect((await list()).members[0]).toMatchObject({ role: "subcontractor", status: "confirmed" });
    await save({ members: [{ ...alder, role: null }] });
    expect((await list()).members[0]).toMatchObject({ role: null, status: "confirmed" });
    await save({ members: [alder] });
    expect((await list()).members[0]).toMatchObject({ role: null, status: "confirmed" });
  });
});

describe("a call to upsert_goal", () => {
  it("with empty lists adds and removes nothing, and saves the rest", async () => {
    await save({ members: [org("Alder")] });
    expect(await save({ members: [], removeMembers: [], currentValue: 2 })).toMatchObject({ currentValue: 2, members: [], removedMembers: [] });
    expect((await list()).total).toBe(1);
  });

  it("changes the scope of a link that is there", async () => {
    const alder = org("Alder");
    await save({ members: [alder] });
    for (const scope of ["local_only", "shared"]) {
      await save({ members: [{ ...alder, scope }], includeLocalOnly: true });
      expect(edgesTo(alder).map((edge) => edge.scope)).toEqual([scope]);
    }
  });

  it("names a private link to a person the goal is about only with includeLocalOnly", async () => {
    const [ada, bo] = [person("Ada"), person("Bo")];
    addGoalContacts(goalId, [ada.id]);
    linkMember(goalId, bo, {}, { edgeType: "targets", scope: "local_only" });
    expect((await save({})).contactIds).toEqual([ada.id]);
    expect((await save({ includeLocalOnly: true })).contactIds).toEqual([ada.id, bo.id]);
  });
});

describe("edges that an agent wrote with upsert_edge", () => {
  it("get a new value on the oldest one, and text that can't be read stays", async () => {
    const alder = org("Alder");
    linkMember(goalId, alder, {}, { edgeType: "older" });
    linkMember(goalId, alder, {}, { edgeType: "newer" });
    await save({ members: [{ ...alder, status: "asked" }] });
    const texts = () => Object.fromEntries(edgesTo(alder).map((edge) => [edge.edgeType, edge.properties]));
    expect(texts()).toEqual({ older: JSON.stringify({ status: "asked" }), newer: "{}" });
    db.update(graphEdges).set({ properties: "{broken" }).where(eq(graphEdges.edgeType, "older")).run();
    expect((await save({ members: [{ ...alder, status: "confirmed" }] })).members).toEqual([{ ...alder, created: false, kept: ["status"] }]);
    expect(texts()).toEqual({ older: "{broken", newer: "{}" });
  });

  it("are updated in place: no second edge, and the other properties stay", async () => {
    const alder = org("Alder");
    await candidate(alder, { tier: 1, proposedRole: "local partner", status: "asked" });
    await save({ members: [{ ...alder, role: "lead partner", status: "confirmed" }] });
    expect(edgesTo(alder)).toHaveLength(1);
    expect((await list()).members[0]).toMatchObject({
      role: "lead partner", status: "confirmed", links: [{ properties: { tier: 1, proposedRole: "local partner" } }],
    });
    await save({ members: [{ ...alder, role: null }] });
    expect((await list()).members[0]).toMatchObject({ role: null, links: [{ properties: { tier: 1, status: "confirmed" } }] });
  });

  it("count once when there are two to one member, and a removed value is gone from both", async () => {
    const alder = org("Alder");
    await save({ members: [{ ...alder, status: "asked" }] });
    await candidate(alder, { role: "local partner", status: "old" });
    expect(await list()).toMatchObject({ total: 1, members: [{ role: "local partner", status: "asked" }], counts: { members: 1 } });
    await save({ members: [{ ...alder, status: null }] });
    expect((await list()).members[0]).toMatchObject({ role: "local partner", status: null });
  });
});

describe("removing members", () => {
  it("takes off every link and returns it, so that it can be put back", async () => {
    const [alder, birch] = [org("Alder"), org("Birch")];
    await save({ members: [{ ...alder, status: "asked" }, birch] });
    await candidate(alder, { tier: 1 }, { weight: 0.8, source: "shortlist-2026" });
    const answer = await save({ removeMembers: [alder, alder, { type: "org", id: "no-such-org" }] });
    expect(answer.removedMembers).toEqual([{
      ...alder,
      links: [
        { edgeType: "has_member", scope: "shared", properties: { status: "asked" }, source: "agent" },
        { edgeType: "tender_partner_candidate", scope: "shared", properties: { tier: 1 }, weight: 0.8, source: "shortlist-2026" },
      ],
    }]);
    expect(answer.notLinkedMembers).toEqual([{ type: "org", id: "no-such-org" }]);
    expect((await all()).members.map((member) => member.name)).toEqual(["Birch"]);
    expect(db.select().from(orgs).where(eq(orgs.id, alder.id)).all()).toHaveLength(1);
  });

  it("says that private properties go, too, beside the note on goals of one name", async () => {
    tender();
    const call = { name: "Win the tender", goalType: "pipeline_progression", targetValue: 3, removeMembers: [org("Alder")] };
    const { note } = (await invokeAgentTool("upsert_goal", call)) as { note: string };
    expect(note).toMatch(/2 open pipeline_progression goals.*Private properties of a removed link would be deleted with it/);
  });

  it("leaves the people the goal is about", async () => {
    const ada = person("Ada");
    await save({ contactIds: [ada.id], members: [ada] });
    await save({ removeMembers: [ada] });
    expect(edgesTo(ada).map((edge) => edge.edgeType)).toEqual(["targets"]);
  });
});

describe("a call that can't be carried out writes nothing", () => {
  const code = (input: Record<string, unknown>) => save({ currentValue: 2, ...input }).then(() => "none", (error) => error.code);

  it.each([
    ["an unknown company", () => ({ members: [{ type: "org", id: "no-such" }] }), "NOT_FOUND"],
    ["an unknown person", () => ({ members: [{ type: "contact", id: "no-such" }] }), "NOT_FOUND"],
    ["the same one twice", () => { const a = org("A"); return { members: [a, { ...a, status: "x" }] }; }, "VALIDATION_ERROR"],
    ["one added and removed", () => { const a = org("A"); return { members: [a], removeMembers: [a] }; }, "VALIDATION_ERROR"],
    ["a field that would be lost", () => ({ members: [{ ...org("A"), tier: 1 }] }), "VALIDATION_ERROR"],
  ])("%s", async (_name, build, expected) => {
    const input = { ...build() };
    expect(await code({ ...input, members: [...input.members, org("Good")] })).toBe(expected);
    expect(db.select().from(graphEdges).all()).toEqual([]);
    expect(getGoalRow(goalId)!.currentValue).toBe(0);
  });

  it("names the survivor of a merged contact or company, and refuses an archived contact", async () => {
    const [a, b, old, kept, gone] = [person("Ann Lee"), person("Ann Lee"), org("Alder"), org("Alder Ltd"), person("Bo")];
    mergeContacts({ primaryContactId: a.id, secondaryContactIds: [b.id] });
    mergeOrgs({ primaryOrgId: kept.id, secondaryOrgIds: [old.id], options: { force: true } });
    archiveContact(gone.id, "test");
    await expect(save({ members: [b] })).rejects.toMatchObject({ code: "NOT_FOUND", details: { mergedIntoContactId: a.id } });
    await expect(save({ members: [old] })).rejects.toMatchObject({ code: "NOT_FOUND", details: { mergedIntoOrgId: kept.id } });
    await expect(save({ members: [gone] })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses an archived company until it is restored, and can take it off the goal (#747)", async () => {
    const alder = org("Alder");
    const archive = (archived: boolean) => invokeAgentTool("update_org", { orgId: alder.id, archived });
    const refusal = (id: string, extra: object = {}) => save({ members: [{ type: "org", id }], ...extra }).then(
      () => "none", ({ code, message, details }) => ({ code, message: message.replace(id, "<id>"), details }),
    );
    const said = { code: "NOT_FOUND", message: "Company <id> is archived; restore it before linking it to a goal.", details: { orgId: alder.id, archived: true } };
    await archive(true);
    expect(await refusal(alder.id)).toEqual(said);
    expect(edgesTo(alder)).toEqual([]);
    await archive(false);
    expect((await save({ members: [alder] })).members).toEqual([{ ...alder, created: true }]);
    await archive(true);
    expect((await save({ removeMembers: [alder] })).removedMembers).toMatchObject([alder]);
    expect(edgesTo(alder)).toEqual([]);
    makePrivate(alder);
    expect(await refusal(alder.id)).toEqual(await refusal("no-such"));
    expect(await refusal(alder.id, { includeLocalOnly: true })).toEqual(said);
  });
});

describe("one that was merged twice", () => {
  it("is refused with the last survivor", async () => {
    const [ann, second, last] = [person("Ann Lee"), person("Ann Lee"), person("Ann Lee")];
    mergeContacts({ primaryContactId: second.id, secondaryContactIds: [ann.id] });
    mergeContacts({ primaryContactId: last.id, secondaryContactIds: [second.id] });
    for (const input of [{ members: [ann] }, { contactIds: [ann.id] }]) {
      await expect(save(input)).rejects.toMatchObject({ code: "NOT_FOUND", details: { mergedIntoContactId: last.id } });
    }
    const [alder, ltd, inc] = [org("Alder"), org("Alder Ltd"), org("Alder Inc")];
    mergeOrgs({ primaryOrgId: ltd.id, secondaryOrgIds: [alder.id], options: { force: true } });
    mergeOrgs({ primaryOrgId: inc.id, secondaryOrgIds: [ltd.id], options: { force: true } });
    await expect(save({ members: [alder] })).rejects.toMatchObject({ code: "NOT_FOUND", details: { mergedIntoOrgId: inc.id } });
  });
});

describe("private links and companies without includeLocalOnly", () => {
  it("a new value never covers a hidden one on another link", async () => {
    const alder = org("Alder");
    linkMember(goalId, alder, {}, { edgeType: "has_member", scope: "local_only" });
    linkMember(goalId, alder, { role: "lead", status: "agreed" }, { scope: "local_only" });
    const answer = await save({ members: [{ ...alder, role: "sub", status: "asked" }] });
    expect(answer.members).toEqual([{ ...alder, created: false, kept: ["role", "status"] }]);
    expect((await all()).members[0]).toMatchObject({ role: "lead", status: "agreed" });
  });

  it("a shared link to a private company can be made private", async () => {
    const secret = org("Secret");
    await candidate(secret, { status: "asked" });
    makePrivate(secret);
    expect((await save({ members: [{ ...secret, scope: "local_only" }] })).members).toEqual([{ ...secret, created: false }]);
    expect(edgesTo(secret)).toMatchObject([{ scope: "local_only", properties: JSON.stringify({ status: "asked" }) }]);
  });

  it("are in no list and no count, also when this call wrote them", async () => {
    await save({ members: [{ ...org("Alder"), status: "asked" }] });
    const before = await list();
    const [secret, hidden, bo] = [org("Secret firm"), org("Hidden firm"), person("Bo")];
    await candidate(hidden, { status: "asked" });
    makePrivate(secret);
    makePrivate(hidden);
    await save({ members: [{ ...secret, status: "asked" }, { ...bo, scope: "local_only", status: "asked" }] });

    expect(await list()).toEqual(before);
    expect(before.note).toContain("Private links and private companies are left out");

    const found = await all();
    expect(found.members.map(({ name, scope }) => [name, scope])).toEqual([
      ["Alder", "shared"], ["Bo", "local_only"], ["Hidden firm", "local_only"], ["Secret firm", "local_only"],
    ]);
    expect(found.counts).toMatchObject({ members: 4, byStatus: [{ status: "asked", count: 4 }] });
    expect(found).not.toHaveProperty("note");
  });

  it("the link to a private company is private, and stays so when shared is asked for", async () => {
    const secret = org("Secret firm");
    makePrivate(secret);
    const answer = await save({ members: [{ ...secret, scope: "shared" }], includeLocalOnly: true });
    expect(answer.members).toEqual([{ ...secret, created: true, kept: ["scope"] }]);
    expect(edgesTo(secret)[0]!.scope).toBe("local_only");
  });

  it("a private link is only filled where it is empty, and kept names what was left", async () => {
    const [full, empty] = [org("Full"), org("Empty")];
    await candidate(full, { tier: 1, status: "asked" }, { scope: "local_only" });
    await candidate(empty, {}, { scope: "local_only" });
    const answer = await save({ members: [{ ...full, status: "confirmed", scope: "shared" }, { ...empty, status: "confirmed" }] });
    expect(answer.members).toEqual([{ ...full, created: false, kept: ["status", "scope"] }, { ...empty, created: false }]);
    expect(edgesTo(full)).toMatchObject([{ scope: "local_only", properties: JSON.stringify({ tier: 1, status: "asked" }) }]);
    expect(edgesTo(empty)).toMatchObject([{ scope: "local_only", properties: JSON.stringify({ status: "confirmed" }) }]);
    expect(JSON.stringify(answer)).not.toContain("tier");
  });

  it("a private link isn't removed, and answers like one that never was", async () => {
    const [secret, ghost] = [org("Secret"), { type: "org", id: "no-such-org" } as Ref];
    await candidate(secret, { tier: 1 }, { scope: "local_only", propertiesPrivate: { fee: 9 } });
    const answer = await save({ removeMembers: [secret, ghost] });
    expect(answer).toMatchObject({ removedMembers: [], notLinkedMembers: [secret, ghost] });
    expect((await save({ removeMembers: [ghost] })).note).toBe(answer.note);
    expect(edgesTo(secret)).toHaveLength(1);

    const removed = await save({ removeMembers: [secret], includeLocalOnly: true });
    expect(removed.removedMembers).toEqual([{
      ...secret, links: [{ edgeType: "tender_partner_candidate", scope: "local_only", properties: { tier: 1 }, propertiesPrivate: { fee: 9 }, source: "agent" }],
    }]);
    expect(edgesTo(secret)).toEqual([]);
  });

  it("a shared link to a private company is private, too: it isn't changed, removed or told", async () => {
    const secret = org("Secret");
    await candidate(secret, { status: "asked" });
    makePrivate(secret);
    const answer = await save({ members: [{ ...secret, status: "confirmed" }] });
    expect(answer.members).toEqual([{ ...secret, created: false, kept: ["status"] }]);
    expect(await save({ removeMembers: [secret] })).toMatchObject({ removedMembers: [], notLinkedMembers: [secret] });
    expect(edgesTo(secret).map((edge) => edge.properties)).toEqual([JSON.stringify({ status: "asked" })]);
  });

  it("beside a private link, only the shared one is read, changed and removed", async () => {
    const alder = org("Alder");
    await candidate(alder, { role: "secret role", status: "secret status" }, { scope: "local_only" });
    await candidate(alder, {}, { edgeType: "has_member" });
    expect((await list()).members[0]).toMatchObject({ role: null, status: null, scope: "shared" });
    await save({ members: [{ ...alder, status: null }] });
    expect((await all()).members[0]).toMatchObject({ role: "secret role", status: "secret status", scope: "local_only" });
    await save({ removeMembers: [alder] });
    expect(edgesTo(alder).map((edge) => edge.scope)).toEqual(["local_only"]);
  });
});

describe("a member is not a target", () => {
  const connect = (contact: Ref) => {
    updateContact(contact.id, { relationshipGoal: "connect", relationshipGoalStatus: "in_progress" });
    return () => invokeAgentTool("log_interaction", { contactId: contact.id, interactionType: "connection_accepted" });
  };

  it("adding, changing and removing one starts, blocks and finishes nothing", async () => {
    const ada = person("Ada");
    connect(ada);
    const state = () => ({
      contacts: db.select().from(contacts).all(), runs: db.select().from(workflowRuns).all(), tasks: db.select().from(tasks).all(),
      goals: db.select().from(goals).all().map(({ updatedAt: _updatedAt, ...goal }) => goal),
    });
    const before = state();
    for (const change of [{ members: [ada] }, { members: [{ ...ada, status: "confirmed" }] }, { removeMembers: [ada] }]) {
      expect(await save(change)).toMatchObject({ status: "active", currentValue: 0, contactIds: [] });
      expect(state()).toEqual(before);
    }
  });

  it("a member who connects doesn't achieve the goal", async () => {
    const ada = person("Ada");
    await save({ members: [ada] });
    await connect(ada)();
    expect(getGoalRow(goalId)).toMatchObject({ status: "active", currentValue: 0 });
  });

  it("members don't keep the goal's one person from achieving it", async () => {
    const [ada, bo] = [person("Ada"), person("Bo")];
    await save({ contactIds: [ada.id], members: [bo, org("Alder")] });
    await connect(ada)();
    expect(getGoalRow(goalId)).toMatchObject({ status: "achieved", currentValue: 3 });
  });
});
