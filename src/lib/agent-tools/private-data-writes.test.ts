import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContactChannel, listContactChannels } from "@/lib/db/queries/contact-channels";
import { createContactEmployment, listContactEmployments } from "@/lib/db/queries/contact-employments";
import { createContact } from "@/lib/db/queries/contacts";
import { createContentItem } from "@/lib/db/queries/content";
import { getEventById, upsertEvent } from "@/lib/db/queries/events";
import { createGoal, linkLaunchToGoal, setGoalNiche } from "@/lib/db/queries/goals";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { logInteraction } from "@/lib/db/queries/interactions";
import { upsertLaunch } from "@/lib/db/queries/launches";
import { getNicheById, upsertNiche } from "@/lib/db/queries/niches";
import { logOrgActivity } from "@/lib/db/queries/org-activities";
import { createOrg, getOrgById } from "@/lib/db/queries/orgs";
import { getActivePersona, upsertPersona } from "@/lib/db/queries/personas";
import { upsertVariant } from "@/lib/db/queries/variants";
import { contactPersonas, graphEdges, orgs } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

type Answer = Record<string, any>;
const invoke = async (tool: string, input: object) => (await invokeAgentTool(tool, input)) as Answer;
const makePrivate = (orgId: string) => db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
const SECRET = "Quiet words";

beforeEach(() => resetCoreTables());

describe("a write that meets a private entry", () => {
  describe("upsert_event by its web address", () => {
    const sourceUrl = "https://example.com/dinner";
    const dinner = () => upsertEvent({ name: SECRET, venue: SECRET, startsAt: 1_800_000_000, sourceUrl, scope: "local_only" }).event;

    it("fills what is empty, keeps the rest and stays private", async () => {
      const event = dinner();
      const answer = await invoke("upsert_event", {
        name: "Dinner", venue: "Pier 3", description: "Six seats", endsAt: 1_700_000_000, sourceUrl, scope: "shared",
      });
      expect(answer).toEqual({
        id: event.id, scope: "local_only", redacted: true, created: false, sourceUrl, description: "Six seats",
        kept: ["name", "venue", "scope", "endsAt"], message: expect.any(String),
      });
      expect(getEventById(event.id)).toMatchObject({
        name: SECRET, venue: SECRET, description: "Six seats", startsAt: 1_800_000_000, endsAt: null, scope: "local_only",
      });
    });

    it("lists a field as kept also when the sent value is the stored one", async () => {
      dinner();
      expect(await invoke("upsert_event", { name: SECRET, sourceUrl })).toMatchObject({ kept: ["name"] });
    });

    it.each([
      ["an end before the stored start", { endsAt: 1_700_000_000 }],
      ["an end after the stored start", { endsAt: 1_900_000_000 }],
    ])("doesn't compare %s, sent alone with the ID", async (_label, dates) => {
      const event = dinner();
      const answer = await invoke("upsert_event", { id: event.id, venue: "Pier 3", ...dates });
      expect(answer).toMatchObject({ id: event.id, venue: "Pier 3", kept: ["endsAt"], created: false });
      expect(answer).not.toHaveProperty("endsAt");
      expect(getEventById(event.id)).toMatchObject({ venue: "Pier 3", startsAt: 1_800_000_000, endsAt: null });
    });

    it("answers a lone end the same when no start is stored", async () => {
      const event = upsertEvent({ name: SECRET, scope: "local_only" }).event;
      expect(await invoke("upsert_event", { id: event.id, endsAt: 1_900_000_000 })).toMatchObject({ kept: ["endsAt"] });
    });

    it.each([1_700_000_000, 1_950_000_000])("doesn't compare a start sent alone with a stored end (%i)", async (startsAt) => {
      const event = upsertEvent({ name: SECRET, startsAt: 1_800_000_000, endsAt: 1_900_000_000, scope: "local_only" }).event;
      expect(await invoke("upsert_event", { id: event.id, startsAt })).toMatchObject({ kept: ["startsAt"] });
      expect(getEventById(event.id)).toMatchObject({ startsAt: 1_800_000_000 });
    });

    it("names a date that is left out when the same call shares the event", async () => {
      const event = dinner();
      const answer = await invoke("upsert_event", { id: event.id, endsAt: 1_900_000_000, scope: "shared" });
      expect(answer).toMatchObject({ id: event.id, scope: "shared", kept: ["endsAt"], endsAt: null });
      expect(answer.message).toContain("Left as it was: endsAt.");
      expect(await invoke("upsert_event", { id: event.id, endsAt: 1_900_000_000 })).not.toHaveProperty("kept");
      expect(getEventById(event.id)).toMatchObject({ endsAt: 1_900_000_000 });
    });

    it("stores both dates sent with the ID, and any date with the flag", async () => {
      const event = dinner();
      const dates = { startsAt: 1_600_000_000, endsAt: 1_700_000_000 };
      expect(await invoke("upsert_event", { id: event.id, ...dates })).toMatchObject(dates);
      expect(getEventById(event.id)).toMatchObject(dates);
      await invoke("upsert_event", { id: event.id, endsAt: 1_650_000_000, includeLocalOnly: true });
      expect(getEventById(event.id)).toMatchObject({ endsAt: 1_650_000_000 });
    });

    it("answers an update by ID with what the call sent, and stores all of it", async () => {
      const event = dinner();
      const answer = await invoke("upsert_event", { id: event.id, venue: "Pier 3" });
      expect(answer).toMatchObject({ id: event.id, venue: "Pier 3", created: false, scope: "local_only" });
      expect(JSON.stringify(answer)).not.toContain(SECRET);
      expect(getEventById(event.id)).toMatchObject({ name: SECRET, venue: "Pier 3" });
    });

    it("writes and returns it like any other with the flag", async () => {
      const event = dinner();
      expect(await invoke("upsert_event", { venue: "Pier 3", sourceUrl, scope: "shared", includeLocalOnly: true }))
        .toMatchObject({ id: event.id, name: SECRET, venue: "Pier 3", scope: "shared", created: false });
    });

    it("shows a private event that the call created", async () => {
      expect(await invoke("upsert_event", { name: "Dinner", scope: "local_only" }))
        .toMatchObject({ name: "Dinner", scope: "local_only", created: true });
    });
  });

  describe("upsert_niche by its name", () => {
    it("fills what is empty, keeps the rest and stays private", async () => {
      const niche = upsertNiche({ name: "Old friends", nicheType: "custom", scope: "local_only" });
      expect(await invoke("upsert_niche", { name: "old friends", description: "From school", nicheType: "interest", scope: "shared" }))
        .toEqual({
          id: niche.id, scope: "local_only", redacted: true, created: false, description: "From school",
          kept: ["name", "nicheType", "scope"], message: expect.any(String),
        });
      expect(getNicheById(niche.id)).toMatchObject({
        name: "Old friends", description: "From school", nicheType: "custom", scope: "local_only",
      });
      await invoke("upsert_niche", { name: "Old friends", description: "Other" });
      expect(getNicheById(niche.id)).toMatchObject({ description: "From school" });
    });

    it("stores every field with the ID or the flag", async () => {
      const niche = upsertNiche({ name: "Old friends", description: SECRET, scope: "local_only" });
      const byId = await invoke("upsert_niche", { id: niche.id, name: "Old friends", nicheType: "custom" });
      expect(byId).toMatchObject({ id: niche.id, nicheType: "custom", scope: "local_only" });
      expect(JSON.stringify(byId)).not.toContain(SECRET);
      expect(await invoke("upsert_niche", { name: "Old friends", description: "New", scope: "shared", includeLocalOnly: true }))
        .toMatchObject({ id: niche.id, name: "Old friends", scope: "shared" });
      expect(getNicheById(niche.id)).toMatchObject({ description: "New", nicheType: "custom", scope: "shared" });
    });
  });

  describe("create_org by its name", () => {
    it("fills what is empty and answers with what the call sent", async () => {
      const org = createOrg({ name: "Acme", description: SECRET });
      makePrivate(org.id);
      expect(await invoke("create_org", { name: "ACME", description: "Tools", industry: "Tea", tags: ["a"] })).toEqual({
        id: org.id, scope: "local_only", redacted: true, created: false, industry: "Tea", tags: ["a"],
        kept: ["name", "description"], message: expect.any(String),
      });
      expect(getOrgById(org.id)).toMatchObject({ description: SECRET, industry: "Tea", scope: "local_only" });
      expect(await invoke("create_org", { name: "Acme", includeLocalOnly: true })).toMatchObject({ description: SECRET });
    });
  });

  it("log_org_activity answers with the ID of the same private entry", async () => {
    const org = createOrg({ name: "Acme" });
    const entry = { orgId: org.id, activityType: "note", title: SECRET, dedupeKey: "same" } as const;
    const { activity } = logOrgActivity({ ...entry, source: "manual", scope: "local_only" });
    const call = { ...entry, title: "Other" };
    expect(await invoke("log_org_activity", call)).toEqual({
      activity: { id: activity.id, orgId: org.id, scope: "local_only", redacted: true }, created: false, message: expect.any(String),
    });
    expect(await invoke("log_org_activity", { ...call, includeLocalOnly: true })).toMatchObject({ activity: { title: SECRET }, created: false });
    expect(await invoke("log_org_activity", { ...call, dedupeKey: "new", scope: "local_only" }))
      .toMatchObject({ activity: { title: "Other" }, created: true });
  });

  describe.each(["belongs_to_niche", "works_at", "attended", "connected_to", "relationship"])("upsert_edge on a private %s", (edgeType) => {
    const place = () => {
      const person = createContact({ name: "Subject" });
      const [dstType, dstId] = edgeType === "works_at"
        ? ["org", createOrg({ name: "Acme" }).id] as const
        : edgeType === "belongs_to_niche"
          ? ["niche", upsertNiche({ name: "Tea people" }).id] as const
          : edgeType === "attended"
            ? ["event", upsertEvent({ name: "Tea fair" }).event.id] as const
            : ["contact", createContact({ name: "Other" }).id] as const;
      return { srcType: "contact", srcId: person.id, dstType, dstId, edgeType } as const;
    };
    const readNode = (edge: ReturnType<typeof place>) => invoke("query_graph", { nodeType: "contact", nodeId: edge.srcId });

    it("keeps its values and its scope, and names them", async () => {
      const edge = place();
      upsertGraphEdge({
        ...edge, weight: 7, properties: JSON.stringify({ remark: SECRET }), propertiesPrivate: SECRET, scope: "local_only", source: "manual",
      });
      const before = db.select().from(graphEdges).get();
      const answer = await invoke("upsert_edge", {
        ...edge, weight: 3, properties: { remark: "New" }, propertiesPrivate: { note: "New" }, scope: "shared",
      });
      expect(answer).toMatchObject({ scope: "local_only", kept: ["weight", "properties", "propertiesPrivate", "scope"] });
      expect(answer.message).toContain("This edge is private (scope: local_only).");
      expect(JSON.stringify(answer)).not.toContain(SECRET);
      expect(db.select().from(graphEdges).all()).toEqual([{ ...before, lastSeenAt: expect.any(Number), updatedAt: expect.any(Number) }]);
      expect(await readNode(edge)).toMatchObject({ edgeCount: 0 });
    });

    it("fills what is empty", async () => {
      const edge = place();
      upsertGraphEdge({ ...edge, scope: "local_only" });
      const answer = await invoke("upsert_edge", { ...edge, weight: 3, properties: { remark: "New" } });
      expect(answer).toMatchObject({ scope: "local_only" });
      expect(answer).not.toHaveProperty("kept");
      expect(db.select().from(graphEdges).all()).toMatchObject([{ weight: 3, properties: '{"remark":"New"}', scope: "local_only" }]);
    });

    it("stores what is sent with the flag", async () => {
      const edge = place();
      upsertGraphEdge({ ...edge, weight: 7, scope: "local_only" });
      const answer = await invoke("upsert_edge", { ...edge, weight: 3, scope: "shared", includeLocalOnly: true });
      const scope = edgeType === "relationship" ? "local_only" : "shared";
      expect(answer).toMatchObject({ scope });
      const stored = db.select().from(graphEdges).all().find((row) => row.id === answer.id);
      expect(stored).toMatchObject({ weight: 3, scope });
    });
  });

  describe.each(["niche", "org", "launch"] as const)("upsert_edge on a link of a private %s", (kind) => {
    /** The kinds of link that query_graph leaves out for such an end. */
    const place = (isPrivate: boolean, ownType = false) => {
      const scope = isPrivate ? "local_only" : "shared";
      const person = createContact({ name: "Subject" }).id;
      const goal = createGoal({ name: "Tender", goalType: "lead_generation", targetValue: 1, unit: "partners" }).id;
      const edge = kind === "niche"
        ? { srcType: "contact", srcId: person, dstType: "niche", dstId: upsertNiche({ name: "Tea people", scope }).id, edgeType: "belongs_to_niche" }
        : kind === "launch"
          ? { srcType: "launch", srcId: upsertLaunch({ name: "Spring", scope }).id, dstType: "goal", dstId: goal, edgeType: "contributes_to" }
          : { srcType: "org", srcId: createOrg({ name: isPrivate ? "Hidden" : "Acme" }).id, dstType: "goal", dstId: goal, edgeType: ownType ? "bids_for" : "contributes_to" };
      if (kind === "org" && isPrivate) makePrivate(edge.srcId);
      upsertGraphEdge({ ...edge, weight: 7, properties: JSON.stringify({ remark: SECRET }), scope: "shared", source: "manual" } as never);
      return edge;
    };
    const sent = { weight: 3, properties: { remark: "New" }, propertiesPrivate: { note: "New" } };

    it.each(kind === "org" ? [false, true] : [false])("keeps its values, fills what is empty, and names what it kept (a type of its own: %s)", async (ownType) => {
      const edge = place(true, ownType);
      const answer = await invoke("upsert_edge", { ...edge, ...sent });
      expect(answer).toMatchObject({ kept: ["weight", "properties"], scope: "shared" });
      expect(answer.message).toContain("belongs to a private entry");
      expect(answer.message).not.toContain("scope: local_only");
      expect(JSON.stringify(answer)).not.toContain(SECRET);
      expect(db.select().from(graphEdges).all()).toMatchObject([{
        weight: 7, properties: JSON.stringify({ remark: SECRET }), propertiesPrivate: '{"note":"New"}', source: "manual", scope: "shared",
      }]);
    });

    it("stores what is sent with the flag, and for a shared end", async () => {
      for (const [isPrivate, flag] of [[true, { includeLocalOnly: true }], [false, {}]] as const) {
        db.delete(graphEdges).run();
        const answer = await invoke("upsert_edge", { ...place(isPrivate), ...sent, ...flag });
        expect(answer).not.toHaveProperty("kept");
        expect(db.select().from(graphEdges).all()).toMatchObject([{ weight: 3, properties: '{"remark":"New"}', scope: "shared" }]);
      }
    });

    it("can be made private", async () => {
      expect(await invoke("upsert_edge", { ...place(true), scope: "local_only" })).toMatchObject({ scope: "local_only" });
    });
  });

  it("query_graph leaves out a link of any type between a private company and a goal, from both sides", async () => {
    const goal = createGoal({ name: "Tender", goalType: "lead_generation", targetValue: 1, unit: "partners" }).id;
    const [open, hidden] = [createOrg({ name: "Open" }).id, createOrg({ name: "Hidden" }).id];
    makePrivate(hidden);
    for (const org of [open, hidden]) {
      upsertGraphEdge({ srcType: "org", srcId: org, dstType: "goal", dstId: goal, edgeType: "bids_for" });
      upsertGraphEdge({ srcType: "goal", srcId: goal, dstType: "org", dstId: org, edgeType: "shortlists" });
    }
    const count = async (nodeType: string, nodeId: string, flag = {}) => (await invoke("query_graph", { nodeType, nodeId, ...flag })).edgeCount;
    expect([await count("goal", goal), await count("org", open), await count("org", hidden)]).toEqual([2, 2, 0]);
    const flag = { includeLocalOnly: true };
    expect([await count("goal", goal, flag), await count("org", hidden, flag)]).toEqual([4, 2]);
  });

  it("upsert_edge keeps a private connection that is stored from the other end, and adds no second one", async () => {
    const [low, high] = [createContact({ name: "One" }).id, createContact({ name: "Two" }).id].sort();
    upsertGraphEdge({ srcType: "contact", srcId: high!, dstType: "contact", dstId: low!, edgeType: "connected_to", weight: 7, scope: "local_only" });
    const edge = { srcType: "contact", srcId: low, dstType: "contact", dstId: high, edgeType: "connected_to" };
    expect(await invoke("upsert_edge", { ...edge, weight: 3, scope: "shared" })).toMatchObject({ kept: ["weight", "scope"] });
    expect(db.select().from(graphEdges).all()).toMatchObject([{ srcId: high, weight: 7, scope: "local_only" }]);
  });

  describe("upsert_persona", () => {
    const rows = (contactId: string) =>
      db.select().from(contactPersonas).where(eq(contactPersonas.contactId, contactId)).all();
    const withPersona = () => {
      const person = createContact({ name: "Subject" });
      const persona = upsertPersona({
        contactId: person.id, archetype: SECRET, summary: SECRET, interests: [SECRET], model: SECRET,
        sourceWindow: { note: SECRET }, scope: "local_only",
      });
      return { contactId: person.id, persona };
    };

    it.each([["without a scope", {}], ["with scope shared", { scope: "shared" }]])(
      "fills what is empty, keeps the rest and makes no other version, %s", async (_label, scope) => {
        const { contactId, persona } = withPersona();
        const answer = await invoke("upsert_persona", {
          contactId, archetype: "Builder", summary: "New", interests: ["tea"], tone: "Dry", conversionTriggers: ["demo"],
          confidence: 0.5, workflowRunId: "run-1", ...scope,
        });
        const kept = ["archetype", "summary", ...("scope" in scope ? ["scope"] : []), "interests", "confidence", "workflowRunId"];
        expect(answer).toEqual({
          id: persona.id, contactId, tone: "Dry", conversionTriggers: ["demo"], scope: "local_only", redacted: true,
          created: false, kept: expect.arrayContaining(kept), message: expect.any(String),
        });
        expect(answer.kept).toHaveLength(kept.length);
        expect(rows(contactId)).toEqual([{
          ...persona, tone: "Dry", conversionTriggers: '["demo"]', updatedAt: expect.any(Number),
        }]);
        expect(getActivePersona(contactId)).toBeUndefined();
      });

    it("stores where the text came from with the first text", async () => {
      const { id: contactId } = createContact({ name: "Subject" });
      upsertPersona({ contactId, scope: "local_only" });
      const origin = { model: "gpt-x", confidence: 0.5, sourceWindow: { generator: "agent" } };
      expect(await invoke("upsert_persona", { contactId, summary: "New", ...origin })).not.toHaveProperty("kept");
      expect(rows(contactId)).toMatchObject([{ ...origin, summary: "New", sourceWindow: '{"generator":"agent"}' }]);
    });

    it("with the flag a call writes a new version", async () => {
      const { contactId, persona } = withPersona();
      await invoke("upsert_persona", { contactId, summary: "New", includeLocalOnly: true });
      expect(getActivePersona(contactId, { includeLocalOnly: true })).toMatchObject({ summary: "New", archetype: SECRET, scope: "local_only" });
      expect(rows(contactId).find((row) => row.id === persona.id)).toMatchObject({ status: "superseded", summary: SECRET });
    });

    it.each([
      ["a person", () => withPersona().contactId],
      ["an agent", async () => {
        const person = createContact({ name: "Subject" });
        await invoke("upsert_persona", { contactId: person.id, archetype: SECRET, summary: SECRET, scope: "local_only" });
        return person.id;
      }],
    ])("scope alone changes nothing on a persona that %s made private, and shares it with the flag", async (_who, make) => {
      const contactId = await make();
      const before = rows(contactId);
      const answer = await invoke("upsert_persona", { contactId, scope: "shared" });
      expect(answer).toMatchObject({ id: before[0]!.id, scope: "local_only", kept: ["scope"] });
      expect(JSON.stringify(answer)).not.toContain(SECRET);
      expect(rows(contactId)).toEqual(before);

      expect(await invoke("upsert_persona", { contactId, scope: "shared", includeLocalOnly: true })).toMatchObject({ summary: SECRET });
      expect(getActivePersona(contactId)).toMatchObject({ summary: SECRET, scope: "shared" });
    });

    it("generate_persona leaves the decision to the person and names the flag", async () => {
      const { contactId } = withPersona();
      const text = await invoke("generate_persona", { contactId }).then(JSON.stringify, (error: Error) => error.message);
      expect(text).toContain("person's decision");
      expect(text).toContain("includeLocalOnly: true");
      expect(text).not.toContain(SECRET);
    });
  });

  describe("update_contact with a list", () => {
    it("keeps private channels and jobs that are missing from it, and says nothing about them", async () => {
      const person = createContact({ name: "Subject" });
      const org = createOrg({ name: "Acme" });
      const hidden = createOrg({ name: SECRET });
      const channel = createContactChannel({ contactId: person.id, channelType: "email", value: "quiet@example.com", scope: "local_only", source: "test" });
      createContactChannel({ contactId: person.id, channelType: "email", value: "old@example.com", source: "test" });
      const job = createContactEmployment({ contactId: person.id, orgId: org.id, title: SECRET, scope: "local_only", source: "test" });
      const jobThere = createContactEmployment({ contactId: person.id, orgId: hidden.id, title: SECRET, source: "test" });
      makePrivate(hidden.id);

      const answer = await invoke("update_contact", {
        contactId: person.id,
        channels: [
          { channelType: "phone", value: "+1 415 555 0100" },
          { channelType: "email", value: "quiet@example.com", scope: "shared", label: "New" },
        ],
        employments: [{ orgId: org.id, title: "Cook" }],
      });
      expect(answer).toMatchObject({ company: "Acme", title: "Cook" });
      expect(JSON.stringify(answer)).not.toMatch(/quiet|kept|private|local_only/i);
      const channels = listContactChannels(person.id);
      expect(channels.map((row) => row.channelType).sort()).toEqual(["email", "phone"]);
      expect(channels.find((row) => row.id === channel.id)).toMatchObject({ scope: "local_only", label: null });
      expect(listContactEmployments(person.id).map((row) => row.id)).toEqual(expect.arrayContaining([job.id, jobThere.id]));
      expect(listContactEmployments(person.id)).toHaveLength(3);

      await invoke("update_contact", { contactId: person.id, channels: [], employments: [], includeLocalOnly: true });
      expect(listContactChannels(person.id)).toEqual([]);
      expect(listContactEmployments(person.id)).toEqual([]);
    });
  });

  describe.each(["private job", "job at a private company"] as const)("update_contact with the id of a %s", (kind) => {
    const place = (title: string | null, startedAt: number | null) => {
      const contactId = createContact({ name: "Ida" }).id;
      const own = createOrg({ name: "Hidden" }).id;
      if (kind === "job at a private company") makePrivate(own);
      const scope = kind === "private job" ? "local_only" : "shared";
      const id = createContactEmployment({ contactId, orgId: own, title, startedAt, isCurrent: true, scope, source: "manual" }).id;
      const other = createContactEmployment({ contactId, orgId: createOrg({ name: "Acme" }).id, title: "Cook", isCurrent: false, source: "manual" }).id;
      const stored = () => listContactEmployments(contactId).find((job) => job.id === id);
      return { contactId, own, id, other, stored };
    };
    const sent = { orgName: "Birch", title: "New", startedAt: 1_700_000_000, endedAt: 1_800_000_000, isCurrent: false };
    const words = (kept: string) =>
      [`employments[1] is a private job. The list left as it was: ${kept}. includeLocalOnly: true lets a call replace its values.`];

    it("keeps its values, says so, and writes the rest of the list", async () => {
      const { contactId, own, id, other, stored } = place(SECRET, 1_600_000_000);
      const answer = await invoke("update_contact", { contactId, employments: [{ id: other, orgName: "Acme", title: "Chef" }, { id, ...sent }] });
      expect(answer.warnings).toEqual(words("company, title, startedAt, endedAt, isCurrent"));
      expect(JSON.stringify(answer)).not.toContain(SECRET);
      expect(stored()).toMatchObject({ orgId: own, title: SECRET, startedAt: 1_600_000_000, endedAt: null, isCurrent: true });
      expect(listContactEmployments(contactId).find((job) => job.id === other)).toMatchObject({ title: "Chef" });
      expect(db.select().from(orgs).all().map(({ name }) => name).sort()).toEqual(["Acme", "Hidden"]);
    });

    it.each(["[]", "{}"])("keeps the title %s, which is text", async (title) => {
      const { contactId, id, stored } = place(title, null);
      const answer = await invoke("update_contact", { contactId, employments: [{ id, orgName: "Birch", title: "New" }] });
      expect(answer.warnings).toEqual([expect.stringContaining("The list left as it was: company, title.")]);
      expect(stored()).toMatchObject({ title });
    });

    it("stores no title of spaces", async () => {
      const { contactId, id, stored } = place(null, null);
      const answer = await invoke("update_contact", { contactId, employments: [{ id, orgName: "Birch", title: "  " }] });
      expect(answer.warnings).toEqual([expect.stringContaining("The list left as it was: company.")]);
      expect(stored()).toMatchObject({ title: null });
    });

    it.each([null, "  "])("fills a title and a start that it lacks (%j)", async (title) => {
      const { contactId, own, id, other, stored } = place(title, null);
      const answer = await invoke("update_contact", { contactId, employments: [{ id: other, orgName: "Acme" }, { id, ...sent }] });
      expect(answer.warnings).toEqual(words("company, endedAt, isCurrent"));
      expect(stored()).toMatchObject({ orgId: own, title: "New", startedAt: 1_700_000_000, endedAt: null, isCurrent: true });
    });

    it.each([[null, null], [SECRET, 1_600_000_000]])("changes nothing without a company: the id counts as unknown (%j, %j)", async (title, startedAt) => {
      const { contactId, id, other, stored } = place(title, startedAt);
      const send = (named: string) => invoke("update_contact", { contactId, employments: [{ id: other }, { id: named, title: "New", startedAt: 1_700_000_000, isCurrent: false }] });
      const answer = await send(id);
      expect(stored()).toMatchObject({ title, startedAt, isCurrent: true });
      expect(answer.warnings).toHaveLength(1);
      expect(answer.warnings).toEqual((await send("nope")).warnings);
    });

    it("fills it once when the list names it twice", async () => {
      const { contactId, id, stored } = place(null, null);
      const answer = await invoke("update_contact", { contactId, employments: [{ id, orgName: "Birch", title: "New" }, { id, orgName: "Birch", title: "Newer" }] });
      expect(answer.warnings).toHaveLength(2);
      expect(answer.warnings[1]).toBe(words("company, title")[0]);
      expect(stored()).toMatchObject({ title: "New" });
    });

    it("replaces them for a caller who asks for private entries", async () => {
      const { contactId, own, id, stored } = place(SECRET, 1_600_000_000);
      const answer = await invoke("update_contact", { contactId, employments: [{ id, ...sent }], includeLocalOnly: true });
      expect(answer).not.toHaveProperty("warnings");
      expect(stored()).toMatchObject({ title: "New", startedAt: 1_700_000_000, endedAt: 1_800_000_000, isCurrent: false });
      expect(stored()!.orgId).not.toBe(own);
    });
  });

  describe.each(["private job", "job at a private company"] as const)("update_contact with company or title beside a current %s", (kind) => {
    const place = () => {
      const contactId = createContact({ name: "Ida" }).id;
      const hidden = createOrg({ name: "Hidden" }).id;
      if (kind === "job at a private company") makePrivate(hidden);
      const own = createContactEmployment({ contactId, orgId: hidden, title: SECRET, isCurrent: true, scope: kind === "private job" ? "local_only" : "shared", source: "manual" });
      const open = createContactEmployment({ contactId, orgId: createOrg({ name: "Acme" }).id, title: "Cook", isCurrent: true, source: "manual" }).id;
      const others = () => listContactEmployments(contactId).filter(({ id }) => id !== own.id);
      return { contactId, own, open, others, isLeft: () => expect(listContactEmployments(contactId).find(({ id }) => id === own.id)).toEqual(own) };
    };

    it("changes the shared jobs only", async () => {
      const { contactId, own, open, others, isLeft } = place();
      await invoke("update_contact", { contactId, title: "Chef" });
      expect(others()).toMatchObject([{ id: open, title: "Chef", isCurrent: true }]);
      isLeft();
      expect(await invoke("update_contact", { contactId, company: "Birch", title: "Host" })).toMatchObject({ company: "Birch", title: "Host" });
      expect(others().map(({ title, isCurrent }) => [title, isCurrent]).sort()).toEqual([["Chef", false], ["Host", true]]);
      isLeft();
      await invoke("update_contact", { contactId, company: "" });
      expect(others().map(({ isCurrent }) => isCurrent)).toEqual([false, false]);
      await invoke("update_contact", { contactId, title: "Boss" });
      isLeft();

      await invoke("update_contact", { contactId, title: "Boss", includeLocalOnly: true });
      expect(listContactEmployments(contactId).find(({ id }) => id === own.id)).toMatchObject({ title: "Boss", isCurrent: true });
      await invoke("update_contact", { contactId, company: "", includeLocalOnly: true });
      expect(listContactEmployments(contactId).filter(({ isCurrent }) => isCurrent)).toEqual([]);
    });

    it("stores a shared job at the same company, but none at a private one", async () => {
      const { contactId, own, open, others, isLeft } = place();
      for (const title of ["Chef", "Host"]) await invoke("update_contact", { contactId, company: "Hidden", title });
      isLeft();
      const added = others().filter(({ id }) => id !== open);
      expect(added).toMatchObject(kind === "private job" ? [{ orgId: own.orgId, title: "Host", scope: "shared", isCurrent: true }] : []);
      expect(others().find(({ id }) => id === open)).toMatchObject({ isCurrent: false });
      await invoke("update_contact", { contactId, company: "Hidden", title: "Boss", includeLocalOnly: true });
      expect(others().filter(({ id }) => id !== open)).toHaveLength(added.length);
    });
  });

  it("update_contact with a company adds a job at a private one only while the contact has no current job there", async () => {
    const contactId = createContact({ name: "Ida" }).id;
    const hidden = createOrg({ name: "Hidden" }).id;
    makePrivate(hidden);
    const open = createContactEmployment({ contactId, orgId: createOrg({ name: "Acme" }).id, title: "Cook", isCurrent: true, source: "manual" }).id;
    const jobs = () => listContactEmployments(contactId);

    await invoke("update_contact", { contactId, company: "Hidden", title: "Chef" });
    const added = jobs().filter(({ id }) => id !== open);
    expect(added).toMatchObject([{ orgId: hidden, title: "Chef", isCurrent: true }]);
    expect(jobs().find(({ id }) => id === open)).toMatchObject({ title: "Cook", isCurrent: false });

    await invoke("update_contact", { contactId, company: "Hidden", title: "Host" });
    await invoke("update_contact", { contactId, title: "Host" });
    expect(jobs().filter(({ id }) => id !== open)).toEqual(added);
  });

  it("update_contact leaves a private job as it is when the list has the same job", async () => {
    const person = createContact({ name: "Subject" });
    const org = createOrg({ name: "Acme" });
    createContactEmployment({ contactId: person.id, orgId: org.id, title: "Cook", scope: "local_only", source: "test" });
    const before = listContactEmployments(person.id);
    const employments = [{ orgId: org.id, title: "Cook", isCurrent: false, endedAt: 1_700_000_000 }];

    await invoke("update_contact", { contactId: person.id, employments });
    const after = listContactEmployments(person.id);
    expect(after.filter(({ scope }) => scope === "local_only")).toEqual(before);
    expect(after.filter(({ scope }) => scope === "shared")).toMatchObject([{ orgId: org.id, title: "Cook", isCurrent: false, endedAt: 1_700_000_000 }]);

    await invoke("update_contact", { contactId: person.id, employments, includeLocalOnly: true });
    expect(listContactEmployments(person.id)).toMatchObject([{ isCurrent: false, scope: "shared" }]);
  });

  describe("enrich_contact", () => {
    it("says that a private value is kept, without the value", async () => {
      const person = createContact({ name: "Subject" });
      const org = createOrg({ name: "Acme" });
      createContactChannel({ contactId: person.id, channelType: "email", value: "quiet@example.com", scope: "local_only", source: "test" });
      createContactEmployment({ contactId: person.id, orgId: org.id, title: SECRET, scope: "local_only", source: "test" });
      const call = { contactId: person.id, email: "quiet@example.com", title: SECRET, dryRun: true };

      expect((await invoke("enrich_contact", call)).fields).toEqual([
        { field: "title", outcome: "kept_existing" }, { field: "email", outcome: "kept_existing" },
      ]);
      expect((await invoke("enrich_contact", { ...call, includeLocalOnly: true })).fields).toEqual([
        expect.objectContaining({ field: "title", outcome: "already_present", stored: SECRET, job: expect.objectContaining({ orgName: "Acme" }) }),
        { field: "email", outcome: "already_present", stored: "quiet@example.com" },
      ]);
    });
  });
});

describe("a private launch", () => {
  function privateLaunch() {
    const niche = upsertNiche({ name: SECRET });
    const launch = upsertLaunch({ name: SECRET, brief: SECRET, audienceSpec: { nicheIds: [niche.id], tone: SECRET }, scope: "local_only" });
    const item = createContentItem({ contentType: "post", body: "Hello", status: "draft" });
    const variant = upsertVariant({ launchId: launch.id, label: SECRET, body: "Hello", contentItemId: item.id });
    return { launch, variant, item };
  }

  it("get_writing_context returns it without names and texts, and in full with the flag", async () => {
    const { launch, variant } = privateLaunch();
    const answer = await invoke("get_writing_context", { launchId: launch.id });
    expect(answer).toMatchObject({
      launch: { id: launch.id, scope: "local_only", redacted: true, briefRedacted: true, name: null, audienceSpec: null },
      niches: [],
      variants: [{ id: variant.id, label: null }],
    });
    expect(JSON.stringify(answer)).not.toContain(SECRET);

    const full = await invoke("get_writing_context", { launchId: launch.id, includeLocalOnly: true });
    expect(full).toMatchObject({ launch: { name: SECRET, brief: null, briefRedacted: true }, niches: [{ name: SECRET }], variants: [{ label: SECRET }] });
    expect(full.launch).not.toHaveProperty("redacted");
  });

  it("get_content names it only with the flag", async () => {
    const { launch, variant, item } = privateLaunch();
    const answer = await invoke("get_content", { contentItemId: item.id });
    expect(answer).toMatchObject({
      contentItem: { body: null, redacted: true },
      gtm: { launch: { id: launch.id, name: null, redacted: true }, variant: { id: variant.id, label: null, redacted: true } },
    });
    expect(JSON.stringify(answer)).not.toContain(SECRET);
    expect(await invoke("get_content", { contentItemId: item.id, includeLocalOnly: true }))
      .toMatchObject({ gtm: { launch: { name: SECRET }, variant: { label: SECRET } } });
  });

  it("upsert_launch by ID answers with what the call sent", async () => {
    const { launch } = privateLaunch();
    const answer = await invoke("upsert_launch", { id: launch.id, name: "Spring" });
    expect(answer).toMatchObject({ id: launch.id, name: "Spring", scope: "local_only" });
    expect(answer).not.toHaveProperty("status");
    expect(await invoke("upsert_launch", { id: launch.id, name: "Spring", includeLocalOnly: true })).toMatchObject({ status: "draft" });
  });
});

describe('includeLocalOnly: "true", as text', () => {
  const asText = { includeLocalOnly: "true" };

  it("get_org answers as without the flag", async () => {
    const org = createOrg({ name: SECRET });
    makePrivate(org.id);
    const answer = await invoke("get_org", { orgId: org.id, ...asText });
    expect(answer).toEqual(await invoke("get_org", { orgId: org.id }));
    expect(JSON.stringify(answer)).not.toContain(SECRET);
    expect(JSON.stringify(await invoke("get_org", { orgId: org.id, includeLocalOnly: true }))).toContain(SECRET);
  });

  it("upsert_niche answers as without the flag, and leaves a private niche as it was", async () => {
    const niche = upsertNiche({ name: "Tea people", description: SECRET, scope: "local_only" });
    const before = getNicheById(niche.id);
    const input = { name: "Tea people", description: "Tools", scope: "shared" };
    const answer = await invoke("upsert_niche", { ...input, ...asText });
    expect(answer).toEqual(await invoke("upsert_niche", input));
    expect(answer).toMatchObject({ id: niche.id, scope: "local_only", created: false, kept: ["name", "description", "scope"] });
    expect({ ...getNicheById(niche.id), updatedAt: 0 }).toEqual({ ...before, updatedAt: 0 });
  });
});

describe("links to private entries", () => {
  it("query_graph leaves out a job at a private company from both ends, and lists it with the flag", async () => {
    const person = createContact({ name: "Jordan Lee" });
    const org = createOrg({ name: SECRET });
    makePrivate(org.id);
    await invoke("upsert_edge", { srcType: "contact", srcId: person.id, dstType: "org", dstId: org.id, edgeType: "works_at" });

    for (const node of [{ nodeType: "contact", nodeId: person.id }, { nodeType: "org", nodeId: org.id }]) {
      expect(await invoke("query_graph", node)).toMatchObject({ edgeCount: 0, edges: [] });
      expect(await invoke("query_graph", { ...node, includeLocalOnly: true })).toMatchObject({ edgeCount: 1 });
    }
  });

  it("query_goals and query_graph leave out a private niche and launch, and list them with the flag", async () => {
    const goal = createGoal({ name: "Grow", goalType: "audience_growth", targetValue: 5, currentValue: 0, unit: "people" });
    const niche = upsertNiche({ name: SECRET, scope: "local_only" });
    const launch = upsertLaunch({ name: SECRET, scope: "local_only" });
    setGoalNiche(goal.id, niche.id);
    linkLaunchToGoal(goal.id, launch.id);

    expect((await invoke("query_goals", {})).goals[0]).toMatchObject({ nicheIds: [], launchIds: [] });
    expect((await invoke("query_goals", { includeLocalOnly: true })).goals[0]).toMatchObject({ nicheIds: [niche.id], launchIds: [launch.id] });
    for (const [nodeType, nodeId, withFlag] of [["goal", goal.id, 2], ["niche", niche.id, 1], ["launch", launch.id, 1]] as const) {
      expect(await invoke("query_graph", { nodeType, nodeId })).toMatchObject({ edgeCount: 0 });
      expect(await invoke("query_graph", { nodeType, nodeId, includeLocalOnly: true })).toMatchObject({ edgeCount: withFlag });
    }
    // The call's own ID comes back, another private one doesn't.
    expect(await invoke("upsert_goal", { id: goal.id, launchId: launch.id })).toMatchObject({ nicheIds: [], launchIds: [launch.id] });
  });
});

describe("duplicates", () => {
  it("find_duplicate_contacts compares private addresses only with the flag", async () => {
    for (const name of ["Jordan Lee", "Kim Park"]) {
      const { id } = createContact({ name });
      createContactChannel({ contactId: id, channelType: "email", value: "quiet@example.com", scope: "local_only", source: "test" });
    }
    expect(await invoke("find_duplicate_contacts", { tiers: [1] })).toMatchObject({ total: 0 });
    expect(await invoke("find_duplicate_contacts", { tiers: [1], includeLocalOnly: true })).toMatchObject({ total: 1 });
  });

  it.each(["a private job", "a job at a private company"])("find_duplicate_contacts compares %s only with the flag", async (kind) => {
    const org = createOrg({ name: "Acme" });
    // Only alike: the same name twice is a pair without any job.
    for (const name of ["Jim Fan", "Jim Linxi Fan"]) {
      const { id } = createContact({ name });
      createContactEmployment({ contactId: id, orgId: org.id, scope: kind === "a private job" ? "local_only" : "shared", source: "test" });
    }
    if (kind !== "a private job") makePrivate(org.id);
    expect(await invoke("find_duplicate_contacts", { tiers: [2] })).toMatchObject({ total: 0 });
    expect(await invoke("find_duplicate_contacts", { tiers: [2], includeLocalOnly: true })).toMatchObject({ total: 1 });
  });

  it("log_seen_post doesn't repeat what is stored of a private post", async () => {
    const contactId = createContact({ name: "Subject" }).id;
    const url = "https://example.com/post";
    const first = await invoke("log_seen_post", { contactId, url, excerpt: SECRET, seenAt: 5 });
    const call = { contactId, url, excerpt: "Other", seenAt: 6, scope: "shared" };
    expect(await invoke("log_seen_post", call)).toEqual({
      seenPost: { id: first.seenPost.id, contactId, url, scope: "local_only", redacted: true },
      created: false, excerptTruncated: false, kept: ["excerpt", "seenAt", "scope"], message: expect.any(String),
    });
    expect(await invoke("log_seen_post", { ...call, includeLocalOnly: true }))
      .toEqual({ ...first, created: false });
  });

  it("find_duplicate_contacts counts private interactions only with the flag", async () => {
    const org = createOrg({ name: "Acme" });
    const item = createContentItem({ contentType: "post", body: "Hello", status: "published" });
    for (const name of ["Jordan Lee", "J Lee"]) {
      const person = createContact({ name });
      createContactEmployment({ contactId: person.id, orgId: org.id, source: "test" });
      logInteraction({ contactId: person.id, interactionType: "call", contentItemId: item.id, scope: "local_only" });
    }
    expect(await invoke("find_duplicate_contacts", { tiers: [3] })).toMatchObject({ total: 0, groupsFound: 0 });
    expect(await invoke("find_duplicate_contacts", { tiers: [3], includeLocalOnly: true })).toMatchObject({ total: 1, groupsFound: 1 });
  });

  it("find_duplicate_orgs and merge_orgs name a private company only with the flag", async () => {
    const kept = createOrg({ name: "Quiet Works" });
    const hidden = createOrg({ name: "Quiet Works Bakery", domain: "quiet.example" });
    makePrivate(hidden.id);
    expect(await invoke("find_duplicate_orgs", {})).toEqual({ candidates: [], total: 0 });
    expect(await invoke("find_duplicate_orgs", { includeLocalOnly: true })).toMatchObject({ total: 1 });

    const plan = { primaryOrgId: kept.id, secondaryOrgIds: [hidden.id], dryRun: true };
    expect(await invoke("merge_orgs", plan)).toEqual({
      primaryOrgId: kept.id, merged: [{ orgId: hidden.id, status: "merged", scope: "local_only" }], dryRun: true,
      redacted: true, message: expect.any(String),
    });
    expect(await invoke("merge_orgs", { ...plan, includeLocalOnly: true })).toMatchObject({ merged: [{ name: "Quiet Works Bakery" }] });
  });
});

it("the email pattern tools name a private address only with the flag", async () => {
  const org = createOrg({ name: "Acme", domain: "acme.example" });
  for (const [name, scope] of [["Kim Park", "local_only"], ["Lou Reed", "shared"]] as const) {
    const person = createContact({ name });
    createContactEmployment({ contactId: person.id, orgId: org.id, source: "test" });
    const value = `${name.toLowerCase().replace(" ", ".")}@acme.example`;
    createContactChannel({ contactId: person.id, channelType: "email", value, isVerified: true, scope, source: "import:test" });
  }
  const answers = [
    await invoke("infer_org_email_pattern", { orgId: org.id }),
    await invoke("set_org_email_pattern", { orgId: org.id, pattern: "{first}.{last}", evidenceUrl: "https://acme.example/team" }),
    await invoke("infer_org_email_pattern", { orgId: org.id }),
    await invoke("get_org_email_intelligence", { orgId: org.id }),
  ];
  for (const answer of answers) {
    expect(answer).toMatchObject({ verifiedAnchorCount: 1, selected: { pattern: "{first}.{last}" } });
    expect(JSON.stringify(answer)).not.toContain("kim.park");
  }
  expect(JSON.stringify(answers[3])).toContain("lou.reed@acme.example");
  expect(JSON.stringify(answers[3])).toContain("https://acme.example/team");
  const all = await invoke("get_org_email_intelligence", { orgId: org.id, includeLocalOnly: true });
  expect(all).toMatchObject({ verifiedAnchorCount: 2 });
  expect(JSON.stringify(all)).toContain("kim.park@acme.example");
});

describe("answers about a contact at a private company", () => {
  function company() {
    const org = createOrg({ name: SECRET });
    makePrivate(org.id);
    return org;
  }

  it("create_contact doesn't name it for a new contact, for an existing one, or for a known email", async () => {
    company();
    const account = { platform: "x", platformUserId: "samode77", email: "sam@example.com" };
    const first = await invoke("create_contact", { name: "Sam Ode", company: SECRET, ...account });
    expect(first.isExisting).toBe(false);
    const again = await invoke("create_contact", { name: "Sam Ode", ...account });
    expect(again.isExisting).toBe(true);
    const known = await invoke("create_contact", { name: "Alex Kern", email: "sam@example.com" });
    for (const answer of [first, again, known]) expect(JSON.stringify(answer)).not.toContain(SECRET);
  });

  it("update_org doesn't return it in full", async () => {
    const org = company();
    const answer = await invoke("update_org", { orgId: org.id, industry: "Tea" });
    expect(answer).toMatchObject({ org: { id: org.id, redacted: true }, fieldsUpdated: ["industry"] });
    expect(JSON.stringify(answer)).not.toContain(SECRET);
  });

  it("query_contacts finds nobody by a private address, title or company", async () => {
    const org = company();
    const person = createContact({ name: "Subject" });
    createContactEmployment({ contactId: person.id, orgId: org.id, title: "Taster", source: "test" });
    createContactChannel({ contactId: person.id, channelType: "email", value: "quiet@example.com", scope: "local_only", source: "test" });
    for (const input of [{ email: "quiet@example.com" }, { search: "quiet@" }, { search: "Taster" }, { search: SECRET }]) {
      expect(await invoke("query_contacts", input)).toMatchObject({ total: 0 });
      expect(await invoke("query_contacts", { ...input, includeLocalOnly: true })).toMatchObject({ total: 1 });
    }
  });
});
