import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EventParticipantReport } from "./event-participant-report";

describe("the guest report of an event", () => {
  const text = (isWaiting: boolean) =>
    renderToStaticMarkup(createElement(EventParticipantReport, { workflowRunId: "run-1", capability: "key", isWaiting }));

  it("says when it opens while the run waits", () => {
    expect(text(true)).toContain("once this run has started");
    expect(text(true)).not.toContain("are available for this run");
    expect(text(false)).toContain("are available for this run");
  });
});
