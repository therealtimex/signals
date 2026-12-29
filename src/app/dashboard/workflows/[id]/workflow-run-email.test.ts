import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CONTACT_EMAIL_OUTCOME_TEXT, CONTACT_EMAIL_OUTCOMES } from "@/lib/workflows/contact-email-outcome";
import { WorkflowRunEmailSection } from "./workflow-run-email";

// React writes an apostrophe as an entity.
const render = (result: unknown) =>
  renderToStaticMarkup(
    createElement(WorkflowRunEmailSection, { run: { result: JSON.stringify(result) } }),
  ).replaceAll("&#x27;", "'");

describe("the business email part of the run page (#385)", () => {
  it.each(CONTACT_EMAIL_OUTCOMES)("says %s in words", (outcome) => {
    const html = render({ emailDiscovery: { outcome, pages: [] } });
    expect(html).toContain("Business email");
    expect(html).toContain(CONTACT_EMAIL_OUTCOME_TEXT[outcome]);
    expect(html).not.toContain(outcome);
    expect(html).not.toContain("Pages the agent reported");
  });

  it("links the pages, and only web pages", () => {
    const html = render({
      emailDiscovery: { outcome: "not_found", pages: ["https://acme.example/team", "javascript:alert(1)", 5] },
    });
    expect(html).toContain('href="https://acme.example/team"');
    expect(html).not.toContain("javascript:");
  });

  it("is absent without a recorded outcome", () => {
    for (const result of [{}, { emailDiscovery: null }, { emailDiscovery: { outcome: "made_up", pages: [] } }, []]) {
      expect(render(result)).toBe("");
    }
  });
});
