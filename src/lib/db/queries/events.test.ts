import { beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contacts, goals, graphEdges, orgs } from "@/lib/db/schema";
import { createContact } from "@/lib/db/queries/contacts";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createGoal } from "@/lib/db/queries/goals";
import { nodeExists, upsertGraphEdge } from "@/lib/db/queries/graph";
import { createOrg } from "@/lib/db/queries/orgs";
import { runGraphIntegrityJob } from "@/lib/db/graph-integrity";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";
import {
  EVENT_DEFAULT_LIVE_SECONDS,
  EventNotFoundError,
  EventValidationError,
  deleteEvent,
  eventPhase,
  listContactEvents,
  listEventMembers,
  listEvents,
  normalizeEventSourceUrl,
  summarizeEvent,
  upsertEvent,
} from "./events";

const T = 1_800_000_000;

function role(srcType: "contact" | "org", srcId: string, eventId: string, edgeType: string) {
  return upsertGraphEdge({ srcType, srcId, dstType: "event", dstId: eventId, edgeType, source: "test" });
}

function eventEdges(eventId: string) {
  return db.select().from(graphEdges).where(and(eq(graphEdges.dstType, "event"), eq(graphEdges.dstId, eventId))).all();
}

describe("eventPhase", () => {
  it("is unscheduled without a start", () => {
    expect(eventPhase({ startsAt: null, endsAt: null }, T)).toBe("unscheduled");
  });

  it("is upcoming until the start, live from the start until the end, past from the end", () => {
    const event = { startsAt: T, endsAt: T + 3_600 };
    expect(eventPhase(event, T - 1)).toBe("upcoming");
    expect(eventPhase(event, T)).toBe("live");
    expect(eventPhase(event, T + 3_599)).toBe("live");
    expect(eventPhase(event, T + 3_600)).toBe("past");
  });

  it("without an end, is live for 24 hours from the start", () => {
    const event = { startsAt: T, endsAt: null };
    expect(eventPhase(event, T + EVENT_DEFAULT_LIVE_SECONDS - 1)).toBe("live");
    expect(eventPhase(event, T + EVENT_DEFAULT_LIVE_SECONDS)).toBe("past");
  });
});

describe("normalizeEventSourceUrl", () => {
  it.each([
    ["HTTPS://Lu.MA/HackwithBay-4", "https://lu.ma/HackwithBay-4"],
    ["https://lu.ma/hwb4/", "https://lu.ma/hwb4"],
    ["https://lu.ma/hwb4#tickets", "https://lu.ma/hwb4"],
    ["https://lu.ma/hwb4?utm_source=x&tk=abc&UTM_Campaign=y", "https://lu.ma/hwb4?tk=abc"],
    ["https://lu.ma:443/hwb4?utm_medium=email", "https://lu.ma/hwb4"],
    ["  https://www.eventbrite.com/e/Summit-2026/  ", "https://www.eventbrite.com/e/Summit-2026"],
    ["https://lu.ma/", "https://lu.ma"],
  ])("normalizes %j to %j", (raw, normalized) => {
    expect(normalizeEventSourceUrl(raw)).toBe(normalized);
  });

  it("refuses a non-URL and a non-http(s) URL", () => {
    expect(() => normalizeEventSourceUrl("lu.ma/hwb4")).toThrow(EventValidationError);
    expect(() => normalizeEventSourceUrl("ftp://lu.ma/hwb4")).toThrow(/http\(s\)/);
  });
});

describe("events", () => {
  beforeEach(() => resetCoreTables());

  describe("upsertEvent", () => {
    it("reports a sourceUrl another writer took between the check and the insert as a validation error", () => {
      // Another process inserting the same URL at the same moment: a temp trigger plays that writer,
      // so the insert hits the partial UNIQUE index after the lookup found nothing.
      db.run(sql.raw(`CREATE TEMP TRIGGER events_race BEFORE INSERT ON events WHEN NEW.id <> 'racer'
        BEGIN INSERT INTO events (id, name, source_url) VALUES ('racer', 'Racer', NEW.source_url); END`));
      try {
        expect(() => upsertEvent({ name: "Summit", sourceUrl: "https://lu.ma/race" })).toThrow(EventValidationError);
        expect(() => upsertEvent({ name: "Summit", sourceUrl: "https://lu.ma/race" })).toThrow(
          /sourceUrl https:\/\/lu\.ma\/race was just taken by another event; retry/,
        );
      } finally {
        db.run(sql.raw("DROP TRIGGER IF EXISTS events_race"));
      }
      expect(upsertEvent({ name: "Summit", sourceUrl: "https://lu.ma/race" }).created).toBe(true);
    });

    it("creates an event, then updates the same one when its sourceUrl comes again", () => {
      const first = upsertEvent({ name: "HackwithBay 4.0", sourceUrl: "https://lu.ma/hwb4?utm_source=x", provider: "luma" });
      expect(first.created).toBe(true);
      expect(first.event.sourceUrl).toBe("https://lu.ma/hwb4");

      const again = upsertEvent({ name: "HackwithBay 4", sourceUrl: "https://LU.MA/hwb4/", venue: "SF" });
      expect(again.created).toBe(false);
      expect(again.event).toMatchObject({ id: first.event.id, name: "HackwithBay 4", venue: "SF", provider: "luma" });
    });

    it("refuses an id together with a sourceUrl another event holds, and names that event", () => {
      const a = upsertEvent({ name: "A", sourceUrl: "https://lu.ma/a" }).event;
      const b = upsertEvent({ name: "B", sourceUrl: "https://lu.ma/b" }).event;

      expect(() => upsertEvent({ id: b.id, sourceUrl: "https://lu.ma/a/" })).toThrow(
        new RegExp(`already belongs to event ${a.id} \\("A"\\)`),
      );
      expect(upsertEvent({ id: b.id }).event.sourceUrl).toBe("https://lu.ma/b");
    });

    it("refuses an end before the start, and an end without a start", () => {
      expect(() => upsertEvent({ name: "X", startsAt: T, endsAt: T - 1 })).toThrow(/endsAt .* is before startsAt/);
      expect(() => upsertEvent({ name: "X", endsAt: T })).toThrow(/endsAt needs a startsAt/);
      const event = upsertEvent({ name: "X", startsAt: T, endsAt: T }).event;
      expect(() => upsertEvent({ id: event.id, startsAt: T + 10 })).toThrow(EventValidationError);
    });

    it("keeps omitted fields, clears a null one, and refuses an unknown id", () => {
      const event = upsertEvent({ name: "X", venue: "Hall A", startsAt: T }).event;
      const updated = upsertEvent({ id: event.id, venue: null }).event;
      expect(updated).toMatchObject({ name: "X", venue: null, startsAt: T });
      expect(() => upsertEvent({ id: "no-such-event", name: "Y" })).toThrow(EventNotFoundError);
    });
  });

  describe("listEvents", () => {
    it("filters by phase at the boundaries and reports cancelled next to the phase", () => {
      const upcoming = upsertEvent({ name: "Upcoming", startsAt: T + 1 }).event;
      const live = upsertEvent({ name: "Live", startsAt: T - EVENT_DEFAULT_LIVE_SECONDS + 1 }).event;
      const past = upsertEvent({ name: "Past", startsAt: T - EVENT_DEFAULT_LIVE_SECONDS, status: "cancelled" }).event;
      const unscheduled = upsertEvent({ name: "Someday" }).event;

      const ids = (phase: "upcoming" | "live" | "past" | "unscheduled") =>
        listEvents({ phase, now: T }).data.map((event) => event.id);
      expect(ids("upcoming")).toEqual([upcoming.id]);
      expect(ids("live")).toEqual([live.id]);
      expect(ids("past")).toEqual([past.id]);
      expect(ids("unscheduled")).toEqual([unscheduled.id]);
      expect(listEvents({ now: T, status: "cancelled" }).data).toEqual([
        expect.objectContaining({ id: past.id, phase: "past", status: "cancelled" }),
      ]);
    });

    it("searches the name and venue, folded beyond ASCII", () => {
      const event = upsertEvent({ name: "Đà Nẵng AI Summit", venue: "Fort Mason Pavilion" }).event;
      upsertEvent({ name: "Other" });
      expect(listEvents({ search: "đà nẵng" }).data.map((e) => e.id)).toEqual([event.id]);
      expect(listEvents({ search: "MASON" }).data.map((e) => e.id)).toEqual([event.id]);
    });

    it("matches nothing for a search that folds to blank, and filters nothing for a blank one (PR #597 review)", () => {
      upsertEvent({ name: "Hawaiʻi Builders Day", venue: "Honolulu Hall" });
      upsertEvent({ name: "Other Meetup" });
      for (const search of ["\u02bb", "\u02bb\u02bb", "\u02bb \u02bb", " \u02bb "]) {
        expect(listEvents({ search }), JSON.stringify(search)).toEqual({ data: [], total: 0 });
      }
      for (const search of ["", "   "]) {
        expect(listEvents({ search }).total, JSON.stringify(search)).toBe(2);
      }
    });

    it("counts members per role and lists organizers from organized edges", () => {
      const event = upsertEvent({ name: "Summit" }).event;
      const ann = createContact({ name: "Ann" });
      const bob = createContact({ name: "Bob" });
      const acme = createOrg({ name: "Acme", source: "test" });
      const beta = createOrg({ name: "Beta", source: "test" });
      role("contact", ann.id, event.id, "registered_for");
      role("contact", ann.id, event.id, "attended");
      role("contact", bob.id, event.id, "registered_for");
      role("org", acme.id, event.id, "organized");
      role("org", beta.id, event.id, "organized");
      role("org", beta.id, event.id, "sponsored");

      const [summary] = listEvents({ id: event.id }).data;
      expect(summary.roleCounts).toEqual({ registered_for: 2, attended: 1, spoke_at: 0, judged: 0, sponsored: 1, organized: 2 });
      expect(summary.organizers.map((org) => org.name)).toEqual(["Acme", "Beta"]);
    });
  });

  describe("listEventMembers", () => {
    it("returns one row per member with all its roles, strongest role first, then by name", () => {
      const event = upsertEvent({ name: "Summit" }).event;
      const zed = createContact({ name: "Zed" });
      const amy = createContact({ name: "Amy" });
      const sam = createContact({ name: "Sam" });
      const acme = createOrg({ name: "Acme", source: "test" });
      role("contact", zed.id, event.id, "registered_for");
      role("contact", amy.id, event.id, "registered_for");
      role("contact", sam.id, event.id, "registered_for");
      role("contact", sam.id, event.id, "spoke_at");
      role("org", acme.id, event.id, "sponsored");

      const { total, members } = listEventMembers({ eventId: event.id });
      expect(total).toBe(4);
      expect(members.map((m) => [m.name, m.roles])).toEqual([
        ["Acme", ["sponsored"]],
        ["Sam", ["spoke_at", "registered_for"]],
        ["Amy", ["registered_for"]],
        ["Zed", ["registered_for"]],
      ]);
      expect(listEventMembers({ eventId: event.id, roles: ["spoke_at"] }).members.map((m) => m.name)).toEqual(["Sam"]);
      expect(listEventMembers({ eventId: event.id, memberType: "org" }).members.map((m) => m.name)).toEqual(["Acme"]);
      expect(listEventMembers({ eventId: event.id, page: 2, pageSize: 3 }).members.map((m) => m.name)).toEqual(["Zed"]);
    });

    it("answers 'people at the event who work, or worked, at org Y': current = a current employment or a legacy works_at edge; past = ended and none current", () => {
      const event = upsertEvent({ name: "Summit" }).event;
      const acme = createOrg({ name: "Acme", source: "test" });
      const other = createOrg({ name: "Other", source: "test" });
      const current = createContact({ name: "Current" });
      const former = createContact({ name: "Former" });
      const both = createContact({ name: "Rehired" });
      const legacy = createContact({ name: "Legacy" });
      const elsewhere = createContact({ name: "Elsewhere" });
      const absent = createContact({ name: "Not at the event" });
      createContactEmployment({ contactId: current.id, orgId: acme.id, isCurrent: true, title: "CTO", source: "test" });
      createContactEmployment({ contactId: former.id, orgId: acme.id, isCurrent: false, endedAt: T, source: "test" });
      createContactEmployment({ contactId: both.id, orgId: acme.id, isCurrent: false, endedAt: T, source: "test" });
      createContactEmployment({ contactId: both.id, orgId: acme.id, isCurrent: true, source: "test" });
      upsertGraphEdge({ srcType: "contact", srcId: legacy.id, dstType: "org", dstId: acme.id, edgeType: "works_at", source: "test" });
      createContactEmployment({ contactId: elsewhere.id, orgId: other.id, isCurrent: true, source: "test" });
      createContactEmployment({ contactId: absent.id, orgId: acme.id, isCurrent: true, source: "test" });
      for (const c of [current, former, both, legacy, elsewhere]) role("contact", c.id, event.id, "attended");

      const names = (employment: "current" | "past" | "any") =>
        listEventMembers({ eventId: event.id, orgId: acme.id, employment }).members.map((m) => m.name).sort();
      expect(names("current")).toEqual(["Current", "Legacy", "Rehired"]);
      expect(names("past")).toEqual(["Former"]);
      expect(names("any")).toEqual(["Current", "Former", "Legacy", "Rehired"]);

      const [cto] = listEventMembers({ eventId: event.id, orgId: acme.id, employment: "current" }).members;
      expect(cto).toMatchObject({ name: "Current", employmentAtOrg: { title: "CTO", isCurrent: true } });
      expect(() => listEventMembers({ eventId: event.id, orgId: acme.id, memberType: "org" })).toThrow(EventValidationError);
    });
  });

  describe("listContactEvents", () => {
    it("lists the contact's events newest first with its roles, bounded, with the full count", () => {
      const ann = createContact({ name: "Ann" });
      const older = upsertEvent({ name: "Older", startsAt: T - 100 }).event;
      const newer = upsertEvent({ name: "Newer", startsAt: T }).event;
      role("contact", ann.id, older.id, "registered_for");
      role("contact", ann.id, newer.id, "registered_for");
      role("contact", ann.id, newer.id, "judged");

      expect(listContactEvents(ann.id, { now: T })).toEqual({
        total: 2,
        events: [
          expect.objectContaining({ eventId: newer.id, phase: "live", roles: ["judged", "registered_for"] }),
          expect.objectContaining({ eventId: older.id, roles: ["registered_for"] }),
        ],
      });
      expect(listContactEvents(ann.id, { limit: 1 })).toMatchObject({ total: 2, events: [{ eventId: newer.id }] });
    });
  });

  describe("local_only records stay out unless includeLocalOnly (lead r11)", () => {
    it("filters role edges in members, counts and organizers alike, so totals match the list", () => {
      const event = upsertEvent({ name: "Summit" }).event;
      const shared = createContact({ name: "Shared" });
      const hidden = createContact({ name: "Hidden" });
      const acme = createOrg({ name: "Acme", source: "test" });
      role("contact", shared.id, event.id, "attended");
      upsertGraphEdge({ srcType: "contact", srcId: hidden.id, dstType: "event", dstId: event.id, edgeType: "attended", scope: "local_only" });
      upsertGraphEdge({ srcType: "org", srcId: acme.id, dstType: "event", dstId: event.id, edgeType: "organized", scope: "local_only" });

      const byDefault = listEventMembers({ eventId: event.id });
      expect(byDefault).toMatchObject({ total: 1, members: [expect.objectContaining({ name: "Shared" })] });
      const [listed] = listEvents().data;
      expect(listed.roleCounts).toMatchObject({ attended: 1, organized: 0 });
      expect(listed.organizers).toEqual([]);
      expect(summarizeEvent(event).roleCounts.attended).toBe(byDefault.total);

      const all = listEventMembers({ eventId: event.id, includeLocalOnly: true });
      expect(all.total).toBe(3);
      const [listedAll] = listEvents({ includeLocalOnly: true }).data;
      expect(listedAll.roleCounts).toMatchObject({ attended: 2, organized: 1 });
      expect(listedAll.organizers).toEqual([{ id: acme.id, name: "Acme" }]);
      expect(summarizeEvent(event, undefined, { includeLocalOnly: true }).roleCounts.attended).toBe(2);
    });

    it("judges employment at orgId by shared employments and works_at edges only, by default", () => {
      const event = upsertEvent({ name: "Summit" }).event;
      const acme = createOrg({ name: "Acme", source: "test" });
      const privateJob = createContact({ name: "Private job" });
      const privateEdge = createContact({ name: "Private works_at" });
      createContactEmployment({ contactId: privateJob.id, orgId: acme.id, isCurrent: true, scope: "local_only", source: "test" });
      upsertGraphEdge({ srcType: "contact", srcId: privateEdge.id, dstType: "org", dstId: acme.id, edgeType: "works_at", scope: "local_only" });
      for (const c of [privateJob, privateEdge]) role("contact", c.id, event.id, "attended");

      expect(listEventMembers({ eventId: event.id, orgId: acme.id }).total).toBe(0);
      const all = listEventMembers({ eventId: event.id, orgId: acme.id, includeLocalOnly: true });
      expect(all.members.map((m) => m.name).sort()).toEqual(["Private job", "Private works_at"]);
    });

    it("leaves a contact's local_only events and roles out of events and eventsTotal by default", () => {
      const ann = createContact({ name: "Ann" });
      const open = upsertEvent({ name: "Open", startsAt: T }).event;
      const privateEvent = upsertEvent({ name: "Private event", startsAt: T, scope: "local_only" }).event;
      const privateRoleEvent = upsertEvent({ name: "Private role", startsAt: T }).event;
      role("contact", ann.id, open.id, "attended");
      role("contact", ann.id, privateEvent.id, "attended");
      upsertGraphEdge({ srcType: "contact", srcId: ann.id, dstType: "event", dstId: privateRoleEvent.id, edgeType: "attended", scope: "local_only" });

      const byDefault = listContactEvents(ann.id);
      expect(byDefault.total).toBe(1);
      expect(byDefault.events.map((e) => e.name)).toEqual(["Open"]);
      const all = listContactEvents(ann.id, { includeLocalOnly: true });
      expect(all.total).toBe(3);
      expect(all.events).toHaveLength(3);
    });
  });

  describe("deleteEvent", () => {
    it("removes the event and every edge touching it, and nothing else", () => {
      const event = upsertEvent({ name: "Summit" }).event;
      const keep = upsertEvent({ name: "Other" }).event;
      const ann = createContact({ name: "Ann" });
      const acme = createOrg({ name: "Acme", source: "test" });
      const goal = createGoal({ name: "Meet attendees", goalType: "lead_generation", targetValue: 10, currentValue: 0, unit: "meetings" });
      role("contact", ann.id, event.id, "attended");
      role("org", acme.id, event.id, "sponsored");
      role("contact", ann.id, keep.id, "attended");
      upsertGraphEdge({ srcType: "goal", srcId: goal.id, dstType: "event", dstId: event.id, edgeType: "targets", source: "test" });

      expect(deleteEvent(event.id)).toEqual({ deleted: true, edgesRemoved: 3 });
      expect(nodeExists("event", event.id)).toBe(false);
      expect(db.select().from(graphEdges).where(eq(graphEdges.dstId, event.id)).all()).toEqual([]);
      expect(eventEdges(keep.id)).toHaveLength(1);
      expect(db.select().from(contacts).where(eq(contacts.id, ann.id)).get()).toBeDefined();
      expect(db.select().from(orgs).where(eq(orgs.id, acme.id)).get()).toBeDefined();
      expect(db.select().from(goals).where(eq(goals.id, goal.id)).get()).toBeDefined();
      expect(deleteEvent(event.id)).toEqual({ deleted: false, edgesRemoved: 0 });
    });
  });

  it("keeps event edges through the boot integrity repair", () => {
    const event = upsertEvent({ name: "Summit" }).event;
    const ann = createContact({ name: "Ann" });
    // Written straight to the table, so only the repair's own endpoint check decides its fate.
    db.insert(graphEdges)
      .values({ id: "edge-ann-attended", srcType: "contact", srcId: ann.id, dstType: "event", dstId: event.id, edgeType: "attended" })
      .run();

    const report = runGraphIntegrityJob({ repair: true });

    expect(report.issues.filter((issue) => issue.nodeType === "event")).toEqual([]);
    expect(eventEdges(event.id)).toHaveLength(1);
  });

  describe("merges move event roles", () => {
    it("re-points a merged contact's roles to the survivor, dropping an exact duplicate role", () => {
      const event = upsertEvent({ name: "Summit" }).event;
      const survivor = createContact({ name: "Ann Lee" });
      const duplicate = createContact({ name: "Ann Lee" });
      role("contact", survivor.id, event.id, "registered_for");
      role("contact", duplicate.id, event.id, "registered_for");
      role("contact", duplicate.id, event.id, "spoke_at");

      mergeContacts({ primaryContactId: survivor.id, secondaryContactIds: [duplicate.id] });

      expect(listEventMembers({ eventId: event.id }).members).toEqual([
        expect.objectContaining({ id: survivor.id, roles: ["spoke_at", "registered_for"] }),
      ]);
      expect(eventEdges(event.id).filter((edge) => edge.srcId === duplicate.id)).toEqual([]);
    });

    it("re-points a merged org's roles to the survivor, dropping an exact duplicate role", () => {
      const event = upsertEvent({ name: "Summit" }).event;
      const survivor = createOrg({ name: "Acme", source: "test" });
      const duplicate = createOrg({ name: "Acme Inc", source: "test" });
      role("org", survivor.id, event.id, "sponsored");
      role("org", duplicate.id, event.id, "sponsored");
      role("org", duplicate.id, event.id, "organized");

      mergeOrgs({ primaryOrgId: survivor.id, secondaryOrgIds: [duplicate.id] });

      expect(listEventMembers({ eventId: event.id }).members).toEqual([
        expect.objectContaining({ id: survivor.id, roles: ["organized", "sponsored"] }),
      ]);
      expect(listEvents({ id: event.id }).data[0].organizers.map((org) => org.id)).toEqual([survivor.id]);
    });
  });
});
