// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ExploreTargetPlaybook } from "@/components/explore/explore-target-playbook";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    refresh: vi.fn(),
  }),
}));

describe("ExploreTargetPlaybook", () => {
  const mockContact = {
    id: "c1",
    name: "Özkan Taşlı",
    firstName: "Özkan",
    company: "outbids.lol",
    title: "Creator",
    platform: "x",
    platformHandle: "naxisty",
    relationshipGoal: "repost_amplification",
    relationshipGoalStatus: "not_started",
  };

  const mockPersona = {
    archetype: "Creator at Startup",
    tone: "Professional yet casual",
    summary: "Özkan is building outbids.lol",
    interests: ["Content creation", "Creator economy"],
    conversionTriggers: ["Expansion of content reach"],
    engagementFormats: ["Short-form video"],
  };

  it("renders Target Playbook card with strategy, action steps, and dispatch button", () => {
    const html = renderToStaticMarkup(
      createElement(ExploreTargetPlaybook, {
        contact: mockContact,
        persona: mockPersona,
      }),
    );

    expect(html).toContain("Target Playbook");
    expect(html).toContain("Organic Amplification &amp; Repost Plan");
    expect(html).toContain("Recommended Action Steps");
    expect(html).toContain("Suggested Angle / Copy");
    expect(html).toContain("Dispatch to Nurture Agent");
    expect(html).toContain("Copy Prompt");
  });

  it("renders in_progress feedback badge and re-dispatch button", () => {
    const html = renderToStaticMarkup(
      createElement(ExploreTargetPlaybook, {
        contact: {
          ...mockContact,
          relationshipGoalStatus: "in_progress",
        },
        persona: mockPersona,
      }),
    );

    expect(html).toContain("In Progress");
    expect(html).toContain("In Progress · Re-dispatch Agent Task");
    expect(html).toContain("Active Agent Nurture Task Staged");
  });

  it("renders achieved milestone feedback and re-run button", () => {
    const html = renderToStaticMarkup(
      createElement(ExploreTargetPlaybook, {
        contact: {
          ...mockContact,
          relationshipGoalStatus: "achieved",
        },
        persona: mockPersona,
      }),
    );

    expect(html).toContain("Achieved");
    expect(html).toContain("Goal Achieved · Re-run Sequence");
    expect(html).toContain("Relationship Goal Achieved!");
  });
  // #610 review: with no tactic (connect on a contact whose playbook platform isn't LinkedIn) the
  // card stayed blank, goal selector included, so the user couldn't switch goals.
  it("keeps the goal selector and says why when the goal has no tactic", () => {
    const html = renderToStaticMarkup(
      createElement(ExploreTargetPlaybook, {
        contact: { ...mockContact, relationshipGoal: "connect", relationshipGoalStatus: "in_progress" },
        persona: mockPersona,
      }),
    );

    expect(html).toContain("Target Playbook");
    expect(html).toContain("In Progress");
    expect(html).toContain("Connect");
    expect(html).toContain("Connect is LinkedIn-only, and this playbook is for Özkan&#x27;s X identity, so there is no connect tactic. Choose another goal, such as Follow Back.");
    expect(html).not.toContain("Dispatch to Nurture Agent");
    expect(html).not.toContain("Copy draft");
  });

  it("says the contact has no identity when the card has no platform", () => {
    const html = renderToStaticMarkup(
      createElement(ExploreTargetPlaybook, {
        contact: { ...mockContact, platform: undefined, platformHandle: undefined, relationshipGoal: "connect" },
        persona: mockPersona,
      }),
    );

    expect(html).toContain("Connect is LinkedIn-only, and Özkan has no LinkedIn identity, so there is no connect tactic. Choose another goal, such as Follow Back.");
  });

  it("names a contact whose first name may be the family name in full (#846)", () => {
    const html = renderToStaticMarkup(
      createElement(ExploreTargetPlaybook, {
        contact: { ...mockContact, name: "Nguyễn Văn Đức", firstName: "Nguyễn", lastName: "Văn Đức", relationshipGoal: "connect" },
        persona: mockPersona,
      }),
    );

    expect(html).toContain("this playbook is for Nguyễn Văn Đức&#x27;s X identity");
  });
  // #610 review: with no connection note the card showed an empty quote and a Copy draft button
  // that copied nothing.
  it("leaves out the draft section when the tactic has no draft", () => {
    const html = renderToStaticMarkup(
      createElement(ExploreTargetPlaybook, {
        contact: {
          ...mockContact,
          platform: "linkedin",
          platformHandle: "ozkan",
          relationshipGoal: "connect",
          seenPosts: [{ excerpt: "", seenAt: 1_800_000_000, scope: "shared" }],
        },
        persona: null,
      }),
    );

    expect(html).toContain("Dispatch to Nurture Agent");
    expect(html).not.toContain("Suggested Angle / Copy");
    expect(html).not.toContain("Copy draft");
  });

  it("keeps the draft section when there is a draft", () => {
    const html = renderToStaticMarkup(createElement(ExploreTargetPlaybook, { contact: mockContact, persona: mockPersona }));

    expect(html).toContain("Suggested Angle / Copy");
    expect(html).toContain("Copy draft");
  });


  it("shows the no-goal prerequisite instead of default follow-back fabrication", () => {
    const contactWithoutGoal = {
      ...mockContact,
      relationshipGoal: null,
      completenessScore: 26,
      seenPosts: [],
      interactions: [],
    };
    const html = renderToStaticMarkup(
      createElement(ExploreTargetPlaybook, {
        contact: contactWithoutGoal,
        persona: mockPersona,
      }),
    );

    expect(html).toContain("No relationship goal set");
    expect(html).not.toContain("Recommended Action Steps");
    expect(html).not.toContain("Dispatch to Nurture Agent");
    expect(html).not.toContain("Copy Prompt");
    expect(html).not.toContain("Copy draft");
  });

  it.each(["toString", "constructor", "__proto__"])("treats the stored goal %s as no goal", (relationshipGoal) => {
    const html = renderToStaticMarkup(
      createElement(ExploreTargetPlaybook, {
        contact: { ...mockContact, relationshipGoal },
        persona: mockPersona,
      }),
    );

    expect(html).toContain("No relationship goal set");
    expect(html).not.toContain("Dispatch to Nurture Agent");
  });

  it("shows the thin-evidence prerequisite with freshness facts", () => {
    const thinContact = {
      ...mockContact,
      relationshipGoal: "follow_back",
      completenessScore: 26,
      seenPosts: [],
      interactions: [],
    };
    const thinPersona = {
      archetype: null,
      tone: null,
      summary: null,
      interests: [],
      conversionTriggers: [],
      engagementFormats: [],
      confidence: 0.3,
    };
    const html = renderToStaticMarkup(
      createElement(ExploreTargetPlaybook, {
        contact: thinContact,
        persona: thinPersona,
      }),
    );

    expect(html).toContain("Thin evidence");
    expect(html).toContain("0 recent seen posts");
    expect(html).toContain("Profile completeness 26%");
    expect(html).not.toContain("Recommended Action Steps");
    expect(html).not.toContain("Dispatch to Nurture Agent");
    expect(html).not.toContain("Copy Prompt");
    expect(html).not.toContain("Copy draft");
  });

  it("counts and dates only the evidence the persona may use, not private posts or profile syncs", () => {
    const contact = {
      ...mockContact,
      relationshipGoal: "follow_back",
      identities: [{ platform: "x", lastSyncedAt: 1_900_000_000, statsUpdatedAt: 1_900_000_000, metricSnapshotAt: 1_900_000_000 }],
      seenPosts: [
        { excerpt: "Private one", seenAt: 1_800_000_000, scope: "local_only" },
        { excerpt: "Private two", seenAt: 1_800_000_100, scope: "local_only" },
      ],
      interactions: [{ interactionType: "like", direction: "outbound", occurredAt: 1_800_000_200, scope: "local_only" }],
    };
    const render = (overrides: Partial<typeof contact>) => renderToStaticMarkup(
      createElement(ExploreTargetPlaybook, {
        contact: { ...contact, ...overrides },
        persona: { ...mockPersona, interests: [], scope: "shared" },
      }),
    );

    const privateOnly = render({});
    expect(privateOnly).toContain("Thin evidence");
    expect(privateOnly).toContain("0 recent seen posts");
    expect(privateOnly).toContain("No recent signal timestamp");

    const sharedLike = render({ interactions: [{ interactionType: "like", direction: "outbound", occurredAt: 1_700_000_000, scope: "shared" }] });
    expect(sharedLike).toContain("Last signal 2023-11-14 22:13 UTC");
  });

  it("shows the waiting time of the run it starts, and sends the one that is chosen (#550)", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith("/dispatch-goal-tactic")) return Response.json({ error: "not here" }, { status: 404 });
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ rtxDispatched: true }, { status: 201 });
    }));
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(ExploreTargetPlaybook, { contact: mockContact, persona: mockPersona })));
      const slider = container.querySelector<HTMLInputElement>('input[type="range"]')!;
      expect(container.querySelector(`label[for="${slider.id}"]`)!.textContent).toBe("Wait after your last message");
      expect(container.textContent).toContain("5 days");
      expect(container.textContent).toContain("Entries are private unless they are saved as shared");
      const dispatch = () => act(async () => {
        [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Agent"))!.click();
      });
      await dispatch();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "9");
        slider.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(container.textContent).toContain("9 days");
      await dispatch();
      expect(bodies).toEqual([
        { goal: "repost_amplification", waitDaysAfterTouch: 5 },
        { goal: "repost_amplification", waitDaysAfterTouch: 9 },
      ]);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
