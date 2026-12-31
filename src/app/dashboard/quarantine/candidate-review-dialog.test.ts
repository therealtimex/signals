// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CandidatePromoteFields, CandidateReviewDialog } from "./candidate-review-dialog";
import type { QuarantineCandidateItem } from "./types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

describe("CandidatePromoteFields", () => {
  it("asks the operator to confirm the LinkedIn identity before promoting", () => {
    const html = renderToStaticMarkup(createElement(CandidatePromoteFields, {
      name: "Jane Doe",
      title: "Founder",
      company: "Acme",
      profileUrl: "https://www.linkedin.com/in/jane-doe/",
      confirmed: false,
      onNameChange: vi.fn(),
      onTitleChange: vi.fn(),
      onCompanyChange: vi.fn(),
      onProfileUrlChange: vi.fn(),
      onConfirmedChange: vi.fn(),
    }));

    expect(html).toContain("Promote to contacts and companies");
    expect(html).toContain("I opened this LinkedIn profile and confirm this identity");
    expect(html).toContain("Jane Doe");
    expect(html).toContain("https://www.linkedin.com/in/jane-doe/");
    expect(html).toContain("does not mint LinkedIn identity evidence");
  });
});

function buildQuarantineCandidate(
  failureDetails: Record<string, unknown>,
): QuarantineCandidateItem {
  return {
    id: "cand_test",
    workflowRunId: "run_test",
    templateId: "tpl_test",
    platform: "linkedin",
    profileUrl: "https://www.linkedin.com/in/hoangleitvn/",
    profileKey: "linkedin.com/in/hoangleitvn",
    proposedName: "Hoang Le",
    proposedNameKey: "hoang le",
    proposedCompany: "Zalos",
    proposedTitle: "Co-Founder",
    seedType: "contact_id",
    seedValue: "@hoangleitvn",
    status: "identity_unverified",
    failureReason: "profile_corroboration_missing",
    failureMessage: "LinkedIn profile did not corroborate the proposed company.",
    failureDetails,
    checkFinished: true,
    failureHistory: [],
    attemptCount: 1,
    lastAttemptAt: 1_800_000_200,
    promotedContactId: null,
    promotedIdentityId: null,
    promotedOrgId: null,
    promotedAt: null,
    createdAt: 1_800_000_200,
    updatedAt: 1_800_000_200,
    version: "identity_unverified:1800000200:1",
    knownContact: null,
    foundAgainAt: null,
    foundInRuns: [{ workflowRunId: "run_test", at: 1_800_000_200 }],
    promotion: { blocker: "profile_address" },
    runStatus: "running",
    agentThread: { state: "none", threadPath: null },
  };
}

describe("CandidateReviewDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("shows Observed on LinkedIn when attestation stored observedProfile", async () => {
    const candidate = buildQuarantineCandidate({
      observedProfile: {
        headline: "Engineer at Vybe",
        affiliationLine: "Vybe",
        experience: {
          roleTitle: "Senior Engineer",
          roleCompany: "Vybe",
          snippet: "Senior Engineer · Vybe · Full-time · 2022 – Present",
        },
      },
    });

    await act(async () => {
      root.render(createElement(CandidateReviewDialog, {
        candidate,
        open: true,
        onOpenChange: vi.fn(),
      }));
    });

    expect(document.body.textContent).toContain("Observed on LinkedIn (attestation)");
    expect(document.body.textContent).toContain("Engineer at Vybe");
    expect(document.body.textContent).toContain("Vybe");
    expect(document.body.textContent).toContain(
      "Experience: Senior Engineer · Vybe · Full-time · 2022 – Present",
    );
    expect(document.body.textContent).toContain("Zalos");
  });

  it("links every run that found the person, and the contact that has the profile (#919)", async () => {
    const candidate = {
      ...buildQuarantineCandidate({}),
      foundInRuns: [{ workflowRunId: "run_b", at: 1_800_000_200 }, { workflowRunId: "run_a", at: 1_800_000_100 }],
      knownContact: { id: "contact_a", name: "Known Person" },
    };
    await act(async () => {
      root.render(createElement(CandidateReviewDialog, { candidate, open: true, onOpenChange: vi.fn() }));
    });
    const links = [...document.querySelectorAll('[role="dialog"] a')].map((link) => link.getAttribute("href"));
    expect(links).toEqual(expect.arrayContaining([
      "/dashboard/workflows/run_b", "/dashboard/workflows/run_a", "/dashboard/contacts/contact_a",
    ]));
    expect(document.body.textContent).toContain("Found in 2 runs");
    expect(document.body.textContent).toContain("Already in contacts");
    expect(document.body.textContent).not.toContain("Retry safely");
    expect(document.body.textContent).toContain("Dismiss candidate");
    expect(document.body.textContent).not.toContain("Promote to contact");
  });

  it("says what to do about a check that could not finish", async () => {
    const show = async (changes: Partial<QuarantineCandidateItem>) => {
      await act(async () => {
        root.render(createElement(CandidateReviewDialog, {
          candidate: { ...buildQuarantineCandidate({}), ...changes },
          open: true,
          onOpenChange: vi.fn(),
        }));
      });
      return document.body.textContent;
    };

    const finished = await show({});
    expect(finished).toContain("Needs verification");
    expect(finished).toContain("Last attempted");
    expect(finished).not.toContain("How to check again");

    const signedOut = await show({ failureReason: "profile_not_authenticated", checkFinished: false });
    expect(signedOut).toContain("How to check again");
    expect(signedOut).toContain("Start a new Network Snowball run from the same source.");
    expect(signedOut).toContain("Look at the sign-in first");
    expect(signedOut).toContain("Last attempted");
    // A person who knows better can still decide.
    expect(signedOut).toContain("Promote to contacts and companies");

    const unopened = await show({
      failureReason: "check_paused",
      checkFinished: false,
      attemptCount: 0,
      agentThread: { state: "available", threadPath: "/thread" },
    });
    expect(unopened).toContain("Ask the agent in the source thread");
    expect(unopened).toContain("Signals didn't open this profile.");
    expect(unopened).not.toContain("Last attempted");
  });
});
