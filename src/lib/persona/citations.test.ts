import { describe, expect, it } from "vitest";
import { stripSeenPostCitations } from "@/lib/persona/citations";

// #610 review: plural "seen posts" and "and"/"&" joins leaked the citation into niche names and
// tactic copy.
describe("stripSeenPostCitations", () => {
  it.each([
    { text: "Agent tooling (seen post sp1)" },
    { text: "Agent tooling (seen post sp1, sp2)" },
    { text: "Agent tooling (seen posts sp1, sp2)" },
    { text: "Agent tooling (seen posts sp1 and sp2)" },
    { text: "Agent tooling (seen posts sp1, sp2 and sp3)" },
    { text: "Agent tooling (seen posts sp1 & sp2)" },
    { text: "Agent tooling (seen posts sp1, sp2, and sp3)" },
    { text: "Agent tooling (Seen Posts SP1, SP2)" },
  ])("strips $text", ({ text }) => {
    expect(stripSeenPostCitations(text)).toBe("Agent tooling");
  });

  it("leaves text without a citation, and other parentheses, alone", () => {
    expect(stripSeenPostCitations("Agent tooling (CRM)")).toBe("Agent tooling (CRM)");
    expect(stripSeenPostCitations("Posts seen at sp1 events")).toBe("Posts seen at sp1 events");
  });
});
