// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkflowRunProposalsPanel } from "@/app/dashboard/workflows/[id]/workflow-run-proposals";
import type {
  ValidWorkflowRunProposal,
  WorkflowRunProposals,
} from "@/lib/writing/workflow-run-proposals";

function proposal(overrides: Partial<ValidWorkflowRunProposal> = {}): ValidWorkflowRunProposal {
  return {
    valid: true,
    variantId: "var_connect",
    launchId: "launch_1",
    launchName: "Nurture",
    platform: "linkedin",
    surface: "linkedin/direct_message",
    contentType: "dm",
    recipient: { contactId: "c1", handle: "alexr", name: "Alex Rivera", href: "/dashboard/contacts/c1" },
    goal: { relationshipGoal: "connect", writingGoal: "follows" },
    ask: null,
    body: "",
    audit: { verdict: "pass", findings: [] },
    textJudgement: { status: "not_judged", purpose: null, points: [], voiceFile: null, counted: { characters: 0, lengthGuide: null, repeated: null } },
    approval: { schemaVersion: 1, state: "pending", riskTier: "low", policy: "explicit" },
    capability: { publish: "draft_only" },
    mandate: "assist_only",
    materializedContentItemId: null,
    delivery: "none",
    isSavedTextChanged: false,
    revisionRequest: null,
    variantStatus: "draft",
    href: "/dashboard/launches/launch_1/variants/var_connect",
    ...overrides,
  };
}

function payload(proposals: ValidWorkflowRunProposal[]): WorkflowRunProposals {
  return {
    launches: [{ id: "launch_1", name: "Nurture", href: "/dashboard/launches/launch_1" }],
    objective: null,
    objectiveSource: null,
    proposals,
    summary: { total: proposals.length, pendingReview: proposals.length, approved: 0, materialized: 0, rejected: 0, blocked: 0, revoked: 0, scheduled: 0, sent: 0 },
  };
}

describe("workflow run proposal card: LinkedIn connection request (#644)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let response: WorkflowRunProposals;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(response), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function render(proposals: ValidWorkflowRunProposal[]) {
    response = payload(proposals);
    await act(async () => {
      root.render(createElement(WorkflowRunProposalsPanel, { runId: "run_1", refreshKey: "k", onSummaryChange: vi.fn() }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    return [...container.querySelectorAll('[data-testid="workflow-proposal-card"]')];
  }

  it("shows an empty connection note as \"No note\" and names the action", async () => {
    const [card] = await render([proposal()]);
    expect(card.querySelector('[data-testid="proposal-body"]')?.textContent).toBe("No note");
    expect(card.textContent).toContain("LinkedIn connection request");
    expect(card.textContent).not.toContain("Linkedin DM");
    // Still an ordinary pending proposal the operator approves.
    expect([...card.querySelectorAll("button")].some((button) => /approve/i.test(button.textContent ?? ""))).toBe(true);
  });

  it("shows a connection note's text, and every other card as before", async () => {
    const cards = await render([
      proposal({ variantId: "var_note", body: "Hi Alex, I'd like to connect about onboarding." }),
      proposal({ variantId: "var_dm", goal: { relationshipGoal: "warm_conversation", writingGoal: "replies" }, body: "Hi Alex" }),
    ]);
    expect(cards[0].querySelector('[data-testid="proposal-body"]')?.textContent).toBe("Hi Alex, I'd like to connect about onboarding.");
    expect(cards[0].textContent).toContain("LinkedIn connection request");
    expect(cards[1].querySelector('[data-testid="proposal-body"]')?.textContent).toBe("Hi Alex");
    expect(cards[1].textContent).toContain("Linkedin DM");
  });

  it("tells saved, scheduled and sent content apart (#553)", async () => {
    const saved = { materializedContentItemId: "content_1", approval: { schemaVersion: 1 as const, state: "approved" as const, riskTier: "low" as const, policy: "explicit" as const } };
    const words = {
      none: "Materialized · export only", scheduled: "Scheduled", sending: "Being sent · not confirmed",
      unconfirmed: "Marked as sent · not confirmed", sent: "Sent", failed: "Sending failed",
    } as const;
    const deliveries = Object.keys(words) as Array<keyof typeof words>;
    const cards = await render(deliveries.map((delivery) => proposal({ ...saved, delivery, variantId: `var_${delivery}` })));
    deliveries.forEach((delivery, index) => expect(cards[index]!.textContent).toContain(words[delivery]));
    expect(cards[0]!.textContent).not.toMatch(/sent/i);
  });

  it("doesn't call saved content approved after its text changed or the approval was withdrawn (#553)", async () => {
    const approval = { schemaVersion: 1 as const, riskTier: "low" as const, policy: "explicit" as const };
    const cards = await render([
      proposal({ materializedContentItemId: "content_1", isSavedTextChanged: true, approval: { ...approval, state: "approved" }, variantId: "var_changed" }),
      proposal({ materializedContentItemId: "content_2", approval: { ...approval, state: "revoked", revokedReason: "user" }, variantId: "var_revoked" }),
    ]);
    expect(cards[0]!.textContent).toContain("Approved · saved text is different");
    expect(cards[1]!.textContent).toContain("Revoked · user");
    for (const card of cards) expect(card.textContent).not.toContain("Materialized");
  });

  it("shows the audit and the agent's view of the text as two statements (#552)", async () => {
    const judged = (over: Partial<ValidWorkflowRunProposal["textJudgement"]>) => proposal({
      body: "Congrats!",
      textJudgement: {
        status: "judged", purpose: "greeting", voiceFile: "none",
        points: [
          { point: "reader", mark: "could_be_better", reason: "It would fit anybody." },
          { point: "aim", mark: "good", reason: null },
          { point: "tone", mark: "not_sure", reason: null },
          { point: "voice", mark: "not_judged", reason: null },
        ],
        counted: { characters: 312, lengthGuide: { for: "greeting", characters: 300 }, repeated: [{ claimId: "clm_1", text: "340 customers" }] },
        ...over,
      },
    });
    const [passed, worst, changed, old, noNote, withVoice] = await render([
      judged({}),
      { ...judged({}), variantId: "v2", audit: { verdict: "block", findings: [] } },
      { ...judged({ status: "other_version", points: [], purpose: null }), variantId: "v3" },
      proposal({ variantId: "v4", body: "Hi" }),
      { ...judged({ status: "no_text", points: [] }), variantId: "v5" },
      { ...judged({ voiceFile: "read", points: [{ point: "voice", mark: "good", reason: "Warm and brief." }] }), variantId: "v6" },
    ]);
    const block = (card: Element) => card.querySelector('[data-testid="proposal-text-judgement"]');
    expect(passed.textContent).toContain("Audit: pass");
    expect(passed.textContent).toContain("Not checked: whether the text is worth sending.");
    expect(block(passed)?.textContent).not.toContain("pass");
    expect(block(passed)?.textContent).toContain("The agent's own view. It is no permission to send and no promise of an answer.");
    const point = (name: string) => block(passed)?.querySelector(`[data-point="${name}"]`)?.textContent;
    expect(point("reader")).toBe("Use for the readercould be better — It would fit anybody.");
    expect(point("aim")).toBe("Fit with the aimgood");
    expect(point("tone")).toBe("Tonenot sure — no reason recorded");
    expect(point("voice")).toBe("Sounds like VOICE.mdnot judged, because the agent had no VOICE.md with text in it");
    expect(block(passed)?.textContent).toContain("312 characters. Guide for a greeting: about 300.");
    expect(block(passed)?.textContent).toContain("In the text more than once: “340 customers”");
    // The view of the text is the same whatever the audit says, and the buttons don't depend on it.
    expect(block(worst)?.textContent).toBe(block(passed)?.textContent);
    const buttons = (card: Element) => [...card.querySelectorAll("button")].map((button) => [button.textContent, button.disabled]);
    expect(buttons(old)).toEqual(buttons(passed));
    expect(block(changed)?.textContent).toContain("The agent's judgement was made for another version of this draft, so its remarks aren't shown.");
    expect(block(old)?.textContent).toContain("Not judged.");
    expect(block(noNote)).toBeNull();
    expect(block(withVoice)?.querySelector('[data-point="voice"]')?.textContent).toBe("Sounds like VOICE.mdgood, compared with the file as it was then — Warm and brief.");
  });
});
