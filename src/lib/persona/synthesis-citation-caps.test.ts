import { describe, expect, it } from "vitest";
import { personaSynthesisSchema } from "@/lib/persona/synthesis";

// #610 review: the item caps ran before the seen-post citation was stripped, so a 25+ character
// interest with " (seen post sp1)" was rejected.
const base = { archetype: "Founder", tone: "Direct", summary: "Builds agent tooling", confidence: 0.6 };
const parse = (fields: object) => personaSynthesisSchema.safeParse({ ...base, ...fields });

describe("persona synthesis caps with seen-post citations", () => {
  it("measures an interest's 40 characters without its citation", () => {
    const interest = `${"a".repeat(40)} (seen post sp1)`;
    expect(parse({ interests: [interest] }).success).toBe(true);
    expect(parse({ interests: [`${"a".repeat(30)} (seen posts sp1, sp2 and sp3)`] }).success).toBe(true);
  });

  it("measures a conversion trigger's 80 characters without its citation", () => {
    expect(parse({ conversionTriggers: [`${"b".repeat(80)} (seen post sp2)`] }).success).toBe(true);
  });

  it("still rejects an item over its cap, with or without a citation", () => {
    expect(parse({ interests: ["a".repeat(41)] }).success).toBe(false);
    expect(parse({ interests: [`${"a".repeat(41)} (seen post sp1)`] }).success).toBe(false);
    expect(parse({ conversionTriggers: [`${"b".repeat(81)} (seen post sp1)`] }).success).toBe(false);
  });

  it("rejects a citation run past its own bound", () => {
    const refs = Array.from({ length: 20 }, (_, i) => `sp${i + 1}`).join(", ");
    expect(parse({ interests: [`Agent tooling (seen posts ${refs})`] }).success).toBe(false);
  });
});
