import { describe, expect, it } from "vitest";
import {
  EVENT_ROLE_LABELS,
  formatEventWhen,
  formatRoleCounts,
  eventPhaseLabel,
  getEventDetailHref,
} from "@/lib/events-display";
import { EVENT_ROLES } from "@/lib/db/queries/events";

// 2027-03-04T17:00:00Z = 09:00 in Los Angeles (PST).
const START = Date.UTC(2027, 2, 4, 17, 0) / 1000;

describe("events display (#564)", () => {
  it("labels every role, each with its own label", () => {
    expect(Object.keys(EVENT_ROLE_LABELS).sort()).toEqual([...EVENT_ROLES].sort());
    expect(EVENT_ROLE_LABELS).toEqual({
      registered_for: "Registered",
      attended: "Attended",
      spoke_at: "Speaker",
      judged: "Judge",
      sponsored: "Sponsor",
      organized: "Organizer",
    });
  });

  it("formats the date in the event's own timezone, with the zone named", () => {
    expect(formatEventWhen({ startsAt: START, endsAt: null, timezone: "America/Los_Angeles" })).toBe(
      "Mar 4, 2027, 9:00 AM PST",
    );
  });

  it("shows only the end time when the event ends the same day", () => {
    expect(
      formatEventWhen({ startsAt: START, endsAt: START + 8 * 3600, timezone: "America/Los_Angeles" }),
    ).toBe("Mar 4, 2027, 9:00 AM – 5:00 PM PST");
  });

  it("names both zones when a same-day event crosses a daylight-saving change (PR #594 review)", () => {
    // 2027-03-14, Los Angeles: 1:00 AM PST (09:00Z) until 5:00 PM PDT (00:00Z on the 15th).
    const dstDay = Date.UTC(2027, 2, 14, 9, 0) / 1000;
    expect(formatEventWhen({ startsAt: dstDay, endsAt: dstDay + 15 * 3600, timezone: "America/Los_Angeles" })).toBe(
      "Mar 14, 2027, 1:00 AM PST – 5:00 PM PDT",
    );
    // 2027-11-07, the change back: 12:30 AM PDT (07:30Z) until 3:00 AM PST (11:00Z).
    const backDay = Date.UTC(2027, 10, 7, 7, 30) / 1000;
    expect(formatEventWhen({ startsAt: backDay, endsAt: backDay + 3.5 * 3600, timezone: "America/Los_Angeles" })).toBe(
      "Nov 7, 2027, 12:30 AM PDT – 3:00 AM PST",
    );
  });

  it("shows both dates when it spans days", () => {
    expect(
      formatEventWhen({ startsAt: START, endsAt: START + 2 * 86_400, timezone: "America/Los_Angeles" }),
    ).toBe("Mar 4, 2027, 9:00 AM PST – Mar 6, 2027, 9:00 AM PST");
  });

  it("falls back to UTC without a timezone or with an invalid one, and to a dash without a date", () => {
    expect(formatEventWhen({ startsAt: START, endsAt: null, timezone: null })).toBe("Mar 4, 2027, 5:00 PM UTC");
    expect(formatEventWhen({ startsAt: START, endsAt: null, timezone: "Mars/Olympus" })).toBe(
      "Mar 4, 2027, 5:00 PM UTC",
    );
    expect(formatEventWhen({ startsAt: null, endsAt: null, timezone: null })).toBe("Date not set");
  });

  it("summarizes member counts, skipping roles nobody holds", () => {
    expect(
      formatRoleCounts({ registered_for: 12, attended: 8, spoke_at: 1, judged: 0, sponsored: 2, organized: 0 }),
    ).toBe("12 registered · 8 attended · 1 speaker · 2 sponsors");
    expect(
      formatRoleCounts({ registered_for: 0, attended: 0, spoke_at: 0, judged: 0, sponsored: 0, organized: 0 }),
    ).toBe("No members yet");
  });

  it("labels the phase, and names a cancellation beside it", () => {
    expect(eventPhaseLabel("live", "active")).toBe("Live");
    expect(eventPhaseLabel("upcoming", "cancelled")).toBe("Upcoming · Cancelled");
    expect(eventPhaseLabel("unscheduled", "active")).toBe("Date not set");
  });

  it("links to the event page", () => {
    expect(getEventDetailHref("ev 1")).toBe("/dashboard/events/ev%201");
  });
});
