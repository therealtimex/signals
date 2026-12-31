import { describe, expect, it } from "vitest";
import { contactSnowballSeed, orgSnowballSeed } from "@/components/snowball-dialog-config";
import type { Platform } from "@/lib/db/platforms";

/** The seed that the Network Snowball dialog starts with on the page of a contact or a company (#743). */

const account = (platform: string, platformHandle: string | null, isPrimary = 1, isActive = 1) => ({
  platform: platform as Platform, platformHandle, isPrimary, isActive,
});
const seed = (name: string, ...identities: ReturnType<typeof account>[]) => contactSnowballSeed({ id: "contact-1", name, identities });

describe("contactSnowballSeed", () => {
  it("is the handle of a public profile, the main one first", () => {
    expect(seed("Robin Sample", account("x", "RobinSample"))).toBe("@RobinSample");
    expect(seed("Robin Sample", account("x", "@RobinSample"))).toBe("@RobinSample");
    expect(seed("Robin Sample", account("x", "first", 0), account("linkedin", "in/robin-sample"))).toBe("@in/robin-sample");
    expect(seed("Robin Sample", account("whatsapp", "+1 555 010 0222"), account("x", "RobinSample", 0))).toBe("@RobinSample");
    expect(seed("Robin Sample", account("x", "old", 1, 0))).toBe("Robin Sample");
  });

  it.each([
    ["whatsapp", "+1 555 010 0222"], ["whatsapp", "15550100222"], ["gmail", "robin@example.com"], ["telegram", "robin_private"], ["x", "15550100222"], ["x", null],
  ])("is the name for a contact whose only account is %s %s", (platform, handle) => {
    expect(seed("Robin Sample", account(platform, handle))).toBe("Robin Sample");
    expect(seed("Robin Sample +1 555 010 0222", account(platform, handle))).toBe("Robin Sample");
  });

  it("is the ID when nothing else is left", () => {
    for (const name of ["+1 555 010 0222", "15550100222", "robin@example.com", "X user 568879807"]) {
      expect(seed(name)).toBe("contact-1");
      expect(seed(name, account("whatsapp", "15550100222"))).toBe("contact-1");
    }
  });
});

it("orgSnowballSeed is the company's name without a number or address, or else its ID", () => {
  expect(orgSnowballSeed({ id: "org-1", name: "Studio 54" })).toBe("Studio 54");
  expect(orgSnowballSeed({ id: "org-1", name: "Acme +1 555 010 0222" })).toBe("Acme");
  expect(orgSnowballSeed({ id: "org-1", name: "hello@example.com" })).toBe("org-1");
});
