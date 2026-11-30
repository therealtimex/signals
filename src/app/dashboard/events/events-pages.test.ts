import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createOrg } from "@/lib/db/queries/orgs";
import { listContactEvents, upsertEvent } from "@/lib/db/queries/events";
import { ContactEventsSection } from "@/components/contact-events-section";
import { resetCoreTables } from "@/test/db";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

const { default: EventsPage } = await import("@/app/dashboard/events/page");
const { default: EventDetailPage } = await import("@/app/dashboard/events/[id]/page");

// 2027-03-04T17:00:00Z: well in the future, so the phase is "upcoming" whenever this runs.
const START = Date.UTC(2027, 2, 4, 17, 0) / 1000;

async function renderList(searchParams: Record<string, string | string[]> = {}) {
  return renderToStaticMarkup(await EventsPage({ searchParams: Promise.resolve(searchParams) }));
}

async function renderDetail(id: string) {
  return renderToStaticMarkup(await EventDetailPage({ params: Promise.resolve({ id }) }));
}

function role(srcType: "contact" | "org", srcId: string, eventId: string, edgeType: string) {
  upsertGraphEdge({ srcType, srcId, dstType: "event", dstId: eventId, edgeType });
}

describe("events UI (#564)", () => {
  beforeEach(() => resetCoreTables());

  it("shows an empty state that says how events get in", async () => {
    const html = await renderList();
    expect(html).toContain("No events yet");
    expect(html).toContain("signals-pp-cli import contacts --file guests.csv --event &lt;event-id&gt;");
  });

  it("renders when a query parameter is repeated, using the first value (PR #594 review)", async () => {
    upsertEvent({ name: "Alpha Summit", startsAt: START });
    upsertEvent({ name: "Beta Meetup", startsAt: START });
    // A URL like ?search=alpha&search=beta reaches the page as an array.
    const html = await renderList({
      search: ["alpha", "beta"],
      phase: ["upcoming", "past"],
      page: ["1", "2"],
      includeLocalOnly: ["true", "false"],
    });
    expect(html).toContain("Alpha Summit");
    expect(html).not.toContain("Beta Meetup");
    expect(html).toContain('value="alpha"');
  });

  it("points to Include private when only private events exist and no filter is on (PR #594 review)", async () => {
    upsertEvent({ name: "Private dinner", scope: "local_only" });
    const html = await renderList();
    expect(html).toContain("No shared events. Turn on Include private to see private events.");
    expect(html).not.toContain("No events match the current filters.");
    expect(await renderList({ search: "nothing-like-this" })).toContain("No events match the current filters.");
  });

  it("lists events with phase, date, venue, organizers from edges and member counts", async () => {
    const event = upsertEvent({
      name: "HackwithBay 4.0",
      startsAt: START,
      timezone: "America/Los_Angeles",
      venue: "Fort Mason",
      provider: "luma",
    }).event;
    upsertEvent({ name: "Old Meetup", startsAt: START - 400 * 86_400, venue: "Online", status: "cancelled" });
    const acme = createOrg({ name: "Acme", source: "test" });
    role("org", acme.id, event.id, "organized");
    role("contact", createContact({ name: "Ann" }).id, event.id, "registered_for");
    role("contact", createContact({ name: "Bob" }).id, event.id, "registered_for");

    const html = await renderList();
    expect(html).toContain("2 events");
    expect(html).toContain(`href="/dashboard/events/${event.id}"`);
    expect(html).toContain("Upcoming");
    expect(html).toContain("Mar 4, 2027, 9:00 AM PST");
    expect(html).toContain("Fort Mason");
    expect(html).toContain(`href="/dashboard/organizations/${acme.id}"`);
    expect(html).toContain("2 registered · 1 organizer");
    expect(html).toContain("Past · Cancelled");

    const searched = await renderList({ search: "mason" });
    expect(searched).toContain("HackwithBay 4.0");
    expect(searched).not.toContain("Old Meetup");
    expect(searched).toContain("1 event (filtered)");

    const past = await renderList({ phase: "past" });
    expect(past).toContain("Old Meetup");
    expect(past).not.toContain("HackwithBay 4.0");
  });

  it("shows the event's facts, orgs and people grouped by role, each linked", async () => {
    const event = upsertEvent({
      name: "Summit",
      startsAt: START,
      sourceUrl: "https://lu.ma/summit",
      description: "Two days of talks.",
    }).event;
    const acme = createOrg({ name: "Acme", source: "test" });
    const beta = createOrg({ name: "Beta", source: "test" });
    const ann = createContact({ name: "Ann" });
    const sam = createContact({ name: "Sam" });
    role("org", acme.id, event.id, "organized");
    role("org", beta.id, event.id, "sponsored");
    role("contact", ann.id, event.id, "registered_for");
    role("contact", ann.id, event.id, "attended");
    role("contact", sam.id, event.id, "spoke_at");

    const html = await renderDetail(event.id);
    expect(html).toContain("Summit");
    expect(html).toContain('href="https://lu.ma/summit"');
    expect(html).toContain("Two days of talks.");
    for (const group of ["organized", "sponsored", "spoke_at", "attended", "registered_for"]) {
      expect(html).toContain(`data-event-role-group="${group}"`);
    }
    expect(html).not.toContain('data-event-role-group="judged"');
    expect(html).toContain(`href="/dashboard/contacts/${ann.id}"`);
    expect(html).toContain(`href="/dashboard/organizations/${beta.id}"`);
    // Speakers come before registrations.
    expect(html.indexOf('data-event-role-group="spoke_at"')).toBeLessThan(
      html.indexOf('data-event-role-group="registered_for"'),
    );
  });

  it("says when a role has more members than the page shows", async () => {
    const event = upsertEvent({ name: "Big" }).event;
    for (let i = 0; i < 101; i++) role("contact", createContact({ name: `Guest ${i}` }).id, event.id, "registered_for");
    const html = await renderDetail(event.id);
    expect(html).toContain("Showing the first 100 of 101");
  });

  it("guides the user when nobody is linked, and 404s an unknown event", async () => {
    const event = upsertEvent({ name: "Empty" }).event;
    const html = await renderDetail(event.id);
    expect(html).toContain("No sponsors or organizers linked yet.");
    // A runnable command: --file is required by the CLI (PR #594 review).
    expect(html).toContain(`signals-pp-cli import contacts --file guests.csv --event ${event.id}`);
    await expect(renderDetail("no-such-event")).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("renders a contact's events card with roles, and nothing without events", () => {
    const ann = createContact({ name: "Ann" });
    const event = upsertEvent({ name: "Summit", startsAt: START, timezone: "America/Los_Angeles" }).event;
    role("contact", ann.id, event.id, "spoke_at");
    role("contact", ann.id, event.id, "registered_for");

    const { events, total } = listContactEvents(ann.id);
    const html = renderToStaticMarkup(createElement(ContactEventsSection, { events, total }));
    expect(html).toContain(`href="/dashboard/events/${event.id}"`);
    expect(html).toContain("Speaker");
    expect(html).toContain("Registered");
    expect(html).toContain("Mar 4, 2027, 9:00 AM PST");
    expect(html).not.toContain("most recent");

    expect(renderToStaticMarkup(createElement(ContactEventsSection, { events: [], total: 0 }))).toBe("");
    expect(renderToStaticMarkup(createElement(ContactEventsSection, { events, total: 60 }))).toContain(
      "The 1 most recent of 60 events.",
    );
  });
});
