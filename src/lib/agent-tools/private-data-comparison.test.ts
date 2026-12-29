import { beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { db } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { upsertContactRelationship } from "@/lib/db/queries/contact-relationship";
import { createContact } from "@/lib/db/queries/contacts";
import { createContentItem } from "@/lib/db/queries/content";
import { upsertEvent } from "@/lib/db/queries/events";
import { createGoal, linkLaunchToGoal, setGoalNiche } from "@/lib/db/queries/goals";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createIdentity } from "@/lib/db/queries/identities";
import { logInteraction } from "@/lib/db/queries/interactions";
import { upsertLaunch } from "@/lib/db/queries/launches";
import { upsertNiche } from "@/lib/db/queries/niches";
import { logOrgActivity } from "@/lib/db/queries/org-activities";
import { createOrg } from "@/lib/db/queries/orgs";
import { upsertPersona } from "@/lib/db/queries/personas";
import { logSeenPost } from "@/lib/db/queries/seen-posts";
import { upsertVariant } from "@/lib/db/queries/variants";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { contacts, orgs } from "@/lib/db/schema";
import { CONTACT_NURTURE_CONFIG_KEY } from "@/lib/workflows/contact-relationship-nurture";
import { call, inputsFor, type ToolInput, type WalkValues } from "@/test/agent-tool-walk";
import { resetCoreTables } from "@/test/db";

/**
 * The answers of all reading tools stay the same, IDs, counts and candidates included, when a private
 * entry is added. A tool is a reading one when its name says so.
 */
const READING_TOOLS = Object.keys(AGENT_TOOLS)
  .filter((name) => /^(audit|export|get|list|query|find|resolve|semantic)_/.test(name))
  .sort();
const EXTRA: Record<string, ToolInput[]> = {
  query_contacts: [{ search: "secret" }, { email: "secret@example.com" }, { sort: "enrichmentScore" }, { minEnrichmentScore: 1 }, { minEnrichmentScore: 40 }, { maxEnrichmentScore: 39, sort: "createdAt" }],
  query_orgs: [{ search: "secret" }],
  query_niches: [{ search: "secret" }],
  query_events: [{ search: "secret" }],
  query_launches: [{ search: "secret" }],
  find_duplicate_contacts: [{ tiers: [2] }, { tiers: [3] }],
};
const TIMES = /"(updatedAt|computedAt|assembledAt|lastSeenAt|evidenceHash|dataFreshness|checkedAt|observedAt|revision)":("[^"]*"|\d+|null)/g;

let values: WalkValues;

async function answers(): Promise<Map<string, string>> {
  const all = new Map<string, string>();
  for (const tool of READING_TOOLS) {
    for (const input of [...inputsFor(tool, values), ...(EXTRA[tool] ?? [])]) {
      const { text } = await call(tool, input);
      all.set(`${tool} ${JSON.stringify(input)}`, text.replace(TIMES, '"$1":0').replace(/20\d\d-\d\d-\d\dT[0-9:.]+Z/g, "T"));
    }
  }
  return all;
}

function seed() {
  resetCoreTables();
  const owner = createContact({ name: "Owner" });
  db.update(contacts).set({ isSelf: true }).where(eq(contacts.id, owner.id)).run();
  const person = createContact({ name: "Jordan Lee" });
  const namesake = createContact({ name: "J Lee" });
  createIdentity({ contactId: person.id, platform: "x", platformUserId: "jordan" });
  const org = createOrg({ name: "Acme", domain: "acme.example" });
  for (const contact of [person, namesake]) {
    createContactEmployment({ contactId: contact.id, orgId: org.id, title: "Cook", source: "test" });
    createContactChannel({ contactId: contact.id, channelType: "email", value: `${contact.id}@example.com`, isPrimary: true, isVerified: true, source: "test" });
  }
  const niche = upsertNiche({ name: "Tea people" });
  const event = upsertEvent({ name: "Tea fair" }).event;
  const goal = createGoal({ name: "Grow", goalType: "audience_growth", targetValue: 5, currentValue: 0, unit: "people" });
  const launch = upsertLaunch({ name: "Spring", audienceSpec: { nicheIds: [niche.id] } });
  const post = createContentItem({ contentType: "post", title: "Hi", body: "Hello", status: "published", contactId: person.id });
  // With its ID, get_contact adds the facts for the contact's next step.
  const run = createWorkflowRun({
    workflowType: "agent", status: "running", config: JSON.stringify({ [CONTACT_NURTURE_CONFIG_KEY]: true, targetPlatform: "linkedin" }),
  });
  values = {
    nodes: {
      contact: [person.id, owner.id, namesake.id], org: [org.id], niche: [niche.id], content: [post.id],
      event: [event.id], launch: [launch.id], goal: [goal.id],
    },
    fields: {
      contactId: [person.id, owner.id, namesake.id], contactIds: [[person.id, namesake.id]], orgId: [org.id],
      domain: ["acme.example"], nicheId: [niche.id], eventId: [event.id], launchId: [launch.id], contentItemId: [post.id],
      id: [niche.id, event.id], name: ["Jordan Lee"], platform: ["x"], platformUserId: ["jordan"], query: ["tea"],
      runId: [run.id],
    },
  };
  return { owner, person, namesake, org, niche, event, goal, post };
}

const hide = (orgId: string) => db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
type Rows = ReturnType<typeof seed>;

/** One kind after the other, each on top of the ones before it. */
const ENTRIES: [string, (rows: Rows) => void][] = [
  ["a relationship with a note", ({ person }) => {
    upsertContactRelationship({ contactId: person.id, stage: "close", warmth: 90, notes: "secret", context: "secret" });
  }],
  ["a connection", ({ owner, namesake }) => {
    upsertGraphEdge({ srcType: "contact", srcId: owner.id, dstType: "contact", dstId: namesake.id, edgeType: "connected_to", scope: "local_only" });
  }],
  ["a membership", ({ person, niche }) => {
    upsertGraphEdge({ srcType: "contact", srcId: person.id, dstType: "niche", dstId: niche.id, edgeType: "belongs_to_niche", scope: "local_only" });
  }],
  ["a niche with a member and a goal", ({ person, goal }) => {
    const niche = upsertNiche({ name: "secret niche", description: "secret", scope: "local_only" });
    upsertGraphEdge({ srcType: "contact", srcId: person.id, dstType: "niche", dstId: niche.id, edgeType: "belongs_to_niche" });
    setGoalNiche(goal.id, niche.id);
  }],
  ["interactions of two people on one item", ({ person, namesake, org, post }) => {
    for (const contact of [person, namesake]) {
      logInteraction({
        contactId: contact.id, orgId: org.id, interactionType: "call", summary: "secret", contentItemId: post.id,
        scope: "local_only", isMeaningful: true, occurredAt: 1_700_000_000,
      });
    }
  }],
  ["a persona", ({ person }) => {
    upsertPersona({ contactId: person.id, archetype: "secret", summary: "secret", interests: ["secret"], scope: "local_only" });
  }],
  ["a company activity", ({ org, person }) => {
    logOrgActivity({ orgId: org.id, contactId: person.id, activityType: "note", title: "secret", source: "manual", scope: "local_only" });
  }],
  ["an event with a private role", ({ person }) => {
    const event = upsertEvent({ name: "secret event", venue: "secret", scope: "local_only" }).event;
    upsertGraphEdge({ srcType: "contact", srcId: person.id, dstType: "event", dstId: event.id, edgeType: "attended", scope: "local_only" });
  }],
  ["a launch with a variant and a goal", ({ goal }) => {
    const launch = upsertLaunch({ name: "secret launch", brief: "secret", scope: "local_only" });
    upsertVariant({ launchId: launch.id, label: "secret", body: "secret" });
    linkLaunchToGoal(goal.id, launch.id);
  }],
  ["a channel", ({ namesake }) => {
    createContactChannel({ contactId: namesake.id, channelType: "email", value: "secret@example.com", scope: "local_only", source: "test" });
    createContactChannel({
      contactId: namesake.id, channelType: "email", value: "j.lee@acme.example", isVerified: true, scope: "local_only", source: "import:test",
    });
  }],
  // Each counts for the stored enrichment score.
  ["a phone number of one, and an address and a job of somebody without any", ({ owner, namesake, org }) => {
    createContactChannel({ contactId: namesake.id, channelType: "phone", value: "+15550100", scope: "local_only", source: "test" });
    createContactChannel({ contactId: owner.id, channelType: "email", value: "owner@example.com", isVerified: true, scope: "local_only", source: "test" });
    createContactEmployment({ contactId: owner.id, orgId: org.id, title: "secret", scope: "local_only", source: "test" });
  }],
  ["a job", ({ person, org }) => {
    createContactEmployment({ contactId: person.id, orgId: org.id, title: "secret", isCurrent: false, scope: "local_only", source: "test" });
  }],
  ["companies, one of them a sponsor", ({ event }) => {
    const [org, other] = ["Secret Works", "Secret Works Inc"].map((name) => createOrg({ name }));
    hide(org!.id);
    hide(other!.id);
    upsertGraphEdge({ srcType: "org", srcId: org!.id, dstType: "event", dstId: event.id, edgeType: "sponsored" });
  }],
];

describe("answers without includeLocalOnly", () => {
  let rows: Rows;
  let before: Map<string, string>;

  beforeAll(async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });
    rows = seed();
    before = await answers();
    expect([...before.values()].filter((text) => text.includes('"nextStep":'))).toHaveLength(3);
    return () => { vi.unstubAllGlobals(); };
  }, 120_000);

  it.each(ENTRIES)("are the same after adding %s", async (_kind, add) => {
    add(rows);
    const after = await answers();
    const changed = [...after].filter(([name, text]) => before.get(name) !== text)
      .map(([name, text]) => ({ name, before: before.get(name), after: text }));
    before = after;
    expect(changed).toEqual([]);
  }, 120_000);

  it("differ after adding a shared entry", async () => {
    logInteraction({ contactId: rows.person.id, interactionType: "call", scope: "shared", occurredAt: 1_700_000_001 });
    logSeenPost({ contactId: rows.person.id, url: "https://example.com/post", excerpt: "Hello", scope: "shared" });
    const after = await answers();
    expect([...after].filter(([name, text]) => before.get(name) !== text).length).toBeGreaterThan(1);
  }, 120_000);
});
