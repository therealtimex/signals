import { describe, expect, it } from "vitest";
import { withoutEmailAddresses } from "@/lib/privacy/email-in-text";

describe("withoutEmailAddresses", () => {
  it.each([
    "robin@example.com",
    "  Robin.Sample@Example.COM \n",
    "robin+crm@mail.example.co.uk",
    "o'brien_robin%x@example.com",
    "mailto:robin@example.com",
    "MAILTO:robin@example.com?subject=Hi",
    "<robin@example.com>",
    "(robin@example.com)",
    '"robin@example.com"',
    "'robin@example.com'",
    '"robin sample"@example.com',
    "röbin@exämple.example",
    "robin＠example.com",
    "robin@example.com, rs@example.org",
    "robin@example.com.",
    "@robin@social.example",
    "robin@\u200bexample.com",
    "robin@example\u200b.com",
    "robin@exam\u00adple.com",
    "robin@mail.example.c\u200bom",
    "robin\u2060@example.com",
    "\u200brobin@example.com\ufeff",
    "robin@example\u3002com",
    "robin@example\uff0ecom",
    "robin@example\uff61com",
    "robin\ufe6bexample.com",
    "robin@mail_eu.example.com",
  ])("leaves nothing of %j", (value) => {
    expect(withoutEmailAddresses(value)).toBeNull();
  });

  it.each([
    ["Robin <robin@example.com>", "Robin"],
    ['"Robin Sample" <robin@example.com>', "Robin Sample"],
    ["Robin Sample (robin@example.com)", "Robin Sample"],
    ["Robin Sample [mailto:robin@example.com]", "Robin Sample"],
    ["robin@example.com (Robin Sample)", "(Robin Sample)"],
    ["Robin Sample - robin@example.com", "Robin Sample"],
    ["Robin Sample Jr. robin@example.com", "Robin Sample Jr."],
    ["Robin robin@example.com Sample", "Robin Sample"],
  ])("keeps the name in %j", (value, expected) => {
    expect(withoutEmailAddresses(value)).toBe(expected);
  });

  it.each([
    null,
    "",
    "Robin Sample",
    "  Robin   Sample, PhD - ",
    "robin-sample",
    "@robin",
    "Robin @ Acme",
    "Robin@Acme",
    "example.com",
    "R. O'Neil (Bob) <3",
    "Robin\u200b Sample",
    "robin_sample",
  ])("returns %j unchanged", (value) => {
    expect(withoutEmailAddresses(value)).toBe(value);
  });

  it("stays fast on a long value that almost is an address", () => {
    const started = performance.now();
    for (const value of ["a".repeat(50_000), '"'.repeat(50_000), `a@${"b.".repeat(25_000)}`, "a@".repeat(25_000), `a@${"b_".repeat(25_000)}`, "\u200b".repeat(50_000)]) {
      withoutEmailAddresses(value);
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
