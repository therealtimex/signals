import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/analytics/overview/route";
import { db } from "@/lib/db/client";
import { contacts } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

type Growth = { date: string; count: number }[];

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);

let contactNumber = 0;
function addContacts(...times: string[]) {
  for (const time of times) {
    contactNumber += 1;
    db.insert(contacts).values({ id: `growth-${contactNumber}`, name: `Example ${contactNumber}`, createdAt: at(time) }).run();
  }
}

async function read(query: string): Promise<{ contactGrowth: Growth; contactGrowthUnit: string }> {
  const response = await GET(new NextRequest(`http://localhost/api/analytics/overview?${query}`));
  expect(response.status).toBe(200);
  return response.json();
}
const growth = async (range: string, timeZone: string) =>
  (await read(`range=${range}&timeZone=${encodeURIComponent(timeZone)}`)).contactGrowth;
const filled = (points: Growth) => points.filter(({ count }) => count > 0);
const total = (points: Growth) => points.reduce((sum, { count }) => sum + count, 0);

describe("GET /api/analytics/overview: contact growth", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-31T15:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("has every day of the range up to today, also those without a new contact", async () => {
    addContacts("2026-12-26T09:00:00Z", "2026-12-26T10:00:00Z", "2026-12-29T09:00:00Z");

    expect(await growth("7d", "UTC")).toEqual([
      { date: "2026-12-25", count: 0 },
      { date: "2026-12-26", count: 2 },
      { date: "2026-12-27", count: 0 },
      { date: "2026-12-28", count: 0 },
      { date: "2026-12-29", count: 1 },
      { date: "2026-12-30", count: 0 },
      { date: "2026-12-31", count: 0 },
    ]);
    for (const [range, days, first] of [["30d", 30, "2026-12-02"], ["90d", 90, "2026-10-03"]] as const) {
      const points = await growth(range, "UTC");
      expect([points.length, points[0].date, points.at(-1)!.date]).toEqual([days, first, "2026-12-31"]);
      expect(total(points)).toBe(3);
    }
  });

  it("counts the first day of the range whole and nothing before it", async () => {
    addContacts("2026-12-24T23:59:59Z", "2026-12-25T00:00:00Z", "2026-12-25T00:05:00Z");

    expect(filled(await growth("7d", "UTC"))).toEqual([{ date: "2026-12-25", count: 2 }]);
  });

  it("counts the first day whole where it begins before the same date in UTC", async () => {
    // Midnight in Vietnam is 17:00 UTC.
    addContacts("2026-12-24T16:59:59Z", "2026-12-24T17:00:00Z", "2026-12-24T23:00:00Z");

    expect(filled(await growth("7d", "Asia/Ho_Chi_Minh"))).toEqual([{ date: "2026-12-25", count: 2 }]);
  });

  it("doesn't count a contact dated later today", async () => {
    addContacts("2026-12-31T14:00:00Z", "2026-12-31T16:00:00Z");

    expect(filled(await growth("7d", "UTC"))).toEqual([{ date: "2026-12-31", count: 1 }]);
  });

  it("uses the days of the reader's time zone, today included", async () => {
    vi.setSystemTime(Date.parse("2026-12-31T01:00:00Z"));
    addContacts("2026-12-30T18:30:00Z");

    const inVietnam = await growth("7d", "Asia/Ho_Chi_Minh");
    expect(filled(inVietnam)).toEqual([{ date: "2026-12-31", count: 1 }]);
    expect(inVietnam.at(-1)!.date).toBe("2026-12-31");
    const inCalifornia = await growth("7d", "America/Los_Angeles");
    expect(filled(inCalifornia)).toEqual([{ date: "2026-12-30", count: 1 }]);
    expect(inCalifornia.at(-1)!.date).toBe("2026-12-30");
  });

  it("tells days apart in a zone that isn't whole hours from UTC", async () => {
    // Midnight in Kathmandu is 18:15 UTC.
    addContacts("2026-12-29T18:14:59Z", "2026-12-29T18:15:00Z");

    expect(filled(await growth("7d", "Asia/Kathmandu"))).toEqual([
      { date: "2026-12-29", count: 1 },
      { date: "2026-12-30", count: 1 },
    ]);
  });

  it.each([
    ["2026-03-20T12:00:00Z", "2026-03-08"],
    ["2026-11-20T12:00:00Z", "2026-11-01"],
  ])("has each day once when the clocks change (now %s)", async (now, changeDay) => {
    vi.setSystemTime(Date.parse(now));
    addContacts(`${changeDay}T12:00:00Z`);

    const points = await growth("30d", "America/Los_Angeles");
    const days = points.map(({ date }) => Date.parse(date) / 86_400_000);
    expect(days).toHaveLength(30);
    expect(days.every((day, index) => index === 0 || day - days[index - 1] === 1)).toBe(true);
    expect(filled(points)).toEqual([{ date: changeDay, count: 1 }]);
  });

  it("shows all time by day from the first contact for up to 366 days", async () => {
    addContacts("2025-12-31T08:00:00Z", "2026-06-01T08:00:00Z");

    const { contactGrowth, contactGrowthUnit } = await read("range=all&timeZone=UTC");
    expect(contactGrowthUnit).toBe("day");
    expect(contactGrowth).toHaveLength(366);
    expect(contactGrowth[0]).toEqual({ date: "2025-12-31", count: 1 });
    expect(contactGrowth.at(-1)).toEqual({ date: "2026-12-31", count: 0 });
    expect(total(contactGrowth)).toBe(2);
  });

  it("shows a longer time by month, also months without a new contact", async () => {
    addContacts("2025-12-30T08:00:00Z", "2026-03-01T08:00:00Z", "2026-03-31T08:00:00Z", "2026-12-31T08:00:00Z");

    const { contactGrowth, contactGrowthUnit } = await read("range=all&timeZone=UTC");
    expect(contactGrowthUnit).toBe("month");
    expect(contactGrowth.map(({ date }) => date)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06",
      "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12",
    ]);
    expect(filled(contactGrowth)).toEqual([
      { date: "2025-12", count: 1 },
      { date: "2026-03", count: 2 },
      { date: "2026-12", count: 1 },
    ]);
  });

  it("leaves out contacts that are dated after now", async () => {
    addContacts("2026-12-30T08:00:00Z", "2027-02-01T08:00:00Z", "2099-01-01T00:00:00Z");
    expect(await growth("all", "UTC")).toEqual([
      { date: "2026-12-30", count: 1 },
      { date: "2026-12-31", count: 0 },
    ]);

    db.delete(contacts).run();
    addContacts("2099-01-01T00:00:00Z");
    expect(await growth("all", "UTC")).toEqual([{ date: "2026-12-31", count: 0 }]);
  });

  it("is empty only when there is no contact at all", async () => {
    expect(await growth("all", "UTC")).toEqual([]);
    expect(await growth("30d", "UTC")).toEqual([]);

    addContacts("2024-01-01T08:00:00Z");
    const points = await growth("30d", "UTC");
    expect([points.length, total(points)]).toEqual([30, 0]);
  });

  it("falls back to this computer's time zone without a zone that it knows", async () => {
    addContacts("2026-12-29T00:30:00Z", "2026-12-29T23:30:00Z");
    const own = await growth("7d", Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(total(own)).toBe(2);

    expect((await read("range=7d")).contactGrowth).toEqual(own);
    for (const unknown of ["", "undefined", "Mars/Base"]) expect(await growth("7d", unknown)).toEqual(own);
  });

  it("reads an unknown range as 30 days", async () => {
    addContacts("2026-12-29T08:00:00Z");
    for (const query of ["timeZone=UTC", "range=constructor&timeZone=UTC"]) {
      expect((await read(query)).contactGrowth).toHaveLength(30);
    }
  });
});
