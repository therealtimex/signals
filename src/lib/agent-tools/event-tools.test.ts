import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { POST as invokeRoute } from "@/app/api/agent-tools/invoke/route";
import { createContact } from "@/lib/db/queries/contacts";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createOrg } from "@/lib/db/queries/orgs";
import { upsertEvent } from "@/lib/db/queries/events";
import { upsertNiche } from "@/lib/db/queries/niches";
import { getContactArppSchema } from "@/lib/agent-tools/schemas";
import { queryEventMembersSchema, queryEventsSchema } from "@/lib/agent-tools/graph-schemas";
import { EVENT_PHASES, EVENT_PROVIDERS, EVENT_ROLES, EVENT_STATUSES } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

// #564 acceptance: an agent can create an event, link contacts and orgs to it with typed edges, and
// query the event's members with one tool call.

async function invoke(tool: string, input: object) {
  const response = await invokeRoute(
    new NextRequest("http://localhost/api/agent-tools/invoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "localhost" },
      body: JSON.stringify({ tool, input }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

async function ok(tool: string, input: object) {
  const { status, body } = await invoke(tool, input);
  expect(status, `${tool}: ${JSON.stringify(body)}`).toBe(200);
  return body.result;
}

/** An error response: the HTTP status and the error code are both part of the contract. */
async function fails(tool: string, input: object, code: string, status: number) {
  const { status: actual, body } = await invoke(tool, input);
  expect(body.success, JSON.stringify(body)).toBe(false);
  expect(body.code, JSON.stringify(body)).toBe(code);
  expect(actual, `${tool} ${code}: ${JSON.stringify(body)}`).toBe(status);
  return body as { error: string };
}

describe("event agent tools (#564)", () => {
  beforeEach(() => resetCoreTables());

  it("meets the acceptance: create an event, link contacts and orgs by role, list the members in one call", async () => {
    const event = await ok("upsert_event", {
      name: "HackwithBay 4.0",
      startsAt: 1_800_000_000,
      venue: "Fort Mason",
      provider: "luma",
      sourceUrl: "https://lu.ma/hwb4?utm_source=newsletter",
    });
    expect(event).toMatchObject({ created: true, sourceUrl: "https://lu.ma/hwb4", provider: "luma" });

    const ann = createContact({ name: "Ann" });
    const bob = createContact({ name: "Bob" });
    const acme = createOrg({ name: "Acme", source: "test" });
    for (const [srcType, srcId, edgeType] of [
      ["contact", ann.id, "registered_for"],
      ["contact", ann.id, "attended"],
      ["contact", bob.id, "spoke_at"],
      ["org", acme.id, "organized"],
    ]) {
      await ok("upsert_edge", { srcType, srcId, dstType: "event", dstId: event.id, edgeType });
    }

    const members = await ok("query_event_members", { eventId: event.id });
    expect(members.total).toBe(3);
    expect(members.event).toMatchObject({ id: event.id, organizers: [{ id: acme.id, name: "Acme" }] });
    expect(members.members).toEqual([
      expect.objectContaining({ type: "org", id: acme.id, roles: ["organized"] }),
      expect.objectContaining({ type: "contact", id: bob.id, roles: ["spoke_at"] }),
      expect.objectContaining({ type: "contact", id: ann.id, roles: ["attended", "registered_for"] }),
    ]);

    const listed = await ok("query_events", { search: "hackwith" });
    expect(listed.events).toEqual([
      expect.objectContaining({ id: event.id, roleCounts: expect.objectContaining({ registered_for: 1, attended: 1, spoke_at: 1, organized: 1 }) }),
    ]);
  });

  describe("upsert_event", () => {
    it("updates the event its sourceUrl already belongs to, and refuses that URL for another id", async () => {
      const first = await ok("upsert_event", { name: "Summit", sourceUrl: "https://lu.ma/summit" });
      const again = await ok("upsert_event", { name: "Summit 2026", sourceUrl: "https://LU.MA/summit/#about" });
      expect(again).toMatchObject({ id: first.id, created: false, name: "Summit 2026" });

      const other = await ok("upsert_event", { name: "Other" });
      const refused = await fails("upsert_event", { id: other.id, sourceUrl: "https://lu.ma/summit" }, "VALIDATION_ERROR", 400);
      expect(refused.error).toContain(first.id);
    });

    it("refuses an unknown provider, naming the allowed values and 'other'", async () => {
      const refused = await fails("upsert_event", { name: "Summit", provider: "tito" }, "VALIDATION_ERROR", 400);
      // Schema errors carry the field's message in details.fieldErrors, as for every tool.
      expect(JSON.stringify(refused)).toContain('provider must be one of luma, eventbrite, meetup, other; use \\"other\\"');
    });

    it("refuses an end before the start, and an unknown id", async () => {
      await fails("upsert_event", { name: "Summit", startsAt: 100, endsAt: 99 }, "VALIDATION_ERROR", 400);
      await fails("upsert_event", { id: "no-such-event", name: "X" }, "NOT_FOUND", 404);
      await fails("upsert_event", {}, "VALIDATION_ERROR", 400);
    });
  });

  describe("upsert_edge into and out of events", () => {
    it("refuses any edge out of an event", async () => {
      const event = upsertEvent({ name: "Summit" }).event;
      const ann = createContact({ name: "Ann" });
      const refused = await fails(
        "upsert_edge",
        { srcType: "event", srcId: event.id, dstType: "contact", dstId: ann.id, edgeType: "attended" },
        "VALIDATION_ERROR",
        400,
      );
      expect(refused.error).toMatch(/No edge starts at an event/);
    });

    it.each([
      ["contact", "sponsored", /registered_for, attended, spoke_at, judged/],
      ["contact", "belongs_to_niche", /registered_for, attended, spoke_at, judged/],
      ["org", "attended", /sponsored, organized/],
      ["niche", "targets", /can't link to an event/],
    ])("refuses a %s → event %s edge", async (srcType, edgeType, message) => {
      const event = upsertEvent({ name: "Summit" }).event;
      const srcId =
        srcType === "contact"
          ? createContact({ name: "Ann" }).id
          : srcType === "org"
            ? createOrg({ name: "Acme", source: "test" }).id
            : upsertNiche({ name: "Cohort" }).id;
      const refused = await fails("upsert_edge", { srcType, srcId, dstType: "event", dstId: event.id, edgeType }, "VALIDATION_ERROR", 400);
      expect(refused.error).toMatch(message);
    });

    it("lets a goal target one event, and refuses a second through upsert_edge", async () => {
      const goal = await ok("upsert_goal", { name: "Meet attendees", goalType: "lead_generation", targetValue: 10, unit: "meetings" });
      const first = upsertEvent({ name: "First" }).event;
      const second = upsertEvent({ name: "Second" }).event;

      await ok("upsert_edge", { srcType: "goal", srcId: goal.id, dstType: "event", dstId: first.id, edgeType: "targets" });
      const refused = await fails(
        "upsert_edge",
        { srcType: "goal", srcId: goal.id, dstType: "event", dstId: second.id, edgeType: "targets" },
        "CONFLICT",
        409,
      );
      expect(refused.error).toMatch(/already targets another event/);
      expect((await ok("query_goals", {})).goals[0]).toMatchObject({ id: goal.id, eventIds: [first.id], nicheIds: [] });
    });
  });

  describe("upsert_goal eventId", () => {
    it("links, replaces and removes the goal's event, independently of its niche", async () => {
      const niche = upsertNiche({ name: "Cohort" });
      const first = upsertEvent({ name: "First" }).event;
      const second = upsertEvent({ name: "Second" }).event;

      const goal = await ok("upsert_goal", {
        name: "Meet attendees",
        goalType: "lead_generation",
        targetValue: 10,
        unit: "meetings",
        nicheId: niche.id,
        eventId: first.id,
      });
      expect(goal).toMatchObject({ nicheIds: [niche.id], eventIds: [first.id] });

      expect(await ok("upsert_goal", { id: goal.id, eventId: second.id })).toMatchObject({
        nicheIds: [niche.id],
        eventIds: [second.id],
      });
      expect(await ok("upsert_goal", { id: goal.id, eventId: null })).toMatchObject({ nicheIds: [niche.id], eventIds: [] });
      await fails("upsert_goal", { id: goal.id, eventId: "no-such-event" }, "NOT_FOUND", 404);
    });
  });

  it("query_event_members answers 'people at the event who work or worked at org Y' in one call", async () => {
    const event = upsertEvent({ name: "Summit" }).event;
    const acme = createOrg({ name: "Acme", source: "test" });
    const now = createContact({ name: "Now at Acme" });
    const before = createContact({ name: "Was at Acme" });
    const never = createContact({ name: "Never at Acme" });
    createContactEmployment({ contactId: now.id, orgId: acme.id, isCurrent: true, title: "CTO", source: "test" });
    createContactEmployment({ contactId: before.id, orgId: acme.id, isCurrent: false, source: "test" });
    for (const contact of [now, before, never]) {
      upsertGraphEdge({ srcType: "contact", srcId: contact.id, dstType: "event", dstId: event.id, edgeType: "attended" });
    }

    const names = async (employment?: string) =>
      (await ok("query_event_members", { eventId: event.id, orgId: acme.id, ...(employment ? { employment } : {}) })).members
        .map((member: { name: string }) => member.name)
        .sort();
    expect(await names("current")).toEqual(["Now at Acme"]);
    expect(await names("past")).toEqual(["Was at Acme"]);
    expect(await names()).toEqual(["Now at Acme", "Was at Acme"]);

    await fails("query_event_members", { eventId: event.id, employment: "current" }, "VALIDATION_ERROR", 400);
    await fails("query_event_members", { eventId: event.id, orgId: acme.id, memberType: "org" }, "VALIDATION_ERROR", 400);
    await fails("query_event_members", { eventId: "no-such-event" }, "NOT_FOUND", 404);
  });

  it("delete_event removes the event and its links, and says so", async () => {
    const event = upsertEvent({ name: "Summit" }).event;
    const ann = createContact({ name: "Ann" });
    upsertGraphEdge({ srcType: "contact", srcId: ann.id, dstType: "event", dstId: event.id, edgeType: "attended" });

    expect(await ok("delete_event", { id: event.id })).toMatchObject({ deleted: true, edgesRemoved: 1 });
    expect(await ok("query_events", { id: event.id })).toMatchObject({ total: 0 });
    expect(await ok("get_contact", { contactId: ann.id })).toMatchObject({ events: [], eventsTotal: 0 });
    await fails("delete_event", { id: event.id }, "NOT_FOUND", 404);
  });

  it("get_contact lists at most 50 events, newest first, with the full count", async () => {
    const ann = createContact({ name: "Ann" });
    for (let i = 0; i < 52; i++) {
      const event = upsertEvent({ name: `Event ${i}`, startsAt: 1_700_000_000 + i * 86_400 }).event;
      upsertGraphEdge({ srcType: "contact", srcId: ann.id, dstType: "event", dstId: event.id, edgeType: "attended" });
    }

    const contact = await ok("get_contact", { contactId: ann.id });
    expect(contact.eventsTotal).toBe(52);
    expect(contact.events).toHaveLength(50);
    expect(contact.events[0]).toMatchObject({ name: "Event 51", roles: ["attended"], phase: "past" });
    expect(contact.events[49].name).toBe("Event 2");
  });

  it("leaves local_only roles out of query_event_members, its event's roleCounts and get_contact unless includeLocalOnly", async () => {
    const event = upsertEvent({ name: "Summit" }).event;
    const privateEvent = upsertEvent({ name: "Private", scope: "local_only" }).event;
    const ann = createContact({ name: "Ann" });
    const bob = createContact({ name: "Bob" });
    upsertGraphEdge({ srcType: "contact", srcId: ann.id, dstType: "event", dstId: event.id, edgeType: "attended" });
    upsertGraphEdge({ srcType: "contact", srcId: bob.id, dstType: "event", dstId: event.id, edgeType: "attended", scope: "local_only" });
    upsertGraphEdge({ srcType: "contact", srcId: ann.id, dstType: "event", dstId: privateEvent.id, edgeType: "attended" });

    const shared = await ok("query_event_members", { eventId: event.id });
    expect(shared.total).toBe(1);
    expect(shared.event.roleCounts.attended).toBe(shared.total);
    const all = await ok("query_event_members", { eventId: event.id, includeLocalOnly: true });
    expect(all.total).toBe(2);
    expect(all.event.roleCounts.attended).toBe(all.total);

    expect(await ok("get_contact", { contactId: ann.id })).toMatchObject({ eventsTotal: 1, events: [{ name: "Summit" }] });
    const annAll = await ok("get_contact", { contactId: ann.id, includeLocalOnly: true });
    expect(annAll.eventsTotal).toBe(2);
    expect(annAll.events).toHaveLength(2);
    // get_contact_arpp takes the flag for channels and employments; it doesn't list events, so its text names none.
    expect(getContactArppSchema.shape.includeLocalOnly.description).not.toContain("event");
  });

  it("treats a local_only event like query_events does: query_event_members needs includeLocalOnly", async () => {
    const privateEvent = upsertEvent({ name: "Private", scope: "local_only" }).event;
    const ann = createContact({ name: "Ann" });
    upsertGraphEdge({ srcType: "contact", srcId: ann.id, dstType: "event", dstId: privateEvent.id, edgeType: "attended", scope: "local_only" });

    expect(await ok("query_events", { id: privateEvent.id })).toMatchObject({ total: 0 });
    const hidden = await fails("query_event_members", { eventId: privateEvent.id }, "NOT_FOUND", 404);
    expect(hidden.error).toMatch(/includeLocalOnly/);
    expect(await ok("query_event_members", { eventId: privateEvent.id, includeLocalOnly: true })).toMatchObject({
      total: 1,
      event: { id: privateEvent.id, scope: "local_only", roleCounts: expect.objectContaining({ attended: 1 }) },
    });
  });

  it("takes its role, phase, provider and status values from the lists beside the events table", () => {
    expect(queryEventMembersSchema.shape.roles.unwrap().element.options).toEqual([...EVENT_ROLES]);
    expect(queryEventsSchema.shape.phase.unwrap().options).toEqual([...EVENT_PHASES]);
    expect(queryEventsSchema.shape.provider.unwrap().options).toEqual([...EVENT_PROVIDERS]);
    expect(queryEventsSchema.shape.status.unwrap().options).toEqual([...EVENT_STATUSES]);
  });

  it("query_graph walks from a contact to its events", async () => {
    const event = upsertEvent({ name: "Summit" }).event;
    const ann = createContact({ name: "Ann" });
    upsertGraphEdge({ srcType: "contact", srcId: ann.id, dstType: "event", dstId: event.id, edgeType: "spoke_at" });

    const graph = await ok("query_graph", { nodeType: "event", nodeId: event.id });
    expect(JSON.stringify(graph)).toContain(ann.id);
  });
});
