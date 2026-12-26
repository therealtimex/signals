import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { PRIVATE_NICHE_MEMBERS_NOTE } from "@/lib/agent-tools/private-data";
import { db } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import {
  getContactRelationship,
  upsertContactRelationship,
} from "@/lib/db/queries/contact-relationship";
import { createContact } from "@/lib/db/queries/contacts";
import { createContentItem } from "@/lib/db/queries/content";
import { upsertEvent } from "@/lib/db/queries/events";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createIdentity } from "@/lib/db/queries/identities";
import { logInteraction } from "@/lib/db/queries/interactions";
import { upsertLaunch } from "@/lib/db/queries/launches";
import { upsertNiche } from "@/lib/db/queries/niches";
import { getOrgRelationshipSummary } from "@/lib/db/queries/org-relationships";
import { createOrg } from "@/lib/db/queries/orgs";
import { upsertPersona } from "@/lib/db/queries/personas";
import { createPublishJob } from "@/lib/db/queries/publish-jobs";
import { contacts, contentItems, graphEdges, launches, orgs, variants } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { createPrivateWritingLaunch } from "@/test/private-launch-fixture";
import { upsertEmbedding } from "@/lib/db/queries/embeddings";
import { upsertVariant } from "@/lib/db/queries/variants";
import { buildWritingUnits } from "@/lib/writing/content-writing";

vi.mock("@/lib/rtx/llm", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/rtx/llm")>()),
  rtxEmbed: async () => ({ success: true, embeddings: [new Float32Array([1, 0])], qualifiedModel: "test/embed", dimensions: 2 }),
}));

type Row = Record<string, unknown>;
const invoke = async (tool: string, input: Row) => (await invokeAgentTool(tool, input)) as Row;

function ownerAndSubject() {
  const owner = createContact({ name: "Owner" });
  db.update(contacts).set({ isSelf: true }).where(eq(contacts.id, owner.id)).run();
  return { owner, subject: createContact({ name: "Subject" }) };
}

describe("private data in agent tools", () => {
  beforeEach(() => resetCoreTables());

  describe("query_content", () => {
    it.each([
      ["an email", { contentType: "email", direction: null }],
      ["a direct message", { contentType: "dm", direction: "outbound" }],
      ["an inbound post", { contentType: "post", direction: "inbound" }],
    ] as const)("lists %s without its text, as get_content does", async (_label, kind) => {
      const item = createContentItem({ ...kind, title: "Quarterly talk", body: "See you at noon", status: "imported" });

      const listed = await invoke("query_content", {});
      const detail = await invoke("get_content", { contentItemId: item.id });

      expect(listed.total).toBe(1);
      expect((listed.items as Row[])[0]).toMatchObject({
        id: item.id,
        contentType: kind.contentType,
        title: null,
        body: null,
        redacted: true,
        redactionReason: "context_approval_required",
      });
      expect(detail.contentItem).toMatchObject({ title: null, body: null, redacted: true });
    });

    it("lists a public post with its text and without a redaction mark", async () => {
      createContentItem({ contentType: "post", title: "Launch day", body: "We are live", status: "published" });

      const [item] = (await invoke("query_content", {})).items as Row[];

      expect(item).toMatchObject({ title: "Launch day", body: "We are live" });
      expect(item).not.toHaveProperty("redacted");
      expect(item).not.toHaveProperty("redactionReason");
    });
  });

  describe("the items of a private launch", () => {
    const TEXT = "Quiet";
    const make = () => createPrivateWritingLaunch((field) => `${TEXT} ${field}`);
    const read = async (contentItemId: string, input: Row = {}) =>
      (await invoke("get_content", { contentItemId, ...input })) as { contentItem: Row; gtm: Row };
    const listed = async (input: Row = {}) => (await invoke("query_content", input)).items as Row[];

    it("come without title and text until they are published, and never with the intent", async () => {
      const { unpublished, published } = await make();
      const mark = { platformTarget: "x", scope: "local_only", redacted: true, redactionReason: "local_only", platformData: {} };

      const draft = await read(unpublished.contentItemId);
      expect(draft.contentItem).toMatchObject({
        ...mark, id: unpublished.contentItemId, status: "approved", title: null, body: null, writing: null,
      });
      expect(JSON.stringify(draft)).not.toContain(TEXT);

      const text = `${TEXT} published-text`;
      const live = await read(published.contentItemId);
      expect(live.contentItem).toMatchObject({
        ...mark, id: published.contentItemId, status: "published", title: null, body: text,
        writing: { platform: "x", surface: "x/post", units: { texts: [text] } },
      });
      expect(JSON.stringify(live).replaceAll(text, "")).not.toContain(TEXT);

      const items = await listed();
      expect(items).toHaveLength(2);
      for (const item of items) {
        expect(item).toMatchObject({
          title: null, body: null, platformTarget: "x", scope: "local_only", redacted: true, redactionReason: "local_only",
        });
      }
      expect(items.map((item) => item.status).sort()).toEqual(["approved", "published"]);
    });

    it("come in full with the flag", async () => {
      const { unpublished } = await make();
      const { contentItem, gtm } = await read(unpublished.contentItemId, { includeLocalOnly: true });
      expect(contentItem).toMatchObject({ title: `x/post · ${TEXT} variant-label`, body: `${TEXT} unpublished-text` });
      expect(contentItem).not.toHaveProperty("redacted");
      expect(JSON.stringify([contentItem.writing, gtm])).toContain(`${TEXT} variant-intent`);
      const item = (await listed({ includeLocalOnly: true })).find(({ id }) => id === unpublished.contentItemId);
      expect(item).toMatchObject({ title: `x/post · ${TEXT} variant-label`, body: `${TEXT} unpublished-text` });
      expect(item).not.toHaveProperty("scope");
    });

    it("follow a launch that is shared later", async () => {
      const { launchId, unpublished } = await make();
      db.update(launches).set({ scope: "shared" }).where(eq(launches.id, launchId)).run();
      expect((await read(unpublished.contentItemId)).contentItem).toMatchObject({ body: `${TEXT} unpublished-text` });
    });

    /** What the reading tools say about one item. */
    const readEverywhere = async (contentItemId: string, input: Row = {}) => {
      upsertEmbedding({
        nodeType: "content", nodeId: contentItemId, kind: "body", scope: "shared",
        model: "test/embed", vector: new Float32Array([1, 0]), dims: 2, contentHash: "hash",
      });
      const found = await invoke("semantic_search", { query: "tea", nodeTypes: ["content"], kind: "body", ...input });
      return {
        get_content: (await read(contentItemId, input)).contentItem,
        query_content: (await listed(input)).find(({ id }) => id === contentItemId)!,
        semantic_search: (found.results as Row[]).find(({ nodeId }) => nodeId === contentItemId)!,
      };
    };

    it.each(["launchId", "variantId"])("include a draft that names only the %s as its origin", async (key) => {
      const launch = upsertLaunch({ name: TEXT, scope: "local_only" });
      const variant = upsertVariant({ launchId: launch.id, label: TEXT, body: TEXT });
      const { contentItemId } = await invoke("create_content_draft", {
        idempotencyKey: "one", platform: "x", contentType: "post", title: `${TEXT} title`, body: `${TEXT} draft`,
        origin: { [key]: key === "launchId" ? launch.id : variant.id },
      });
      const answers = await readEverywhere(contentItemId as string);
      expect(JSON.stringify(answers)).not.toContain(TEXT);
      for (const answer of Object.values(answers)) expect(answer).toMatchObject({ scope: "local_only", redacted: true });
      expect(await readEverywhere(contentItemId as string, { includeLocalOnly: true })).toMatchObject({
        get_content: { title: `${TEXT} title`, body: `${TEXT} draft` }, query_content: { title: `${TEXT} title` },
        semantic_search: { label: `${TEXT} title` },
      });
    });

    type Origin = { launchId: string; variantId: string };
    const link = (edgeType: string) => ({ variantId }: Origin, itemId: string) => {
      upsertGraphEdge({ srcType: "variant", srcId: variantId, dstType: "content", dstId: itemId, edgeType });
    };
    const record = (fields: (origin: Origin) => Row) => (origin: Origin, itemId: string) => {
      const writing = { schemaVersion: 1, capability: { publish: "draft_only" }, units: buildWritingUnits([TEXT]), ...fields(origin) };
      db.update(contentItems).set({ platformData: JSON.stringify({ writing }) }).where(eq(contentItems.id, itemId)).run();
    };
    // Every way in which an item can point at the launch or variant that it was made from.
    it.each<[string, (origin: Origin, itemId: string) => void]>([
      ["the variant's column", ({ variantId }, itemId) => {
        db.update(variants).set({ contentItemId: itemId }).where(eq(variants.id, variantId)).run();
      }],
      ["the edge materialized_as", link("materialized_as")],
      ["the edge published_as", link("published_as")],
      ["writing.launchId", record(({ launchId }) => ({ launchId }))],
      ["writing.origin.launchId", record(({ launchId }) => ({ origin: { launchId } }))],
      ["writing.variantId", record(({ variantId }) => ({ variantId }))],
      ["writing.origin.variantId", record(({ variantId }) => ({ origin: { variantId } }))],
    ])("are found by %s", async (_way, point) => {
      for (const scope of ["local_only", "shared"] as const) {
        const launch = upsertLaunch({ name: "Spring", scope });
        const variant = upsertVariant({ launchId: launch.id, label: "One", body: "Hello" });
        const item = createContentItem({ contentType: "post", title: TEXT, body: TEXT, status: "draft" });
        point({ launchId: launch.id, variantId: variant.id }, item.id);
        const { get_content, query_content, semantic_search } = await readEverywhere(item.id);
        const text = scope === "shared" ? TEXT : null;
        expect(get_content).toMatchObject({ title: text, body: text });
        expect(query_content).toMatchObject({ title: text, body: text });
        expect(semantic_search).toMatchObject({ label: text });
      }
    });

    it("follow the private launch when their record names a shared one, too", async () => {
      const [open, hidden] = (["shared", "local_only"] as const).map((scope) => upsertLaunch({ name: "Spring", scope }));
      const item = createContentItem({ contentType: "post", title: TEXT, body: TEXT, status: "draft" });
      record(() => ({ launchId: open!.id, origin: { launchId: hidden!.id } }))({ launchId: "", variantId: "" }, item.id);
      expect((await read(item.id)).contentItem).toMatchObject({ title: null, body: null });
    });

    it("don't include an item that a private variant only used as a source", async () => {
      const launch = upsertLaunch({ name: "Spring", scope: "local_only" });
      const variant = upsertVariant({ launchId: launch.id, label: "One", body: "Hello" });
      const item = createContentItem({ contentType: "post", title: TEXT, body: TEXT, status: "draft" });
      link("sourced_from")({ launchId: launch.id, variantId: variant.id }, item.id);
      expect((await read(item.id)).contentItem).toMatchObject({ title: TEXT, body: TEXT });
    });

    it("get_publish_job has the text to publish and leaves the title out", async () => {
      const { unpublished } = await make();
      const { id: jobId } = createPublishJob({
        contentItemId: unpublished.contentItemId, platforms: ["x"],
        payload: { text: "To publish", mediaAssetIds: [], platforms: ["x"], composedAt: 1 },
      });
      expect(await invoke("get_publish_job", { jobId })).toMatchObject({
        contentItem: { title: null, status: "approved", scope: "local_only", redacted: true }, payload: { text: "To publish" },
      });
      expect(await invoke("get_publish_job", { jobId, includeLocalOnly: true }))
        .toMatchObject({ contentItem: { title: `x/post · ${TEXT} variant-label` } });
    });

    it("come without title and unpublished text as the source of a shared launch", async () => {
      const { unpublished, published } = await make();
      const sources = [unpublished, published].map(({ contentItemId }, index) => ({
        id: `src_shared${index}`, kind: "content_item", contentItemId, title: `${TEXT} variant-label`,
        contentType: "post", direction: "outbound", sensitivity: { level: "public", reason: "public_default" },
      }));
      const launch = upsertLaunch({ name: "Spring", metadata: { writing: { schemaVersion: 1, sources } } });
      const context = async (input: Row = {}) =>
        (await invoke("get_writing_context", { launchId: launch.id, ...input })).sources as Row[];
      const views = await context();
      expect(views).toMatchObject([{ body: null, itemRedacted: true }, { body: `${TEXT} published-text`, itemRedacted: true }]);
      expect(JSON.stringify(views)).not.toContain("variant-label");
      expect(await context({ includeLocalOnly: true }))
        .toMatchObject([{ title: `${TEXT} variant-label`, body: `${TEXT} unpublished-text` }, {}]);
    });
  });

  it("query_graph leaves out a private company as organizer of an event", async () => {
    const org = createOrg({ name: "Quiet Works" });
    db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, org.id)).run();
    const event = upsertEvent({ name: "Tea fair" }).event;
    for (const edgeType of ["organized", "sponsored"]) {
      upsertGraphEdge({ srcType: "org", srcId: org.id, dstType: "event", dstId: event.id, edgeType });
    }
    const node = { nodeType: "event", nodeId: event.id };
    expect(await invoke("query_graph", node)).toMatchObject({ edgeCount: 0, edges: [] });
    expect(await invoke("query_graph", { ...node, includeLocalOnly: true })).toMatchObject({ edgeCount: 2 });
  });

  describe("query_graph with includeLocalOnly", () => {
    async function readNote(notes: string) {
      const { owner, subject } = ownerAndSubject();
      upsertContactRelationship({ contactId: subject.id, notes });
      const result = await invoke("query_graph", {
        nodeType: "contact", nodeId: owner.id, edgeTypes: ["relationship"], includeLocalOnly: true,
      });
      return (result.edges as Row[])[0];
    }

    it.each(["Met at the fair", "42", "null", '"quoted"', "[1, 2]", "{not json"])(
      "returns the typed note %s as private_notes",
      async (notes) => {
        expect(await readNote(notes)).toMatchObject({ propertiesPrivate: { private_notes: notes } });
      },
    );

    it("returns an object written by a tool as it was written", async () => {
      const { owner, subject } = ownerAndSubject();
      await invoke("upsert_edge", {
        srcType: "contact", srcId: owner.id, dstType: "contact", dstId: subject.id,
        edgeType: "relationship", propertiesPrivate: { private_notes: "Likes tea", rank: 2 },
      });
      const result = await invoke("query_graph", { nodeType: "contact", nodeId: owner.id, includeLocalOnly: true });
      expect((result.edges as Row[])[0]).toMatchObject({
        propertiesPrivate: { private_notes: "Likes tea", rank: 2 },
      });
    });

    it("answers for an edge whose stored properties are not JSON", async () => {
      const { owner, subject } = ownerAndSubject();
      upsertGraphEdge({
        srcType: "contact", srcId: owner.id, dstType: "contact", dstId: subject.id,
        edgeType: "follows", properties: "plain words",
      });
      const result = await invoke("query_graph", { nodeType: "contact", nodeId: owner.id });
      expect((result.edges as Row[])[0]).toMatchObject({ properties: {} });
    });
  });

  describe("errors of a tool", () => {
    async function errorOf(fail: () => unknown) {
      const execute = vi.spyOn(AGENT_TOOLS.query_analytics!, "execute").mockImplementation(async () => fail());
      try {
        return await invokeAgentTool("query_analytics", {}).then(
          () => { throw new Error("the tool answered"); },
          (error: { code: string; message: string; details?: unknown }) => ({
            code: error.code, message: error.message, details: error.details,
            sent: JSON.stringify([error.message, error.details]),
          }),
        );
      } finally {
        execute.mockRestore();
      }
    }

    it("names a JSON fault without the text", async () => {
      const error = await errorOf(() => JSON.parse("Dinner with Kim"));
      expect(error.code).toBe("EXECUTION_ERROR");
      expect(error.message).toContain("query_analytics");
      expect(error.message).toContain("JSON");
      expect(error.sent).not.toContain("Dinner");
    });

    it("names the field and what was expected, without the value", async () => {
      const schema = z.object({
        tone: z.enum(["warm", "formal"]),
        kind: z.literal("note"),
        size: z.number(),
        nested: z.object({ a: z.string() }).strict(),
      });
      const error = await errorOf(() =>
        schema.parse({ tone: "Dinner", kind: "Dinner", size: "Dinner", nested: { a: "x", Dinner: 1 } }));
      expect(error.code).toBe("EXECUTION_ERROR");
      for (const words of ["tone", "'warm' | 'formal'", "kind", "\"note\"", "size", "number", "nested"]) {
        expect(error.message).toContain(words);
      }
      expect(error.sent).not.toContain("Dinner");
    });

    it("names an address fault without the address", async () => {
      const error = await errorOf(() => new URL("Dinner with Kim"));
      expect(error.code).toBe("EXECUTION_ERROR");
      expect(error.message).toContain("web address");
      expect(error.sent).not.toContain("Dinner");
    });

    it("names a private event by its id when a page belongs to it", async () => {
      const sourceUrl = "https://example.com/fair";
      const hidden = upsertEvent({ name: "Dinner with Kim", sourceUrl, scope: "local_only" }).event;
      const other = upsertEvent({ name: "Tea fair" }).event;
      const error = await invokeAgentTool("upsert_event", { id: other.id, sourceUrl }).catch((caught: Error) => caught) as Error;
      expect(error).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(error.message).toContain(hidden.id);
      expect(error.message).not.toContain("Dinner");
    });

    it("keeps the words of every other error", async () => {
      const error = await errorOf(() => { throw new Error("Niche not found: n1"); });
      expect(error).toMatchObject({ code: "EXECUTION_ERROR", message: "Niche not found: n1" });
    });
  });

  describe("upsert_edge on a private relationship", () => {
    it("fills what is empty, keeps the edge private and says so", async () => {
      const { owner, subject } = ownerAndSubject();
      upsertContactRelationship({ contactId: subject.id, notes: "Met at the fair" });

      const result = await invoke("upsert_edge", {
        srcType: "contact", srcId: owner.id, dstType: "contact", dstId: subject.id,
        edgeType: "relationship", weight: 60, scope: "shared",
      });

      expect(result).toMatchObject({ scope: "local_only", kept: ["scope"] });
      expect(result.message).toContain("private");
      expect(db.select().from(graphEdges).get())
        .toMatchObject({ scope: "local_only", weight: 60, propertiesPrivate: "Met at the fair" });
      expect(await invoke("query_graph", { nodeType: "contact", nodeId: owner.id })).toMatchObject({ edgeCount: 0 });
    });

    it("keeps the relationship private when it is written from the other end, too", async () => {
      const { owner, subject } = ownerAndSubject();
      upsertContactRelationship({ contactId: subject.id, stage: "close", notes: "Met at the fair" });
      const result = await invoke("upsert_edge", {
        srcType: "contact", srcId: subject.id, dstType: "contact", dstId: owner.id,
        edgeType: "relationship", weight: 60, scope: "shared",
      });
      expect(result).toMatchObject({ scope: "local_only", kept: ["scope"] });
      expect(await invoke("query_graph", { nodeType: "contact", nodeId: owner.id })).toMatchObject({ edgeCount: 0 });
    });

    it("stores a new relationship with the scope it is given", async () => {
      const { owner, subject } = ownerAndSubject();
      const result = await invoke("upsert_edge", {
        srcType: "contact", srcId: owner.id, dstType: "contact", dstId: subject.id, edgeType: "relationship", scope: "shared",
      });
      expect(result).toMatchObject({ scope: "shared" });
      expect(result).not.toHaveProperty("kept");
    });

    it("says nothing about the scope when it was not asked to change it", async () => {
      const { owner, subject } = ownerAndSubject();
      upsertContactRelationship({ contactId: subject.id, stage: "close" });
      const result = await invoke("upsert_edge", {
        srcType: "contact", srcId: owner.id, dstType: "contact", dstId: subject.id,
        edgeType: "relationship", weight: 60,
      });
      expect(result).toMatchObject({ scope: "local_only", message: "Graph edge upserted." });
      expect(result).not.toHaveProperty("kept");
    });

    it("leaves the scope of other shared edges to the caller", async () => {
      const { subject } = ownerAndSubject();
      const event = upsertEvent({ name: "Tea fair" }).event;
      const edge = { srcType: "contact", srcId: subject.id, dstType: "event", dstId: event.id, edgeType: "attended" };
      await invoke("upsert_edge", edge);
      const result = await invoke("upsert_edge", { ...edge, scope: "local_only" });
      expect(result).toMatchObject({ scope: "local_only" });
      expect(result).not.toHaveProperty("kept");
    });
  });

  describe("companies", () => {
    it("get_org_relationships counts private rows only with the flag", async () => {
      const org = createOrg({ name: "Acme" });
      const person = createContact({ name: "Subject" });
      createContactEmployment({ contactId: person.id, orgId: org.id, source: "test" });
      createContactChannel({
        contactId: person.id, channelType: "email", value: "p@example.com", scope: "local_only", source: "test",
      });
      upsertPersona({ contactId: person.id, summary: "Quiet", scope: "local_only" });

      expect(await invoke("get_org_relationships", { orgId: org.id }))
        .toMatchObject({ coverage: { withEmail: 0, withPersona: 0 } });
      expect(await invoke("get_org_relationships", { orgId: org.id, includeLocalOnly: true }))
        .toMatchObject({ coverage: { withEmail: 1, withPersona: 1 } });
      // What the company page shows.
      expect(getOrgRelationshipSummary(org.id)).toMatchObject({ coverage: { withEmail: 1, withPersona: 1 } });
    });

    it("get_org_relationships reads the last interaction of a company without people by the flag", async () => {
      const org = createOrg({ name: "Acme" });
      const person = createContact({ name: "Subject" });
      logInteraction({ contactId: person.id, orgId: org.id, interactionType: "call", occurredAt: 1_700_000_000, scope: "local_only" });

      expect(await invoke("get_org_relationships", { orgId: org.id })).toMatchObject({ lastInteractionAt: null });
      expect(await invoke("get_org_relationships", { orgId: org.id, includeLocalOnly: true }))
        .toMatchObject({ lastInteractionAt: 1_700_000_000 });
    });

    it("a private company answers with its id alone, and in full with the flag", async () => {
      const org = createOrg({ name: "Acme", domain: "acme.example" });
      db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, org.id)).run();
      const redacted = {
        id: org.id, scope: "local_only", redacted: true, redactionReason: "local_only",
        message: expect.stringContaining("is in Signals already"),
      };

      expect(await invoke("get_org", { orgId: org.id })).toEqual(redacted);
      expect(await invoke("get_org", { domain: "acme.example" })).toEqual(redacted);
      expect(await invoke("get_org_aroo", { orgId: org.id })).toEqual(redacted);
      expect(await invoke("get_org_relationships", { orgId: org.id })).toEqual(redacted);
      expect(await invoke("get_org", { orgId: org.id, includeLocalOnly: true })).toMatchObject({ name: "Acme" });
      expect(JSON.stringify(await invoke("get_org_aroo", { orgId: org.id, includeLocalOnly: true }))).toContain("Acme");
    });
  });

  describe("query_contacts with a niche", () => {
    it("matches and counts shared memberships, and always says that private ones are left out", async () => {
      const niche = upsertNiche({ name: "Tea people" });
      const open = createContact({ name: "Open Member" });
      const hidden = createContact({ name: "Hidden Member" });
      const member = { srcType: "contact", dstType: "niche", dstId: niche.id, edgeType: "belongs_to_niche" } as const;
      upsertGraphEdge({ ...member, srcId: open.id, scope: "shared" });

      const before = await invoke("query_contacts", { nicheId: niche.id });
      upsertGraphEdge({ ...member, srcId: hidden.id, scope: "local_only" });
      const after = await invoke("query_contacts", { nicheId: niche.id });

      expect(after).toMatchObject({ total: 1, contacts: [{ id: open.id }], note: PRIVATE_NICHE_MEMBERS_NOTE });
      expect(after).toEqual(before);
      const all = await invoke("query_contacts", { nicheId: niche.id, includeLocalOnly: true });
      expect(all.total).toBe(2);
      expect(all).not.toHaveProperty("note");
      expect(await invoke("query_contacts", {})).not.toHaveProperty("note");
    });
  });

  describe("a private niche", () => {
    function membership() {
      const niche = upsertNiche({ name: "Old friends", scope: "local_only" });
      const person = createContact({ name: "Subject" });
      const edge = { srcType: "contact", srcId: person.id, dstType: "niche", dstId: niche.id, edgeType: "belongs_to_niche" };
      return { niche, person, edge };
    }

    it("matches nobody without the flag, whatever scope a membership has, and answers like an unknown one", async () => {
      const { niche, person, edge } = membership();
      await invoke("upsert_edge", { ...edge, scope: "shared" });

      const answer = await invoke("query_contacts", { nicheId: niche.id });
      expect(answer).toMatchObject({ total: 0, contacts: [], note: PRIVATE_NICHE_MEMBERS_NOTE });
      expect(await invoke("query_contacts", { nicheId: "no-such-niche" })).toEqual(answer);
      expect(await invoke("query_contacts", { nicheId: niche.id, includeLocalOnly: true }))
        .toMatchObject({ total: 1, contacts: [{ id: person.id }] });
    });

    it("query_graph leaves its memberships out on both sides without the flag", async () => {
      const { niche, person, edge } = membership();
      await invoke("upsert_edge", { ...edge, scope: "shared" });
      const open = upsertNiche({ name: "Tea people" });
      await invoke("upsert_edge", { ...edge, dstId: open.id });

      for (const [nodeType, nodeId, without, withFlag] of [
        ["niche", niche.id, 0, 1], ["contact", person.id, 1, 2], ["niche", open.id, 1, 1],
      ] as const) {
        expect(await invoke("query_graph", { nodeType, nodeId })).toMatchObject({ edgeCount: without });
        expect(await invoke("query_graph", { nodeType, nodeId, includeLocalOnly: true })).toMatchObject({ edgeCount: withFlag });
      }
    });

    it("writing the same membership again keeps one row", async () => {
      const { edge } = membership();
      const first = await invoke("upsert_edge", edge);
      const second = await invoke("upsert_edge", { ...edge, weight: 3 });
      expect(second.id ?? second.edgeId).toBe(first.id ?? first.edgeId);
      expect(db.select().from(graphEdges).all()).toHaveLength(1);
    });
  });

  it("a contact's private channels and employments show only with the flag", async () => {
    const org = createOrg({ name: "Acme" });
    const person = createContact({ name: "Subject" });
    createContactEmployment({ contactId: person.id, orgId: org.id, title: "Advisor", scope: "local_only", source: "test" });
    createContactChannel({
      contactId: person.id, channelType: "email", value: "p@example.com", scope: "local_only", source: "test",
    });

    expect(await invoke("get_contact", { contactId: person.id }))
      .toMatchObject({ channels: [], employments: [], primaryEmail: null, company: null, title: null });
    expect(await invoke("query_contacts", {}))
      .toMatchObject({ total: 1, contacts: [{ company: null, primaryEmail: null, channelCount: 0 }] });
    expect(JSON.stringify(await invoke("get_contact_arpp", { contactId: person.id }))).not.toMatch(/Advisor|p@example/);
    expect(await invoke("get_contact", { contactId: person.id, includeLocalOnly: true }))
      .toMatchObject({ primaryEmail: "p@example.com", company: "Acme", title: "Advisor" });
    expect(await invoke("query_contacts", { includeLocalOnly: true }))
      .toMatchObject({ contacts: [{ company: "Acme", primaryEmail: "p@example.com" }] });
  });

  it("tools that write a contact answer without its job at a private company", async () => {
    const org = createOrg({ name: "Quiet Works" });
    db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, org.id)).run();
    const person = createContact({ name: "Kim Park" });
    createIdentity({ contactId: person.id, platform: "x", platformUserId: "kim" });
    createContactEmployment({ contactId: person.id, orgId: org.id, title: "Quiet baker", source: "test" });
    const found = { id: person.id, name: "Kim Park", company: null };

    const updated = await invoke("update_contact", { contactId: person.id, funnelStage: "engaged" });
    expect(updated).toMatchObject({ id: person.id, company: null, currentEmployment: null });
    const existing = await invoke("create_contact", { name: "Kim Park", platform: "x", platformUserId: "kim" });
    expect(existing).toMatchObject({ id: person.id, isExisting: true, company: null, currentEmployment: null });
    const claim = await invoke("resolve_platform_claim", { platform: "x", platformUserId: "someone", name: "Kim Park" });
    expect(claim).toMatchObject({ claimed: false, possibleDuplicates: [found] });
    const namesake = await invoke("create_contact", { name: "Kim Park" });
    expect(namesake).toMatchObject({ isExisting: false, possibleDuplicates: [found] });
    expect(JSON.stringify([updated, existing, claim, namesake])).not.toMatch(/quiet/i);
  });

  it("get_writing_context keeps the id of a private niche and leaves out its name", async () => {
    const open = upsertNiche({ name: "Tea people", description: "They like tea" });
    const hidden = upsertNiche({ name: "Old friends", description: "From school", scope: "local_only" });
    const launch = upsertLaunch({ name: "Spring", audienceSpec: { nicheIds: [open.id, hidden.id] } });

    expect((await invoke("get_writing_context", { launchId: launch.id })).niches).toEqual([
      { id: open.id, name: "Tea people", description: "They like tea", scope: "shared" },
      { id: hidden.id, name: null, description: null, scope: "local_only", redacted: true },
    ]);
    expect((await invoke("get_writing_context", { launchId: launch.id, includeLocalOnly: true })).niches).toEqual([
      { id: open.id, name: "Tea people", description: "They like tea", scope: "shared" },
      { id: hidden.id, name: "Old friends", description: "From school", scope: "local_only" },
    ]);
  });

  it("a note stays as it is when a tool writes other values of the relationship", async () => {
    const { owner, subject } = ownerAndSubject();
    const edge = { srcType: "contact", srcId: owner.id, dstType: "contact", dstId: subject.id, edgeType: "relationship" };
    upsertContactRelationship({ contactId: subject.id, notes: "Met at the fair" });
    await invoke("upsert_edge", { ...edge, weight: 10 });
    expect(getContactRelationship(subject.id)?.notes).toBe("Met at the fair");
    upsertContactRelationship({ contactId: subject.id, notes: null });
    await invoke("upsert_edge", { ...edge, weight: 20, includeLocalOnly: true });
    expect(getContactRelationship(subject.id)).toMatchObject({ notes: null, warmth: 20 });
  });

  describe.each(["relationship", "connected_to"])("upsert_edge without propertiesPrivate on a %s", (edgeType) => {
    it.each([
      ["from the owner", false, {}],
      ["from the other end", true, {}],
      ["with a scope", false, { scope: "shared" }],
      ["with other values", true, { weight: 5, properties: { since: "spring" } }],
    ])("%s keeps the private part, and the answer doesn't tell whether there is one", async (_, isReversed, sent) => {
      const { owner, subject: noted } = ownerAndSubject();
      const plain = createContact({ name: "Plain" });
      const NOTE = "Met at the fair";
      const answers: Row[] = [];
      for (const [contact, propertiesPrivate] of [[noted, NOTE], [plain, undefined]] as const) {
        // A connection is stored from the smaller id to the larger one.
        const isTurned = edgeType === "connected_to" && contact.id < owner.id;
        const [srcId, dstId] = isTurned ? [contact.id, owner.id] : [owner.id, contact.id];
        upsertGraphEdge({ srcType: "contact", srcId, dstType: "contact", dstId, edgeType, propertiesPrivate, scope: "local_only" });
        const [from, to] = isReversed ? [contact.id, owner.id] : [owner.id, contact.id];
        const answer =
          await invoke("upsert_edge", { srcType: "contact", srcId: from, dstType: "contact", dstId: to, edgeType, ...sent });
        answers.push({ ...answer, id: "", srcId: "", dstId: "" });
      }
      expect(answers[0]).toEqual(answers[1]);
      expect(JSON.stringify(answers)).not.toMatch(/propertiesPrivate|note/i);
      const stored = db.select({ value: graphEdges.propertiesPrivate }).from(graphEdges).all();
      expect(stored.flatMap(({ value }) => (value === null ? [] : [value]))).toEqual([NOTE]);
    });
  });
});
