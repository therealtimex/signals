import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db, sqlite } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { archiveContact, createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createIdentity } from "@/lib/db/queries/identities";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createOrg } from "@/lib/db/queries/orgs";
import { PLATFORMS } from "@/lib/db/platforms";
import { contactEmployments } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

const shown = vi.hoisted(() => ({ total: -1 }));
const list = () => ({ total }: { total: number }) => { shown.total = total; return null; };
vi.mock("@/app/dashboard/contacts/contact-list-client", () => ({ ContactListClient: list() }));
vi.mock("@/app/dashboard/organizations/organization-list-client", () => ({ OrganizationListClient: list() }));
const { default: NichePage } = await import("@/app/dashboard/niches/[id]/page");
const { default: ContactsPage } = await import("@/app/dashboard/contacts/page");
const { default: OrganizationsPage } = await import("@/app/dashboard/organizations/page");

const open = async (id: string) => renderToStaticMarkup((await NichePage({ params: Promise.resolve({ id }) })) as ReactElement);
/** Every count with its label, and the address behind it. */
function counts(html: string) {
  const rows = [...html.matchAll(/<(?:a|div)([^>]*?) data-count="([^"]*)"([^>]*)>.*?<span[^>]*tabular-nums[^>]*>([\d,]+)</gs)];
  return new Map(rows.map(([, before, label, after, count]) => {
    const href = `${before}${after}`.match(/href="([^"]*)"/)?.[1]?.replaceAll("&amp;", "&");
    return [label!, { count: Number(count!.replace(",", "")), href }];
  }));
}
async function totalBehind(href: string) {
  const { pathname, searchParams } = new URL(href, "http://localhost");
  const page = { "/dashboard/contacts": ContactsPage, "/dashboard/organizations": OrganizationsPage }[pathname]!;
  shown.total = -1;
  renderToStaticMarkup((await page({ searchParams: Promise.resolve(Object.fromEntries(searchParams)) })) as ReactElement);
  return shown.total;
}
const join = (srcType: "contact" | "org", srcId: string, scope: "shared" | "local_only" = "shared", source?: string) =>
  upsertGraphEdge({ srcType, srcId, dstType: "niche", dstId: fair, edgeType: "belongs_to_niche", scope, source });
const hide = (table: "orgs" | "niches", id: string) => sqlite.prepare(`update ${table} set scope = 'local_only' where id = ?`).run(id);
let fair: string;

describe("page of a niche (#748)", () => {
  beforeEach(() => {
    resetCoreTables();
    fair = upsertNiche({ name: "Tea & Cake fair" }).id;
    const orgs = ["Leaf House", "Morning Cup", "Kettle Works", "Quiet Cup"].map((name, i) => createOrg({ name, ...(i ? {} : { domain: "leaf.example" }) }).id);
    hide("orgs", orgs[3]!);
    for (const id of [orgs[0]!, orgs[1]!, orgs[3]!]) join("org", id);
    // [name, fit tier, scope of the address, company and scope of the job, scope of the membership]
    ([
      ["Ann One", "A", "shared", 0, "shared", "shared"], ["Ben Two", "A", "local_only", 2, "shared", "shared"], ["Cem Three", "B", null, 1, "local_only", "shared"],
      ["Dan Four", null, null, null, "shared", "shared"], ["Eve Five", "A", "shared", 3, "shared", "local_only"], ["Fay Six", "A", null, null, "shared", "shared"],
    ] as const).forEach(([name, tier, mail, org, jobScope, scope], i) => {
      const { id } = createContact({ name, ...(i === 0 ? { tags: JSON.stringify(["speaker"]) } : {}) });
      sqlite.prepare("update contacts set fit_tier = ?, fit_score = ? where id = ?").run(tier, tier ? 50 : null, id);
      if (mail) createContactChannel({ contactId: id, channelType: "email", value: `${i}@example.com`, scope: mail, source: "test" });
      if (org !== null) db.insert(contactEmployments).values({ id: `job-${i}`, contactId: id, orgId: orgs[org]!, isCurrent: true, scope: jobScope, source: "test" }).run();
      if (i < 2) createIdentity({ contactId: id, platform: i ? "x" : "linkedin", platformUserId: `user-${i}` });
      join("contact", id, scope, i < 2 ? "import" : undefined);
      if (name === "Fay Six") archiveContact(id, "test");
    });
  });

  it("shows the counts of the niche", async () => {
    const html = await open(fair);
    expect(html).toContain("Tea &amp; Cake fair");
    const all = Object.fromEntries([...counts(html)].map(([label, { count }]) => [label, count]));
    expect(all).toMatchObject({
      "All people": 4, "Fit: A": 2, "Fit: B": 1, "Fit: C": 0, "Missing: Email address": 2, "Missing: Current job": 1, "Missing: Account": 2,
      "Missing: Headline and bio": 4, "Missing: Fit score": 1, "Missing: Tags": 3, LinkedIn: 1, "X / Twitter": 1, "All companies": 3, "Only members": 2, "Only where a member works": 2, "Missing: Domain": 2, speaker: 1,
    });
    const text = html.replaceAll(/<[^>]+>/g, " ").replaceAll(/\s+/g, " ");
    expect(text).toContain("Source People Companies import 2 0 No source stored 2 2");
    expect(text).toContain("Accounts 0 of 2");
    expect(text).toContain("Memberships in this niche 0 of 4");
  });

  it("has the same number in the list behind each count", async () => {
    const linked = [...counts(await open(fair))].filter(([, { href }]) => href);
    expect(linked.length).toBeGreaterThan(12);
    for (const [label, { count, href }] of linked) expect([label, await totalBehind(href!)]).toEqual([label, count]);
  });

  it("links no list for a count of nobody, and none where no list exists", async () => {
    const all = counts(await open(fair));
    expect([all.get("Fit: C"), all.get("speaker")]).toEqual([{ count: 0, href: undefined }, { count: 1, href: undefined }]);
  });

  it("counts a private address as there, unlike the report for an agent without private entries", async () => {
    const { contacts } = (await invokeAgentTool("query_niche_report", { nicheId: fair })) as { contacts: { missing: Record<string, number> } };
    expect([contacts.missing.email, contacts.missing.current_job]).toEqual([3, 2]);
    const all = counts(await open(fair));
    expect([all.get("Missing: Email address")!.count, all.get("Missing: Current job")!.count]).toEqual([2, 1]);
  });

  it("counts a private job as there, but not its company", async () => {
    fair = upsertNiche({ name: "Cup fair" }).id;
    const { id } = createContact({ name: "Gus Seven" });
    const { id: orgId } = createOrg({ name: "Cup House" });
    db.insert(contactEmployments).values({ id: "job-private", contactId: id, orgId, isCurrent: true, scope: "local_only", source: "test" }).run();
    join("contact", id);
    const html = await open(fair);
    const all = counts(html);
    expect(["Missing: Current job", "All companies", "Only where a member works"].map((label) => all.get(label)!.count)).toEqual([0, 0, 0]);
    expect(html).toContain("A private job doesn’t count here.");
  });

  it("names each platform as people write it", async () => {
    fair = upsertNiche({ name: "Every platform" }).id;
    const { id } = createContact({ name: "Hal Eight" });
    for (const platform of PLATFORMS) createIdentity({ contactId: id, platform, platformUserId: `hal-${platform}` });
    join("contact", id);
    const all = counts(await open(fair));
    expect(PLATFORMS.filter((platform) => all.has(platform))).toEqual([]);
    expect(["YouTube", "TikTok", "WhatsApp", "Substack", "Bluesky", "Telegram"].filter((label) => !all.has(label))).toEqual([]);
  });

  it("has no page for a private niche, as for an unknown one", async () => {
    hide("niches", fair);
    const failure = (id: string) => open(id).then(() => "a page", (error: Error) => error.message);
    expect(await failure(fair)).toBe(await failure("no-such-niche"));
    expect(await failure(fair)).toContain("404");
  });
});
