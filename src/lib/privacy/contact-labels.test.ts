import { describe, expect, it } from "vitest";
import { accountLabelForModel, contactNameForModel } from "@/lib/privacy/contact-labels";

const MARKED = [
  "+15550100222",
  " +1 (555) 010-0222 ",
  "(+1) 555.010.0222",
  "+1\u00a0555\u2011010\u20130222",
  "\u202a+1 555 0100 222\u202c",
  "\uff0b1 555 0100 222",
  "+555 0100",
  "+123456789012345",
  "tel:+1-555-010-0222",
  "Tel:0555 010 0222",
];
const UNMARKED = ["15550100222", "0555 010 0222", "[555] 010-0222", "555-0100", "\u0660\u0665\u0665\u0665\u0660\u0661\u0660\u0660"];
const NO_PHONE_NUMBER = [
  null,
  "",
  "Robin Sample",
  "Studio 54",
  "Robin 0912 345 678",
  "+1 555 0100 222 Robin",
  "555 010",
  "1234567890123456",
  "+ - ()",
  "robin_5550100",
  "R2-D2",
  "1-800-FLOWERS",
  "2026",
  "tel:",
];

describe("contactNameForModel", () => {
  it.each([...MARKED, ...UNMARKED])("leaves out %j", (name) => {
    expect(contactNameForModel(name)).toBeNull();
  });

  it.each(NO_PHONE_NUMBER)("returns %j unchanged", (name) => {
    expect(contactNameForModel(name)).toBe(name);
  });

  it("takes email addresses out first", () => {
    expect(contactNameForModel("robin@example.com")).toBeNull();
    expect(contactNameForModel("Robin <robin@example.com>")).toBe("Robin");
    expect(contactNameForModel("+1 555 0100 222 <robin@example.com>")).toBeNull();
  });
});

describe("accountLabelForModel", () => {
  it.each([...MARKED, ...UNMARKED])("leaves out %j on WhatsApp", (value) => {
    expect(accountLabelForModel("whatsapp", value)).toBeNull();
  });

  it.each(MARKED)("leaves out %j on another platform, because of the plus or tel:", (value) => {
    expect(accountLabelForModel("telegram", value)).toBeNull();
  });

  it.each(UNMARKED)("keeps %j on another platform, where it can be an account id", (value) => {
    expect(accountLabelForModel("facebook", value)).toBe(value);
  });

  it.each(NO_PHONE_NUMBER)("returns %j unchanged", (value) => {
    for (const platform of ["whatsapp", "x"]) expect(accountLabelForModel(platform, value)).toBe(value);
  });

  it("takes email addresses out on every platform", () => {
    for (const platform of ["whatsapp", "gmail"]) expect(accountLabelForModel(platform, "robin@example.com")).toBeNull();
  });

  it("finds the number that WhatsApp's own ids leave", () => {
    for (const id of ["15550100222@s.whatsapp.net", "15550100222:12@s.whatsapp.net"]) {
      expect(accountLabelForModel("whatsapp", id)).toBeNull();
      expect(contactNameForModel(id)).toBeNull();
    }
  });
});
