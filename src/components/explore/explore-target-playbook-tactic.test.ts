import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ExploreTargetPlaybookTactic } from "@/components/explore/explore-target-playbook-tactic";
import { generateGoalTactic } from "@/lib/personas/goal-tactics";

describe("ExploreTargetPlaybookTactic", () => {
  it("announces a dispatch error to screen readers", () => {
    const html = renderToStaticMarkup(createElement(ExploreTargetPlaybookTactic, {
      tactic: generateGoalTactic({ id: "c1", name: "Lee" }, { interests: ["Open source"] }, "follow_back")!,
      effectiveStatus: "not_started",
      copiedPrompt: false,
      copiedDraft: false,
      isDispatching: false,
      dispatchError: "No approved voice profile",
      onCopyPrompt: vi.fn(),
      onCopyDraft: vi.fn(),
      waitDays: 5,
      onWaitDaysChange: vi.fn(),
      onDispatch: vi.fn(),
    }));

    expect(html).toMatch(/<p role="alert"[^>]*>[^<]*No approved voice profile/);
  });
});
