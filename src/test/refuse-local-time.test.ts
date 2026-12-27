import { describe, expect, it } from "vitest";
import { refuseLocalTime } from "./refuse-local-time";

// Every test file has a process of its own, so what is refused here stays here.
const { used, refuseLocalDates } = refuseLocalTime();
const early = new Date(2026, 0, 15);
refuseLocalDates();
const date = new Date("2026-01-15T12:00:00Z");

describe("the guard against local time", () => {
  it.each<[string, () => unknown]>([
    ["Date.getHours", () => date.getHours()],
    ["Date.getDate", () => date.getDate()],
    ["Date.getTimezoneOffset", () => date.getTimezoneOffset()],
    ["Date.setHours", () => new Date(date).setHours(0)],
    ["Date.toString", () => `${date}`],
    ["Date.toDateString", () => date.toDateString()],
    ["Date.toLocaleString", () => date.toLocaleString("en-GB")],
    ["Date.toLocaleDateString", () => date.toLocaleDateString("en-GB", { month: "short" })],
    ["DateTimeFormat.format", () => new Intl.DateTimeFormat("en-GB").format(date)],
    ["DateTimeFormat.formatToParts", () => Intl.DateTimeFormat("en-GB").formatToParts(date)],
    ["DateTimeFormat.resolvedOptions", () => new Intl.DateTimeFormat().resolvedOptions().timeZone],
    ["new Date without a zone", () => new Date(2026, 0, 15)],
    ["new Date without a zone", () => new Date("2026-01-15T12:00")],
    ["new Date without a zone", () => new Date("January 15, 2026")],
    ["new Date without a zone", () => new Date("15-Jan-2026")],
    ["Date.parse without a zone", () => Date.parse("15-Jan-2026")],
    ["Date.parse without a zone", () => Date.parse("2026-01-15 12:00")],
    ["Date()", () => Date()],
  ])("refuses %s, and keeps its name", (name, call) => {
    used.length = 0;
    expect(call).toThrow("depends on the time zone");
    expect(used).toEqual([name]);
  });

  it("allows what is the same in every zone", () => {
    used.length = 0;
    expect(new Date(date.getTime()).toISOString()).toBe("2026-01-15T12:00:00.000Z");
    expect(new Date("2026-01-15").getUTCHours()).toBe(0);
    expect(new Date("2026-01-15T12:00:00+07:00").toJSON()).toBe("2026-01-15T05:00:00.000Z");
    expect(new Date("Thu, 15 Jan 2026 12:00:00 GMT")).toEqual(date);
    expect(Date.parse("Thu, 15 Jan 2026 12:00:00 +0000 (UTC)")).toBe(date.getTime());
    expect(Date.parse("no date")).toBeNaN();
    expect(new Date("no date").getTime()).toBeNaN();
    expect(date.toLocaleTimeString("en-GB", { timeZone: "Asia/Tokyo" })).toBe("21:00:00");
    expect(new Intl.DateTimeFormat("en-GB", { timeZone: "UTC" }).format(date)).toBe("15/01/2026");
    expect(new Date()).toBeInstanceOf(Date);
    expect(Date.now()).toBeGreaterThan(early.getTime());
    // Modules make formatters and dates while they load.
    expect(new Intl.DateTimeFormat("en-GB")).toBeTruthy();
    expect(used).toEqual([]);
  });
});
