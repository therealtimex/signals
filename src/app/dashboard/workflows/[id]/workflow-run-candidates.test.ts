import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkflowRunCandidates } from "./workflow-run-candidates";
import type { SnowballRunCandidate } from "@/lib/workflows/snowball-candidates";

const open = { status: "open", checkFinished: true, contact: null } as const;

const candidate: SnowballRunCandidate = {
  person: open,
  id: "candidate-1",
  workflowRunId: "run-1",
  templateId: "template-1",
  platform: "linkedin",
  profileUrl: "https://www.linkedin.com/in/jane-doe/",
  profileKey: "linkedin.com/in/jane-doe",
  proposedName: "Jane Doe",
  proposedNameKey: "jane doe",
  proposedCompany: "Acme",
  proposedTitle: "Founder",
  seedType: "event_url",
  seedValue: "https://example.com/seed",
  status: "identity_unverified",
  failureReason: "profile_corroboration_missing",
  failureMessage: "Company was not visible",
  failureDetails: {},
  checkFinished: true,
  failureHistory: [],
  attemptCount: 2,
  lastAttemptAt: 200,
  promotedContactId: null,
  promotedIdentityId: null,
  promotedOrgId: null,
  promotedAt: null,
  createdAt: 100,
  updatedAt: 200,
};

describe("WorkflowRunCandidates", () => {
  it("renders proposed contact/company data as quarantined rather than canonical", () => {
    const html = renderToStaticMarkup(
      createElement(WorkflowRunCandidates, { candidates: [candidate] }),
    );

    expect(html).toContain("Candidate quarantine");
    expect(html).toContain("1 awaiting verification");
    expect(html).toContain("Jane Doe");
    expect(html).toContain("Founder · Acme");
    expect(html).toContain("Company or role not on the profile");
    expect(html).toContain("list_snowball_candidates");
    expect(html).toContain("https://www.linkedin.com/in/jane-doe/");
    expect(html).toContain("/dashboard/quarantine?workflowRunId=run-1");
  });

  it("says both numbers, and leads to the tab that has the candidates", () => {
    const unchecked = {
      ...candidate,
      id: "candidate-2",
      failureReason: "profile_unavailable",
      checkFinished: false,
      person: { ...open, checkFinished: false },
    };
    const both = renderToStaticMarkup(
      createElement(WorkflowRunCandidates, { candidates: [candidate, unchecked] }),
    );
    expect(both).toContain("1 awaiting verification");
    expect(both).toContain("1 not checked");
    expect(both).toContain('href="/dashboard/quarantine?workflowRunId=run-1"');

    const only = renderToStaticMarkup(
      createElement(WorkflowRunCandidates, { candidates: [unchecked] }),
    );
    expect(only).toContain("0 awaiting verification");
    expect(only).toContain("workflowRunId=run-1&amp;status=unfinished");
  });

  it("says that Signals paused the checks only when it held somebody back", () => {
    const render = (...reasons: string[]) => renderToStaticMarkup(
      createElement(WorkflowRunCandidates, {
        candidates: reasons.map((failureReason, index) => ({
          ...candidate,
          id: `candidate-${index}`,
          failureReason,
          checkFinished: false,
          person: { ...open, checkFinished: false },
        })),
      }),
    );
    // A run from before the pause existed can have any number of these.
    const burst = Array<string>(5).fill("profile_unavailable");
    expect(render(...burst)).not.toContain("paused");
    expect(render(...burst, "check_paused"))
      .toContain("Signals paused the LinkedIn checks of this run");
    expect(render("check_paused")).toContain("Not opened, the checks were paused");
  });

  it("says how a person stands who was decided elsewhere or is in contacts (#919)", () => {
    const render = (status: SnowballRunCandidate["person"]["status"]) => renderToStaticMarkup(
      createElement(WorkflowRunCandidates, { candidates: [{ ...candidate, person: { ...open, status } }] }),
    );
    for (const [status, label] of [
      ["promoted", "Promoted"], ["dismissed", "Dismissed"], ["known", "Already in contacts"],
    ] as const) {
      expect(render(status)).toContain(label);
      expect(render(status)).toContain("0 awaiting verification");
    }
  });

  it("stays hidden for runs without candidates", () => {
    expect(renderToStaticMarkup(
      createElement(WorkflowRunCandidates, { candidates: [] }),
    )).toBe("");
  });
});
