import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { WorkflowRunXOnlySection } from "./workflow-run-x-only";

const render = (result: unknown) =>
  renderToStaticMarkup(createElement(WorkflowRunXOnlySection, { run: { result: JSON.stringify(result) } }));

it("names the people a run didn't store, with their X account and the reason (#756)", () => {
  const html = render({ xOnlyPeople: [{ name: "<b>Ada</b>", xHandle: "ada_example" }] });
  expect(html).toContain("Only an X account");
  expect(html).toContain("no LinkedIn account");
  expect(html).toContain('href="https://x.com/ada_example"');
  expect(html).toContain("&lt;b&gt;Ada");
  expect(html).not.toContain("Already in your contacts");
});

it("links a known contact, and is absent without anybody (#756)", () => {
  const html = render({ xOnlyPeople: [{ name: "Ben", contactId: "c1", matchedByRun: true }] });
  expect(html).toContain('href="/dashboard/contacts/c1"');
  expect(html).toContain("Already in your contacts");
  expect(html).not.toContain("store them");
  expect(html).not.toContain("x.com");
  for (const result of [{}, { xOnlyPeople: [] }, []]) expect(render(result)).toBe("");
});
