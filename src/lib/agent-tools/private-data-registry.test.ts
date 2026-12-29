import { beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { db, sqlite } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { upsertContactRelationship } from "@/lib/db/queries/contact-relationship";
import { createContact } from "@/lib/db/queries/contacts";
import { createContentItem } from "@/lib/db/queries/content";
import { upsertEmbedding } from "@/lib/db/queries/embeddings";
import { upsertEvent } from "@/lib/db/queries/events";
import { createGoal, linkLaunchToGoal, setGoalNiche } from "@/lib/db/queries/goals";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createIdentity } from "@/lib/db/queries/identities";
import { logInteraction } from "@/lib/db/queries/interactions";
import { upsertLaunch } from "@/lib/db/queries/launches";
import { upsertNiche } from "@/lib/db/queries/niches";
import { logOrgActivity } from "@/lib/db/queries/org-activities";
import { upsertOrgIdentity } from "@/lib/db/queries/org-identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { upsertPersona } from "@/lib/db/queries/personas";
import { logSeenPost } from "@/lib/db/queries/seen-posts";
import { contactEmailCandidates, contacts, orgs } from "@/lib/db/schema";
import { createPublishJob } from "@/lib/db/queries/publish-jobs";
import { upsertVariant } from "@/lib/db/queries/variants";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { CONTACT_NURTURE_CONFIG_KEY } from "@/lib/workflows/contact-relationship-nurture";
import { call, inputsFor, unwrap, type ToolInput, type WalkValues } from "@/test/agent-tool-walk";
import { resetCoreTables } from "@/test/db";
import { createPrivateWritingLaunch } from "@/test/private-launch-fixture";

/**
 * Every private field holds a word of its own, and every tool is called without `includeLocalOnly`:
 * none of the words may be in an answer or an error, except those that the call itself sent. Each
 * call of a writing tool is rolled back. A new tool is in this test by itself. If its input can't be
 * built, add a value for the field below; if it reaches outside Signals or needs a run or job of its
 * own, add it to NOT_CALLED with the reason.
 */
const MARK = "sentinel";
const MODEL = "test/embed";

vi.mock("@/lib/rtx/llm", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/rtx/llm")>()),
  rtxEmbed: async () => ({ success: true, embeddings: [new Float32Array([1, 0])], qualifiedModel: "test/embed", dimensions: 2 }),
}));

// Every company has a mail server, whose name holds the company's domain: so no name server is asked,
// and a mail check that showed a private company would show its word.
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  resolveMx: async (domain: string) => [{ exchange: `mail.${domain}`, priority: 10 }],
}));

const names = (list: string) => list.trim().split(/\s+/);
const because = (reason: string, list: string) => names(list).map((name) => [name, reason] as const);
const NOT_CALLED: Record<string, string> = Object.fromEntries([
  ...because("opens a browser", "check_published_post prepare_platform_target"),
  ...because("starts an agent or a run", `start_workflow dispatch_goal_tactic dispatch_follow_on_workflow
    generate_persona generate_contact_runbook send_content_to_agent`),
  ...because("answers about a run, job or proof that must exist first", `attest_snowball_linkedin_identity
    update_snowball_candidates complete_workflow_run record_workflow_run_contacts complete_persona_job
    complete_runbook_job create_simulation_run record_simulation_results complete_simulation_run
    calibrate_simulation_run update_task approve_launch_evidence materialize_variant revoke_variant_approval`),
  ...because("works with files, or with a job that it changes", `get_voice_profile upsert_voice_profile approve_voice_profile
    upsert_personality_statements propose_personality_projection approve_personality_projection
    reject_personality_projection retry_personality_projection rollback_personality_projection
    unbind_personality_projection upload_publish_media create_publish_draft update_publish_job complete_publish
    release_platform_target set_default_platform_target set_target_representation create_content_draft
    update_content_draft`),
]);
const WRITING = new Set(names(`create_contact update_contact score_contact_fit enrich_contact upsert_contact_identity
  remove_contact_identity archive_contact merge_orgs merge_contacts upsert_goal create_task update_task upsert_persona
  create_org update_org link_contact_to_org unlink_contact_from_org infer_org_email_pattern set_org_email_pattern
  generate_org_email_candidates update_email_candidate add_org_domain_alias log_org_activity follow_org
  upsert_org_identity upsert_edge log_interaction log_seen_post upsert_niche upsert_event delete_event upsert_launch
  upsert_variant record_next_step`));
/** What a tool returns without the flag on purpose, with the place that says so. */
const DOCUMENTED: Record<string, { words: string[]; reason: string }> = {
  get_persona_evidence: {
    words: ["seen-url", "seen-post"],
    reason: "docs: seen posts of any scope, and provenance.scope makes the persona private (#593)",
  },
  get_content: { words: ["published-text"], reason: "docs: the text of a published item is public" },
  get_publish_job: { words: ["job-text"], reason: "docs: a job has the text that it is about to publish" },
};
const CALLED = Object.keys(AGENT_TOOLS).filter((name) => !(name in NOT_CALLED)).sort();
const READING_TOOLS = CALLED.filter((name) => !WRITING.has(name));

/** Filled once the rows exist. */
let values: WalkValues = { fields: {}, nodes: {} };
/** Calls that need two or more optional fields together. */
let more: Record<string, ToolInput[]> = {};

function word(field: string): string {
  return `${MARK}-${field}`;
}

async function seed() {
  resetCoreTables();
  const owner = createContact({ name: "Owner" });
  db.update(contacts).set({ isSelf: true }).where(eq(contacts.id, owner.id)).run();
  const person = createContact({ name: "Jordan Lee" });
  const identity = createIdentity({ contactId: person.id, platform: "x", platformUserId: "jordan" });
  const namesake = createContact({ name: "Jordan Lee" });
  const org = createOrg({ name: "Acme", domain: "acme.example" });
  const privateOrg = createOrg({
    name: word("org-name"), domain: `${word("org-domain")}.example`, website: `https://${word("org-website")}.example`,
    description: word("org-description"), location: word("org-location"), industry: word("org-industry"),
    tags: [word("org-tag")],
  });
  upsertOrgIdentity({ orgId: privateOrg.id, platform: "x", platformUserId: word("org-identity"), platformHandle: word("org-handle") });
  db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, privateOrg.id)).run();

  for (const contact of [person, namesake]) {
    createContactChannel({
      contactId: contact.id, channelType: "email", value: `${word("channel")}@example.com`, label: word("channel-label"),
      scope: "local_only", source: "test",
    });
  }
  createContactEmployment({ contactId: person.id, orgId: org.id, source: "test" });
  createContactEmployment({ contactId: person.id, orgId: org.id, title: word("employment-title"), scope: "local_only", source: "test" });
  createContactEmployment({ contactId: person.id, orgId: privateOrg.id, title: word("private-org-title"), source: "test" });

  db.insert(contactEmailCandidates).values({
    id: "candidate", contactId: person.id, orgId: privateOrg.id, address: `jordan@${word("candidate-domain")}.example`,
    addressNormalized: `jordan@${word("candidate-domain")}.example`, confidence: "high", source: "test",
  }).run();

  // Somebody who works at the private company and nowhere else.
  const insider = createContact({ name: "Kim Park" });
  createIdentity({ contactId: insider.id, platform: "x", platformUserId: "kim" });
  createContactEmployment({ contactId: insider.id, orgId: privateOrg.id, title: word("insider-title"), source: "test" });

  // A typed note, which is not JSON.
  upsertContactRelationship({
    contactId: person.id, stage: "close", warmth: 80, notes: `${word("relationship-note")} over dinner`,
    desiredDirection: word("relationship-direction"), context: word("relationship-context"),
  });
  upsertGraphEdge({
    srcType: "contact", srcId: owner.id, dstType: "contact", dstId: person.id, edgeType: "connected_to",
    propertiesPrivate: `${word("connection-note")} over lunch`,
  });

  const niche = upsertNiche({ name: "Tea people" });
  const privateNiche = upsertNiche({ name: word("niche-name"), description: word("niche-description"), scope: "local_only" });
  for (const nicheId of [niche.id, privateNiche.id]) {
    upsertGraphEdge({ srcType: "contact", srcId: person.id, dstType: "niche", dstId: nicheId, edgeType: "belongs_to_niche" });
  }

  const interaction = logInteraction({
    contactId: person.id, orgId: org.id, interactionType: "call", summary: word("interaction"),
    metadata: { place: word("interaction-metadata") }, occurredAt: 1_700_000_000, scope: "local_only",
  });
  logSeenPost({ contactId: person.id, url: `https://example.com/${word("seen-url")}`, excerpt: word("seen-post"), scope: "local_only" });
  logOrgActivity({
    orgId: org.id, contactId: person.id, activityType: "note", title: word("activity"), summary: word("activity-summary"),
    whyItMatters: word("activity-why"), source: "manual", scope: "local_only", dedupeKey: "same-entry",
  });
  upsertPersona({
    contactId: person.id, archetype: word("persona-archetype"), summary: word("persona-summary"), description: word("persona-description"),
    interests: [word("persona-interest")], scope: "local_only",
  });

  const message = createContentItem({
    contentType: "dm", direction: "inbound", title: word("dm-title"), body: word("dm-body"), status: "imported", contactId: person.id,
  });
  const mail = createContentItem({ contentType: "email", title: word("email-title"), body: word("email-body"), status: "imported" });
  createContentItem({ contentType: "post", direction: "inbound", body: word("inbound-body"), status: "imported" });
  const event = upsertEvent({ name: "Tea fair" }).event;
  const privateEvent = upsertEvent({ name: word("event-name"), description: word("event-description"), venue: word("event-venue"), sourceUrl: "https://example.com/dinner", scope: "local_only" }).event;
  for (const edgeType of ["organized", "sponsored"]) {
    upsertGraphEdge({ srcType: "org", srcId: privateOrg.id, dstType: "event", dstId: event.id, edgeType });
  }
  upsertGraphEdge({
    srcType: "contact", srcId: person.id, dstType: "event", dstId: event.id, edgeType: "attended",
    propertiesPrivate: JSON.stringify({ remark: word("event-remark") }),
  });
  const launch = upsertLaunch({ name: "Spring", audienceSpec: { nicheIds: [niche.id, privateNiche.id] } });
  const written = await createPrivateWritingLaunch(word);
  const privateLaunch = { id: written.launchId };
  // An item that is linked to the launch without a writing record.
  const draft = createContentItem({ contentType: "post", title: word("draft-title"), body: word("draft-text"), status: "draft" });
  const variant = upsertVariant({
    launchId: privateLaunch.id, label: word("variant-label"), body: "Hello", contentItemId: draft.id,
  });
  const items = [draft.id, written.unpublished.contentItemId, written.published.contentItemId];
  const job = createPublishJob({
    contentItemId: written.unpublished.contentItemId, payload: { text: word("job-text"), mediaAssetIds: [], platforms: ["x"], composedAt: 1 },
    platforms: ["x"],
  });
  const goal = createGoal({ name: "Grow", goalType: "audience_growth", targetValue: 5, currentValue: 0, unit: "people" });
  setGoalNiche(goal.id, privateNiche.id);
  linkLaunchToGoal(goal.id, privateLaunch.id);
  // Members: a private company, a private link, and a shared link with private properties.
  const member = { srcType: "goal", srcId: goal.id, edgeType: "partner_candidate" } as const;
  upsertGraphEdge({ ...member, dstType: "org", dstId: privateOrg.id, properties: JSON.stringify({ role: word("member-role") }) });
  upsertGraphEdge({ ...member, dstType: "contact", dstId: insider.id, properties: JSON.stringify({ status: word("member-status") }), scope: "local_only" });
  upsertGraphEdge({ ...member, dstType: "org", dstId: org.id, propertiesPrivate: JSON.stringify({ fee: word("member-fee") }) });

  const run = createWorkflowRun({
    workflowType: "agent", status: "running", config: JSON.stringify({ [CONTACT_NURTURE_CONFIG_KEY]: true, targetPlatform: "linkedin" }),
  });

  const vector = { model: MODEL, vector: new Float32Array([1, 0]), dims: 2, contentHash: "hash" };
  upsertEmbedding({ ...vector, nodeType: "content", nodeId: message.id, kind: "body", scope: "shared" });
  upsertEmbedding({ ...vector, nodeType: "content", nodeId: mail.id, kind: "body", scope: "shared" });
  for (const nodeId of items) upsertEmbedding({ ...vector, nodeType: "content", nodeId, kind: "body", scope: "shared" });
  upsertEmbedding({ ...vector, nodeType: "niche", nodeId: privateNiche.id, kind: "description", scope: "local_only" });
  upsertEmbedding({ ...vector, nodeType: "org", nodeId: privateOrg.id, kind: "profile", scope: "local_only" });

  const nodes = {
    contact: [person.id, owner.id, insider.id], org: [org.id, privateOrg.id], niche: [niche.id, privateNiche.id],
    content: [message.id, mail.id, ...items], event: [event.id, privateEvent.id], launch: [launch.id, privateLaunch.id],
    interaction: [interaction.id], goal: [goal.id], variant: [variant.id],
  };
  const fields = {
    contactId: [person.id, owner.id, insider.id],
    contactIds: [[person.id, namesake.id]],
    primaryContactId: [person.id],
    secondaryContactIds: [[namesake.id]],
    orgId: nodes.org,
    primaryOrgId: nodes.org,
    secondaryOrgIds: [[org.id], [privateOrg.id]],
    domain: ["acme.example", `${word("org-domain")}.example`],
    nicheId: nodes.niche,
    eventId: nodes.event,
    launchId: nodes.launch,
    goalId: nodes.goal,
    jobId: [job.id],
    contentItemId: nodes.content,
    candidateId: ["candidate"],
    id: [niche.id, privateNiche.id, event.id, privateEvent.id, launch.id, privateLaunch.id, goal.id],
    name: ["Jordan Lee", "Kim Park", word("niche-name"), word("org-name")],
    title: ["Cook"],
    company: [word("org-name")],
    email: [`${word("channel")}@example.com`, "new@example.com"],
    tone: ["Dry"],
    sourceUrl: ["https://example.com/dinner"],
    url: [`https://example.com/${word("seen-url")}`],
    excerpt: ["Hello"],
    dedupeKey: ["same-entry"],
    description: ["Tools"],
    pattern: ["{first}"],
    tags: [["a"]],
    platform: ["x"],
    platformUserId: ["jordan", "nobody"],
    query: ["tea"],
    reason: ["Asked for it"],
    items: [[{ contactId: person.id, fitScore: 50 }]],
  };
  values = { fields, nodes };
  const at = { srcType: "contact", srcId: person.id };
  more = {
    query_cohort_reconciliation: [niche.id, privateNiche.id].flatMap((nicheId) => [
      { nicheId, rows: [person.id, owner.id, insider.id].map((contactId) => ({ kind: "contact", contactId })) },
      { nicheId, rows: [org.id, privateOrg.id].map((orgId) => ({ kind: "org", orgId })) },
      { nicheId, rows: [{ kind: "contact", name: "Jordan Lee", email: `${word("channel")}@example.com`, company: word("org-name") }] },
      { nicheId, rows: [{ kind: "org", domain: `${word("org-domain")}.example` }, { kind: "org", name: word("org-name") }] },
    ]),
    upsert_contact_identity: [{ contactId: person.id, platform: "x", platformUserId: "jordan", headline: "Cook" }],
    remove_contact_identity: [{ contactId: person.id, identityId: identity.id }],
    create_contact: [{ name: "Jordan Lee", platform: "x", platformUserId: "jordan" }],
    upsert_persona: [{ contactId: person.id, tone: "Dry", scope: "shared" }],
    upsert_event: [{ name: "Dinner", sourceUrl: "https://example.com/dinner", scope: "shared", startsAt: 5, endsAt: 6 }],
    upsert_niche: [{ name: word("niche-name"), description: "Tools", scope: "shared" }],
    semantic_search: [{ query: "tea", nodeTypes: ["content"], kind: "body" }],
    upsert_goal: [
      { id: goal.id, currentValue: 1 },
      { id: goal.id, members: [privateOrg.id, org.id].map((id) => ({ type: "org", id, role: "Cook" })) },
      { id: goal.id, members: [{ type: "contact", id: insider.id, status: "asked", scope: "shared" }] },
      { id: goal.id, removeMembers: [...[privateOrg.id, org.id].map((id) => ({ type: "org", id })), { type: "contact", id: insider.id }] },
    ],
    get_contact: [{ contactId: person.id, runId: run.id }],
    record_next_step: [
      { runId: run.id, contactId: person.id, step: "wait", reason: "Nothing new", lookAgainWhen: "They post" },
      { runId: run.id, contactId: person.id, step: "continue_conversation", reason: "They wrote" },
      { runId: run.id, contactId: person.id, step: "wait", reason: "They called", lookAgainWhen: "They post", evidence: [{ interactionId: interaction.id }] },
    ],
    upsert_edge: [
      { ...at, dstType: "niche", dstId: privateNiche.id, edgeType: "belongs_to_niche", scope: "shared" },
      { ...at, dstType: "org", dstId: privateOrg.id, edgeType: "works_at", scope: "shared" },
      { srcType: "contact", srcId: owner.id, dstType: "contact", dstId: person.id, edgeType: "relationship", scope: "shared" },
      { srcType: "contact", srcId: person.id, dstType: "contact", dstId: owner.id, edgeType: "connected_to", weight: 1 },
    ],
  };
}

function wordsIn(text: string): string[] {
  return [...new Set(text.toLowerCase().match(new RegExp(`${MARK}-[a-z-]+`, "g")) ?? [])];
}

function callsOf(tool: string): ToolInput[] {
  return [...inputsFor(tool, values), ...(more[tool] ?? [])];
}

describe("private fields and the agent tools", () => {
  beforeAll(async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });
    await seed();
    return () => { vi.unstubAllGlobals(); };
  }, 120_000);

  it("names only registered tools", () => {
    expect([...Object.keys(NOT_CALLED), ...WRITING].filter((name) => !AGENT_TOOLS[name])).toEqual([]);
  });

  describe("a value of includeLocalOnly that is no boolean", () => {
    // These tools had the flag before #8 and refuse such a value. Every other tool counts it as left out.
    const REFUSING = `get_contact get_org_relationships get_persona list_interactions list_org_activity list_org_contacts
      query_event_members query_events query_goals query_graph query_launches query_niches query_orgs semantic_search`.split(/\s+/);
    const withFlag = Object.keys(AGENT_TOOLS).filter((name) => {
      const object = unwrap(AGENT_TOOLS[name]!.schema);
      return object instanceof z.ZodObject && "includeLocalOnly" in object.shape;
    });

    it("the list names only tools with the flag", () => {
      expect(REFUSING.filter((name) => !withFlag.includes(name))).toEqual([]);
    });

    it.each(withFlag.filter((name) => !REFUSING.includes(name)))("%s counts it as left out", (tool) => {
      const [input] = callsOf(tool);
      expect(input, `no input could be built for ${tool}: add values for its fields`).toBeDefined();
      const { schema } = AGENT_TOOLS[tool]!;
      for (const value of [null, "true", 1, {}]) {
        const parsed = schema.safeParse({ ...input, includeLocalOnly: value });
        expect(parsed.success, JSON.stringify(value)).toBe(true);
        expect(parsed.data.includeLocalOnly).toBeUndefined();
      }
      for (const value of [true, false]) {
        expect(schema.parse({ ...input, includeLocalOnly: value }).includeLocalOnly).toBe(value);
      }
    });
  });

  it.each(CALLED)("%s shows none of them without includeLocalOnly", async (tool) => {
    const inputs = callsOf(tool);
    expect(inputs.length, `no input could be built for ${tool}: add values for its fields`).toBeGreaterThan(0);
    const allowed = (DOCUMENTED[tool]?.words ?? []).map(word);
    const shown: { input: ToolInput; words: string[] }[] = [];
    let answered = 0;
    for (const input of inputs) {
      sqlite.exec("BEGIN");
      let answer: Awaited<ReturnType<typeof call>>;
      try {
        answer = await call(tool, input);
      } finally {
        sqlite.exec("ROLLBACK");
      }
      const sent = wordsIn(JSON.stringify(input));
      if (answer.ok) answered += 1;
      const words = wordsIn(answer.text).filter((found) => !allowed.includes(found) && !sent.includes(found));
      if (words.length > 0) shown.push({ input, words });
    }
    expect(shown).toEqual([]);
    expect(answered, `${tool} refused every call: add values or a call to \`more\``).toBeGreaterThan(0);
  }, 120_000);

  it("no tool that reads returns the email outcome of a run or its pages (#385)", async () => {
    sqlite.exec("BEGIN");
    try {
      const run = createWorkflowRun({
        workflowType: "enrich", status: "completed", config: "{}",
        result: JSON.stringify({ emailDiscovery: { outcome: "not_found", pages: [`https://${word("email-page")}.example`] } }),
      });
      const reads = READING_TOOLS.flatMap((tool) => callsOf(tool).map((input) => ({ tool, input })));
      reads.push({ tool: "query_workflows", input: { runId: run.id } }, { tool: "query_workflows", input: {} });
      let sawRun = false;
      for (const { tool, input } of reads) {
        const { text } = await call(tool, input);
        if (text.includes(run.id)) sawRun = true;
        expect(text, tool).not.toMatch(/emailDiscovery|sentinel-email-page/);
      }
      expect(sawRun).toBe(true);
    } finally {
      sqlite.exec("ROLLBACK");
    }
  }, 120_000);

  it("the words are really there: the same calls with includeLocalOnly show them", async () => {
    const shown = new Set<string>();
    for (const tool of READING_TOOLS) {
      const object = unwrap(AGENT_TOOLS[tool]!.schema);
      if (!(object instanceof z.ZodObject) || !("includeLocalOnly" in object.shape)) continue;
      for (const input of callsOf(tool)) {
        for (const found of wordsIn((await call(tool, { ...input, includeLocalOnly: true })).text)) shown.add(found);
      }
    }
    for (const field of [
      "relationship-note", "relationship-context", "connection-note", "channel", "employment-title", "private-org-title",
      "org-name", "org-domain", "candidate-domain", "org-description", "org-handle", "niche-name", "niche-description", "interaction",
      "activity", "persona-summary", "event-name", "event-description", "launch-name", "launch-audience", "variant-label",
      "launch-objective", "variant-intent", "variant-revision", "unpublished-text", "draft-title", "draft-text",
    ]) {
      expect([...shown]).toContain(word(field));
    }
  }, 120_000);
});
