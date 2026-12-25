import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import WorkflowDetailPage from "@/app/dashboard/workflows/[id]/page";
import { WorkflowListView } from "@/components/workflow-list-view";
import { WorkflowRunCard } from "@/components/workflow-run-card";
import { WorkflowSwimlaneView } from "@/components/workflow-swimlane-view";
import { createContact } from "@/lib/db/queries/contacts";
import { startRunbookJob } from "@/lib/db/queries/runbook-jobs";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { resetCoreTables } from "@/test/db";

describe("a contact runbook research run in the workflow views", () => {
  beforeEach(() => resetCoreTables());

  function runbookRun() {
    const { id: contactId } = createContact({ name: "Ann" });
    const started = startRunbookJob({ contactId, goal: "connect", trigger: "user", promptVersion: 1 });
    if (started.outcome !== "started") throw new Error(started.outcome);
    return getWorkflowRun(started.job.workflowRunId)!;
  }

  it.each<[string, () => string]>([
    ["list", () => renderToStaticMarkup(createElement(WorkflowListView, { runs: [runbookRun()] }))],
    ["card", () => renderToStaticMarkup(createElement(WorkflowRunCard, { run: runbookRun() }))],
    ["swimlanes", () => renderToStaticMarkup(createElement(WorkflowSwimlaneView, { runs: [runbookRun()] }))],
  ])("has its own label and icon in the %s", (_view, render) => {
    const html = render();
    expect(html).toContain("Runbook");
    expect(html).toContain("lucide-book-open");
    expect(html).not.toContain("lucide-refresh-cw");
    expect(html).not.toContain("No workflow runs found");
  });

  it("has its own title and icon on the run's page", async () => {
    const page = await WorkflowDetailPage({ params: Promise.resolve({ id: runbookRun().id }) });
    // The header is the page's first child; the live part below it needs a router.
    const [header] = (page.props as { children: Parameters<typeof renderToStaticMarkup>[0][] }).children;
    const html = renderToStaticMarkup(header);
    expect(html).toContain("Contact Runbook Research");
    expect(html).toContain("lucide-book-open");
  });
});
