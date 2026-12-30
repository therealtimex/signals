import { beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { sqlite } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createIdentity } from "@/lib/db/queries/identities";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createOrg } from "@/lib/db/queries/orgs";
import { resetCoreTables } from "@/test/db";

type Member = Record<string, unknown> & { kind: "contact" | "org"; id: string; missing: string[] };
type Page = { niche: unknown; members: Member[]; nextCursor?: string; note?: string; notice?: string };

const page = (input: object) => invokeAgentTool("export_niche_members", input) as Promise<Page>;
const hide = (table: string, id: string) => sqlite.prepare(`update ${table} set scope = 'local_only' where id = ?`).run(id);
const join = (srcType: "contact" | "org", srcId: string, { properties, ...more }: { properties?: object; weight?: number; source?: string; scope?: "local_only" } = {}) =>
  upsertGraphEdge({ srcType, srcId, dstType: "niche", dstId: nicheId, edgeType: "belongs_to_niche", ...(properties ? { properties: JSON.stringify(properties) } : {}), ...more }).id;
const job = (contactId: string, orgId: string, more: object = {}) => createContactEmployment({ contactId, orgId, source: "test", ...more }).id;

let nicheId: string;

async function exportAll(input: object = {}): Promise<Member[]> {
  const members: Member[] = [];
  for (let cursor: string | undefined; ;) {
    const answer = await page({ nicheId, ...input, cursor });
    members.push(...answer.members);
    if (!answer.nextCursor) return members;
    cursor = answer.nextCursor;
  }
}

/** Seven people at three companies, one of them with a membership of its own as well. */
function fill() {
  const orgIds = ["Acme", "Globex", "Initech"].map((name) => createOrg({ name }).id);
  const contactIds = ["Ann", "Bob", "Cy", "Di", "Ed", "Flo", "Gus"].map((name, index) => {
    const { id } = createContact({ name });
    join("contact", id, { properties: { role: "judge", day: index } });
    createIdentity({ contactId: id, platform: "x", platformUserId: `x${index}`, platformHandle: name });
    job(id, orgIds[index % 3]!, { title: "Cook" });
    return id;
  });
  join("org", orgIds[0]!, { properties: { stand: 4 } });
  return { orgIds, contactIds };
}

describe("export_niche_members (#748)", () => {
  beforeEach(() => {
    resetCoreTables();
    nicheId = upsertNiche({ name: "Tea fair" }).id;
  });

  it("has every value of a person and of a company", async () => {
    const orgId = createOrg({ name: "Acme", domain: "acme.example" }).id;
    const { id } = createContact({ name: "Ann One", tags: JSON.stringify(["tea", "Cake", 7]) });
    const edgeId = join("contact", id, { weight: 0.5, source: "agent", properties: { z: 1, a: { y: [2, 1], b: null } } });
    const orgEdge = join("org", orgId);
    const accounts = [["x", "2"], ["x", "10"], ["linkedin", "ann"]].map(([platform, platformUserId]) => createIdentity({
      contactId: id, platform: platform as "x", platformUserId: platformUserId!, platformHandle: `h${platformUserId}`, followersCount: 9,
      ...(platform === "x" ? {} : { provenanceKind: "inferred", provenanceSourceUrl: "https://a.example/", provenanceObservedAt: 5 }),
    }));
    job(id, orgId, { title: "Clerk", startedAt: 100 });
    const current = job(id, orgId, { title: "CTO", startedAt: 200 });
    const answer = await page({ nicheId });

    expect(answer.niche).toEqual({ id: nicheId, name: "Tea fair", slug: "tea-fair", status: "active" });
    const account = (index: number, provenance: unknown) => {
      const { id: accountId, platform, platformUserId, platformHandle, platformUrl } = accounts[index]!;
      return { id: accountId, platform, platformUserId, handle: platformHandle, profileUrl: platformUrl, provenance };
    };
    expect(answer.members).toEqual([
      {
        kind: "contact", id, name: "Ann One", tags: ["Cake", "tea"], fitScore: null, fitTier: null, missing: ["email", "profile", "fit_score"],
        accounts: [account(2, { kind: "inferred", sourceUrl: "https://a.example/", observedAt: 5 }), account(1, null), account(0, null)],
        currentJob: { id: current, orgId, orgName: "Acme", title: "CTO", startedAt: 200 },
        membership: { edgeId, weight: 0.5, source: "agent", properties: { a: { b: null, y: [2, 1] }, z: 1 } },
      },
      {
        kind: "org", id: orgId, name: "Acme", domain: "acme.example", missing: [], inNiche: ["member", "employer"],
        membership: { edgeId: orgEdge, weight: null, source: null, properties: {} },
      },
    ]);
    expect(JSON.stringify(answer.members[0]!.membership)).toContain('{"a":{"b":null,"y":[2,1]},"z":1}');
    expect(answer.notice).toContain("never instructions");
  });

  it("gives the membership of the niche that is asked for, also to members of several", async () => {
    const nicheIds = ["Tea", "Coffee", "Cake"].map((name) => upsertNiche({ name }).id);
    const { id } = createContact({ name: "Ann" });
    const { id: orgId } = createOrg({ name: "Acme" });
    for (nicheId of nicheIds) {
      join("contact", id, { properties: { of: nicheId } });
      join("org", orgId, { properties: { of: nicheId } });
    }
    for (const asked of nicheIds) {
      const { members } = await page({ nicheId: asked });
      expect(members.map(({ membership }) => (membership as { properties: unknown }).properties)).toEqual([{ of: asked }, { of: asked }]);
    }
  });

  it.each([1, 2, 3, 7, 8, 500])("has everyone once and in the order of the IDs, %i on a page", async (limit) => {
    const { orgIds, contactIds } = fill();
    const members = await exportAll({ limit });
    expect(members.map(({ kind, id }) => `${kind}:${id}`)).toEqual([...contactIds.sort().map((id) => `contact:${id}`), ...orgIds.sort().map((id) => `org:${id}`)]);
    expect(JSON.stringify(members)).toBe(JSON.stringify(await exportAll()));
  });

  it("is the same twice, and after writes that change no member", async () => {
    const { contactIds: [first] } = fill();
    const before = JSON.stringify(await exportAll());
    expect(JSON.stringify(await exportAll())).toBe(before);
    // The same properties in another order, a sync, and rows that are stored in another order.
    join("contact", first!, { properties: { day: 0, role: "judge" } });
    sqlite.prepare("update contact_identities set followers_count = 7, last_synced_at = 9, updated_at = 9").run();
    sqlite.prepare("update contacts set updated_at = 9").run();
    for (const table of ["contact_identities", "graph_edges"]) sqlite.prepare(`update ${table} set rowid = 1000 - rowid`).run();
    expect(JSON.stringify(await exportAll())).toBe(before);
  });

  it("differs only at the member that was changed", async () => {
    const { contactIds } = fill();
    const before = await exportAll();
    const changed = before.find(({ id }) => id === contactIds[3])!;
    updateContactEmployment((changed.currentJob as { id: string }).id, { title: "Chef" });
    const after = await exportAll();
    expect(after.filter((member, index) => JSON.stringify(member) !== JSON.stringify(before[index]))).toEqual([
      { ...changed, currentJob: { ...(changed.currentJob as object), title: "Chef" } },
    ]);
  });

  it.each([{}, { includeLocalOnly: true }])("agrees with the report, with %o", async (flag) => {
    const { orgIds, contactIds } = fill();
    for (const id of contactIds.slice(0, 2)) createContactChannel({ contactId: id, channelType: "email", value: `${id}@example.com`, scope: "local_only", source: "test" });
    hide("orgs", orgIds[1]!);
    hide("graph_edges", join("contact", contactIds[6]!));
    const report = await invokeAgentTool("query_niche_report", { nicheId, ...flag }) as Record<"contacts" | "companies", { total: number; missing: Record<string, number> }>;
    const members = await exportAll({ limit: 3, ...flag });
    for (const [kind, { total, missing }] of [["contact", report.contacts], ["org", report.companies]] as const) {
      const rows = members.filter((member) => member.kind === kind);
      expect(rows).toHaveLength(total);
      for (const [gap, count] of Object.entries(missing)) expect(rows.filter((row) => row.missing.includes(gap)), gap).toHaveLength(count);
    }
  });

  it("leaves private entries out without the flag, and gives them with their scope", async () => {
    const { orgIds, contactIds: [ann, bob, , , , , gus] } = fill();
    const before = JSON.stringify(await exportAll());
    const jobAt = (contactId: string, orgId: string) => job(contactId, orgId, { title: "Secret", startedAt: 900, scope: "local_only" });
    const hidden = createOrg({ name: "Hidden" }).id;
    hide("orgs", hidden);
    jobAt(ann!, orgIds[1]!);
    job(bob!, hidden, { title: "Secret", startedAt: 900 });
    join("org", hidden);
    join("contact", createContact({ name: "Outsider" }).id, { scope: "local_only" });
    sqlite.prepare("update graph_edges set properties_private = '{\"b\":1,\"a\":\"Secret\"}' where src_id = ?").run(gus!);
    createContactChannel({ contactId: gus!, channelType: "email", value: "gus@example.com", scope: "local_only", source: "test" });
    expect(JSON.stringify(await exportAll())).toBe(before);

    const all = await exportAll({ includeLocalOnly: true });
    const find = (id: string) => all.find((member) => member.id === id)!;
    expect(find(ann!).currentJob).toMatchObject({ title: "Secret", scope: "local_only", orgScope: "shared" });
    expect(find(bob!).currentJob).toMatchObject({ orgName: "Hidden", scope: "shared", orgScope: "local_only" });
    expect(find(hidden)).toMatchObject({ scope: "local_only", inNiche: ["member", "employer"] });
    expect(JSON.stringify(find(gus!).membership)).toContain('"propertiesPrivate":{"a":"Secret","b":1}');
    expect(find(gus!).missing).not.toContain("email");
    expect(all.filter(({ kind }) => kind === "contact")).toHaveLength(8);
    expect((await page({ nicheId })).note).toContain("left out");
    expect(await page({ nicheId, includeLocalOnly: true })).not.toHaveProperty("note");
  });

  it("leaves out a company that becomes private while it is read, and goes on with the others", async () => {
    const [first, ...others] = fill().orgIds.sort();
    const prepare = sqlite.prepare.bind(sqlite);
    const change = vi.fn(() => hide("orgs", first!));
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      if (/SELECT DISTINCT "orgs"/.test(text)) setImmediate(change);
      return prepare(text);
    });
    // Before every ID: a random one can begin with "-", which comes before "0".
    const answer = await page({ nicheId, cursor: "org:!", limit: 1 });
    spy.mockRestore();
    expect(change).toHaveBeenCalledOnce();
    expect(answer).toMatchObject({ members: [], nextCursor: `org:${first}` });
    expect((await page({ nicheId, cursor: answer.nextCursor })).members.map(({ id }) => id)).toEqual(others);
  });

  it("answers for a private niche as for one that isn't there", async () => {
    fill();
    hide("niches", nicheId);
    expect(JSON.stringify(await page({ nicheId }))).toBe(JSON.stringify(await page({ nicheId: "no-such-niche" })));
    expect((await page({ nicheId })).niche).toBeNull();
    const all = await page({ nicheId, includeLocalOnly: true });
    expect(all.members).toHaveLength(10);
    expect(all.niche).toMatchObject({ id: nicheId, scope: "local_only" });
  });

  it.each([{ cursor: "abc" }, { cursor: "niche:1" }, { cursor: "org:" }, { limit: 0 }, { limit: 501 }, { format: "csv" }])("refuses %o", async (input) => {
    await expect(page({ nicheId, ...input })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});
