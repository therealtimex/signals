import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db, sqlite } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createOrg } from "@/lib/db/queries/orgs";
import { contactChannels, contactEmployments } from "@/lib/db/schema";
import type { ContactListFilterState } from "@/lib/contacts/list-filter-state";
import { resetCoreTables } from "@/test/db";

const shown = vi.hoisted(() => ({ props: undefined as unknown }));
vi.mock("./contact-list-client", () => ({
  ContactListClient: (props: unknown) => {
    shown.props = props;
    return createElement("div");
  },
}));
const { default: ContactsPage } = await import("@/app/dashboard/contacts/page");

type Props = {
  contacts: { name: string }[]; total: number; nicheName?: string; nicheOptions: { name: string }[]; filters: ContactListFilterState;
};
async function open(params: Record<string, string | string[] | undefined> = {}) {
  renderToStaticMarkup((await ContactsPage({ searchParams: Promise.resolve(params) })) as ReactElement);
  const props = shown.props as Props;
  return { ...props, names: props.contacts.map(({ name }) => name).sort() };
}
const join = (srcId: string, dstId: string) =>
  upsertGraphEdge({ srcType: "contact", srcId, dstType: "niche", dstId, edgeType: "belongs_to_niche" });

describe("filters of the Contacts page (#748)", () => {
  let fair: string;
  let quiet: string;

  beforeEach(() => {
    resetCoreTables();
    fair = upsertNiche({ name: "Tea fair" }).id;
    quiet = upsertNiche({ name: "Quiet fair" }).id;
    sqlite.prepare("update niches set scope = 'local_only' where id = ?").run(quiet);
    const person = (name: string, fitTier: "A" | "B" | null = null) => {
      const { id } = createContact({ name });
      sqlite.prepare("update contacts set fit_tier = ? where id = ?").run(fitTier, id);
      return id;
    };
    const address = (contactId: string, scope: "shared" | "local_only") =>
      db.insert(contactChannels).values({
        id: `mail-${contactId}`, contactId, channelType: "email", value: `${contactId}@example.com`, valueNormalized: `${contactId}@example.com`, scope, source: "test",
      }).run();
    const reachable = person("Reachable", "A");
    const hidden = person("Private address", "A");
    const bare = person("No address", "B");
    const outside = person("Outside", "A");
    const discreet = person("Private member");
    address(reachable, "shared");
    address(hidden, "local_only");
    for (const id of [reachable, hidden, bare]) join(id, fair);
    join(discreet, fair);
    sqlite.prepare("update graph_edges set scope = 'local_only' where src_id = ?").run(discreet);
    join(outside, quiet);
    db.insert(contactEmployments).values({
      id: "job", contactId: bare, orgId: createOrg({ name: "Leaf House" }).id, isCurrent: true, scope: "local_only", source: "test",
    }).run();
  });

  it("lists the members of a niche, and names it", async () => {
    const { names, total, nicheName, nicheOptions } = await open({ niche: fair });
    expect(names).toEqual(["No address", "Private address", "Reachable"]);
    expect({ total, nicheName }).toEqual({ total: 3, nicheName: "Tea fair" });
    expect(nicheOptions.map(({ name }) => name)).toEqual(["Tea fair"]);
  });

  it("answers for a private niche as for an unknown one", async () => {
    const { filters: _private, ...answer } = await open({ niche: quiet });
    const { filters: _unknown, ...unknown } = await open({ niche: "no-such-niche" });
    expect(answer).toEqual(unknown);
    expect(answer.total).toBe(0);
  });

  it("counts a private address and a private job as there; an agent that doesn't ask for private entries doesn't get them counted", async () => {
    expect((await open({ niche: fair, missing: "email" })).names).toEqual(["No address"]);
    expect((await open({ niche: fair, missing: "current_job" })).names).toEqual(["Private address", "Reachable"]);
    const agent = async (input: object) =>
      ((await invokeAgentTool("query_contacts", { nicheId: fair, ...input })) as { contacts: { name: string }[] }).contacts.map(({ name }) => name).sort();
    expect(await agent({ missing: ["email"] })).toEqual(["No address", "Private address"]);
    expect(await agent({ missing: ["current_job"] })).toEqual(["No address", "Private address", "Reachable"]);
  });

  it("filters by fit tier, together with the others", async () => {
    expect((await open({ fitTier: "A" })).names).toEqual(["Outside", "Private address", "Reachable"]);
    expect((await open({ fitTier: "A", niche: fair })).names).toEqual(["Private address", "Reachable"]);
    expect((await open({ fitTier: "B", niche: fair, missing: "email" })).names).toEqual(["No address"]);
  });

  it("leaves out a value that it doesn't offer, and takes the first of several", async () => {
    const { total, filters } = await open({ missing: "shoes", fitTier: "Z" });
    expect([total, filters.missing, filters.fitTier]).toEqual([5, undefined, undefined]);
    expect((await open({ niche: [fair, quiet] })).total).toBe(3);
  });
});
