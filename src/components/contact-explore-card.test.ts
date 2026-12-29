// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ContactExploreCardView,
  formatPlatformHandle,
  formatRelativeGeneratedAt,
} from "@/components/contact-explore-card";
import type { ContactExploreCard } from "@/lib/db/queries/contact-explore";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const baseContact = {
  id: "contact-1",
  name: "Test Contact",
  headline: null,
  avatarUrl: null,
  location: null,
};

const baseSharedPersona = {
  visibility: "shared" as const,
  archetype: "Builder",
  tone: "Direct",
  summary: "Visible summary",
  interests: ["AI"],
  confidence: 0.8,
  generatedAt: 1_700_000_000,
  stale: false,
  conversionTriggers: [] as string[],
  engagementFormats: [] as string[],
};

const absentExplore: ContactExploreCard = {
  contact: baseContact,
  persona: {
    visibility: "absent",
    archetype: null,
    tone: null,
    summary: null,
    interests: [],
    confidence: null,
    generatedAt: null,
    stale: null,
    conversionTriggers: [],
    engagementFormats: [],
  },
  identities: [],
  niches: [],
  relationship: null,
  org: null,
  recentPosts: [],
};

function sharedExplore(summary: string, stale = false): ContactExploreCard {
  return {
    contact: baseContact,
    persona: { ...baseSharedPersona, summary, stale },
    identities: [],
    niches: [],
    relationship: null,
    org: null,
    recentPosts: [],
  };
}

function account(platform: string, handle: string, isPrimary = false): ContactExploreCard["identities"][number] {
  return {
    id: handle,
    platform,
    platformHandle: handle,
    displayName: null,
    followersCount: null,
    followingCount: null,
    postsCount: null,
    listedCount: null,
    engagementRate: null,
    statsUpdatedAt: null,
    metricSnapshotAt: null,
    avatarUrl: null,
    bio: null,
    location: null,
    isVerified: false,
    platformCreatedAt: null,
    platformUrl: null,
    isPrimary,
    createdAt: 1,
  };
}

describe("ContactExploreCardView", () => {
  it("renders shared persona summary and niche chips", () => {
    const explore: ContactExploreCard = {
      contact: baseContact,
      persona: { ...baseSharedPersona, stale: false },
      identities: [],
      niches: [
        {
          id: "niche-1",
          name: "AI Builders",
          slug: "ai-builders",
          nicheType: "interest",
          weight: 0.9,
        },
      ],
      relationship: null,
      org: null,
      recentPosts: [],
    };

    const html = renderToStaticMarkup(
      createElement(ContactExploreCardView, { contactId: "contact-1", explore }),
    );
    expect(html).toContain("Visible summary");
    expect(html).toContain("AI Builders");
    expect(html).toContain('href="/dashboard/niches/niche-1"');
    expect(html).toContain("Regenerate");
    expect(html).not.toContain("Private persona");
  });

  it("renders absent state with generate affordance", () => {
    const html = renderToStaticMarkup(
      createElement(ContactExploreCardView, { contactId: "contact-1", explore: absentExplore }),
    );
    expect(html).toContain("No shared persona yet");
    expect(html).toContain("Generate persona");
  });

  it("renders stale shared persona with refresh affordance", () => {
    const html = renderToStaticMarkup(
      createElement(ContactExploreCardView, {
        contactId: "contact-1",
        explore: sharedExplore("Visible summary", true),
      }),
    );
    expect(html).toContain("Stale");
    expect(html).toContain("Refresh persona");
    expect(html).not.toContain("Regenerate");
  });

  it("formatPlatformHandle adds the X sigil and leaves other platforms alone", () => {
    expect(formatPlatformHandle("x", "username")).toBe("@username");
    expect(formatPlatformHandle("linkedin", "/in/name")).toBe("/in/name");
  });

  it("renders header, relationship chip, org badge, and recent posts", () => {
    const explore: ContactExploreCard = {
      contact: {
        id: "contact-1",
        name: "Ada Lovelace",
        headline: "Builder",
        avatarUrl: "https://example.com/ada.jpg",
        location: "London",
      },
      persona: {
        ...baseSharedPersona,
        conversionTriggers: ["case studies"],
        engagementFormats: ["threads"],
      },
      identities: [
        {
          id: "id-1",
          platform: "x",
          platformHandle: "@ada",
          displayName: "Ada Lovelace",
          followersCount: 1200,
          followingCount: 100,
          postsCount: 50,
          listedCount: 10,
          engagementRate: 0.05,
          statsUpdatedAt: null,
          metricSnapshotAt: null,
          avatarUrl: "https://example.com/ada.jpg",
          bio: "Math and machines",
          location: "London",
          isVerified: true,
          platformCreatedAt: 1_600_000_000,
          platformUrl: "https://x.com/ada",
          isPrimary: true,
          createdAt: 1_600_000_000,
        },
      ],
      niches: [],
      relationship: { label: "Follower", edgeType: "follows" },
      org: {
        id: "org-1",
        name: "Analytical Engines",
        domain: "engines.example",
        avatarUrl: null,
      },
      recentPosts: [
        {
          id: "post-1",
          contentType: "post",
          platform: "x",
          text: "Hello world",
          url: "https://example.com/post",
          publishedAt: 1_700_000_000,
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(ContactExploreCardView, { contactId: "contact-1", explore }),
    );
    expect(html).toContain("Ada Lovelace");
    expect(html).toContain("Verified");
    expect(html).toContain("Follower");
    expect(html).toContain("Analytical Engines");
    expect(html).toContain("/dashboard/organizations/org-1");
    expect(html).toContain("What converts them");
    expect(html).toContain("case studies");
    expect(html).toContain("Hello world");
    expect(html).toContain("View post");
    expect(html).toContain("href=\"https://x.com/ada\"");
    expect(html).toContain("1,200 followers");
    expect(html).not.toContain("Followers:");
  });


  it("uses the same recency-ordered identity as dispatch in the playbook preview", () => {
    const identity = (overrides: Partial<ContactExploreCard["identities"][number]>): ContactExploreCard["identities"][number] => ({
      id: "identity",
      platform: "x",
      platformHandle: "handle",
      displayName: null,
      followersCount: null,
      followingCount: null,
      postsCount: null,
      listedCount: null,
      engagementRate: null,
      statsUpdatedAt: null,
      metricSnapshotAt: null,
      lastSyncedAt: null,
      avatarUrl: null,
      bio: null,
      location: null,
      isVerified: null,
      platformCreatedAt: null,
      platformUrl: null,
      isPrimary: false,
      createdAt: 1,
      ...overrides,
    });
    const explore: ContactExploreCard = {
      ...sharedExplore("Visible summary"),
      contact: {
        ...baseContact,
        relationshipGoal: "follow_back",
        relationshipGoalStatus: "not_started",
      },
      identities: [
        identity({ id: "x-old", platform: "x", platformHandle: "x-old", followersCount: 5_000, createdAt: 100, lastSyncedAt: 100 }),
        identity({ id: "li-recent", platform: "linkedin", platformHandle: "li-recent", followersCount: 10, createdAt: 200, lastSyncedAt: 300 }),
      ],
    };

    const html = renderToStaticMarkup(
      createElement(ContactExploreCardView, { contactId: "contact-1", explore }),
    );

    expect(html).toContain("Send a connection request to @li-recent");
    expect(html).not.toContain("Send a connection request to @x-old");
  });


  it("uses the goal-eligible identity in the connect playbook preview", () => {
    const identity = (overrides: Partial<ContactExploreCard["identities"][number]>): ContactExploreCard["identities"][number] => ({
      id: "identity",
      platform: "x",
      platformHandle: "handle",
      displayName: null,
      followersCount: null,
      followingCount: null,
      postsCount: null,
      listedCount: null,
      engagementRate: null,
      statsUpdatedAt: null,
      metricSnapshotAt: null,
      lastSyncedAt: null,
      avatarUrl: null,
      bio: null,
      location: null,
      isVerified: null,
      platformCreatedAt: null,
      platformUrl: null,
      isPrimary: false,
      createdAt: 1,
      ...overrides,
    });
    const explore: ContactExploreCard = {
      ...sharedExplore("Visible summary"),
      contact: {
        ...baseContact,
        relationshipGoal: "connect",
        relationshipGoalStatus: "not_started",
      },
      identities: [
        identity({ id: "li-first", platform: "linkedin", platformHandle: "li-first", followersCount: 10, createdAt: 100, lastSyncedAt: 100 }),
        identity({ id: "x-primary", platform: "x", platformHandle: "x-primary", followersCount: 5_000, createdAt: 200, lastSyncedAt: 300, isPrimary: true }),
      ],
    };

    const html = renderToStaticMarkup(
      createElement(ContactExploreCardView, { contactId: "contact-1", explore }),
    );

    expect(html).toContain("Send a connection request to @li-first");
    expect(html).not.toContain("Send a connection request to @x-primary");
  });

  it("hides the duplicate profile and empty audience sections on the contact page", () => {
    const html = renderToStaticMarkup(
      createElement(ContactExploreCardView, {
        contactId: "contact-1",
        explore: {
          ...absentExplore,
          org: {
            id: "org-rtx",
            name: "RealTimeX.ai",
            domain: "realtimex.ai",
            avatarUrl: null,
          },
          identities: [
            {
              id: "fb-1",
              platform: "facebook",
              platformHandle: "ledangtrung",
              displayName: null,
              followersCount: null,
              followingCount: null,
              postsCount: null,
              listedCount: null,
              engagementRate: null,
              statsUpdatedAt: null,
              metricSnapshotAt: null,
              avatarUrl: "https://broken.example/fb.png",
              bio: null,
              location: null,
              isVerified: false,
              platformCreatedAt: null,
              platformUrl: null,
              isPrimary: false,
              createdAt: 1,
            },
          ],
        },
        showIdentityHeader: false,
      }),
    );
    expect(html).not.toContain("Audience profile");
    expect(html).not.toContain("@ RealTimeX.ai");
    expect(html).not.toContain("No shared niche memberships yet");
    expect(html).not.toContain("No synced posts yet");
    expect(html).not.toContain("Followers:");
    expect(html).toContain("Facebook");
    expect(html).toContain("ledangtrung");
  });

  it("does not repeat interest names as a separate niches card", () => {
    const html = renderToStaticMarkup(
      createElement(ContactExploreCardView, {
        contactId: "contact-1",
        explore: {
          ...sharedExplore("Visible summary"),
          niches: [
            {
              id: "niche-1",
              name: "AI",
              slug: "ai",
              nicheType: "interest",
              weight: 0.85,
            },
          ],
        },
        showIdentityHeader: false,
      }),
    );
    expect(html).toContain("AI");
    expect(html).not.toContain("Niches");
    expect(html).not.toContain("85%");
  });

  it("shows local-only badge without generate affordance", () => {
    const explore: ContactExploreCard = {
      contact: baseContact,
      persona: {
        visibility: "local_only",
        archetype: null,
        tone: null,
        summary: null,
        interests: [],
        confidence: null,
        generatedAt: null,
        stale: null,
        conversionTriggers: [],
        engagementFormats: [],
      },
      identities: [],
      niches: [],
      relationship: null,
      org: null,
      recentPosts: [],
    };

    const html = renderToStaticMarkup(
      createElement(ContactExploreCardView, { contactId: "contact-1", explore }),
    );
    expect(html).toContain("Private persona");
    expect(html).toContain("Re-scope it before generating a shared one");
    expect(html).not.toContain("Generate persona");
    expect(html).not.toContain("case studies");
  });

  describe("the Target Playbook without a shared persona", () => {
    const withGoal = (visibility: "absent" | "local_only", overrides: Partial<ContactExploreCard> = {}): ContactExploreCard => ({
      ...absentExplore,
      contact: { ...baseContact, relationshipGoal: "follow_back", relationshipGoalStatus: "not_started" },
      persona: { ...absentExplore.persona, visibility },
      identities: [account("x", "ada", true)],
      ...overrides,
    });
    const playbookHtml = (explore: ContactExploreCard, archived?: boolean) => {
      const page = document.createElement("div");
      page.innerHTML = renderToStaticMarkup(
        createElement(ContactExploreCardView, { contactId: "contact-1", explore, archived }),
      );
      const title = [...page.querySelectorAll('[data-slot="card-title"]')].find((node) => node.textContent === "Target Playbook");
      return title?.closest('[data-slot="card"]')?.outerHTML ?? null;
    };

    it("shows thin evidence, and nothing that tells a private persona from none", () => {
      const absent = playbookHtml(withGoal("absent"));
      expect(absent).toContain("Thin evidence");
      expect(absent).not.toContain("Dispatch to Nurture Agent");
      expect(playbookHtml(withGoal("local_only"))).toBe(absent);
    });

    it("offers the tactic when a shared seen post is evidence enough, as the dispatch does", () => {
      const html = playbookHtml(withGoal("absent", {
        seenPosts: [{ excerpt: "Shipping a local-first CRM", seenAt: 1_800_000_000, scope: "shared" }],
      }));
      expect(html).toContain("Dispatch to Nurture Agent");
    });

    it("stays away for an archived contact, as before", () => {
      expect(playbookHtml(withGoal("absent"), true)).toBeNull();
      expect(playbookHtml(sharedExplore("Visible summary"), true)).toContain("Target Playbook");
    });
  });

  it("formatRelativeGeneratedAt stays relative beyond seven days", () => {
    const now = 2_000_000_000;
    expect(formatRelativeGeneratedAt(now - 30, now)).toBe("just now");
    expect(formatRelativeGeneratedAt(now - 120, now)).toBe("2m ago");
    expect(formatRelativeGeneratedAt(now - 86_400 * 10, now)).toBe("10d ago");
    expect(formatRelativeGeneratedAt(now - 86_400 * 14, now)).toBe("2w ago");
    expect(formatRelativeGeneratedAt(now - 86_400 * 60, now)).toBe("2mo ago");
    expect(formatRelativeGeneratedAt(now - 86_400 * 400, now)).toBe("1y ago");
  });
});

describe("ContactExploreCardView interactions", () => {
  let container: HTMLDivElement;
  let root: Root;
  let actWarnings: string[];

  beforeEach(() => {
    vi.restoreAllMocks();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    actWarnings = [];
    vi.spyOn(console, "error").mockImplementation((message) => {
      if (typeof message === "string" && message.includes("act(...)")) {
        actWarnings.push(message);
      }
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    expect(actWarnings).toEqual([]);
    vi.restoreAllMocks();
  });

  async function renderCard(props: { contactId: string; explore: ContactExploreCard }) {
    await act(async () => {
      root.render(createElement(ContactExploreCardView, props));
    });
  }

  function buttonByText(text: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll("button")).find(
      (node) => node.textContent?.includes(text),
    );
    if (!button) {
      throw new Error(`Button not found: ${text}`);
    }
    return button;
  }

  async function chooseGoal(from: string, to: string) {
    await act(async () => {
      buttonByText(from).dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }),
      );
    });
    const item = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (node) => node.textContent?.includes(to),
    );
    if (!item) throw new Error(`Goal not found: ${to}`);
    await act(async () => item.click());
  }

  it.each(["pending", "failed"])("shows the account that fits the chosen goal while the save is %s", async (save) => {
    const saveGoal = vi.fn(() =>
      save === "pending" ? new Promise<Response>(() => {}) : Promise.reject(new Error("offline")),
    );
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) =>
      init?.method === "PATCH" ? saveGoal() : Promise.resolve(Response.json({}, { status: 404 })),
    ));
    const explore = {
      ...sharedExplore("Visible summary"),
      contact: { ...baseContact, relationshipGoal: "follow_back", relationshipGoalStatus: "not_started" },
      identities: [account("x", "ada_x", true), account("linkedin", "ada-li")],
    };
    const connectStep = "Send a connection request to @ada-li";

    try {
      await renderCard({ contactId: "contact-1", explore });
      expect(container.textContent).toContain("Follow @ada_x");

      await chooseGoal("Follow Back", "Connect");
      expect(saveGoal).toHaveBeenCalledOnce();
      expect(container.textContent).toContain(connectStep);

      // A reload brings the stored goal again, and the card keeps showing the chosen one.
      await renderCard({ contactId: "contact-1", explore: { ...explore } });
      expect(container.textContent).toContain(connectStep);

      await chooseGoal("Connect", "Follow Back");
      expect(container.textContent).toContain("Follow @ada_x");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  function playbookOf(id: string, name: string, relationshipGoal: string): { contactId: string; explore: ContactExploreCard } {
    return {
      contactId: id,
      explore: {
        ...sharedExplore("Visible summary"),
        contact: { ...baseContact, id, name, relationshipGoal, relationshipGoalStatus: "not_started" },
        identities: [account("linkedin", `${id}-li`, true)],
      },
    };
  }

  /** Answers a POST or PATCH when the test says so, and everything else with nothing. */
  function stubHeldFetch(method: "POST" | "PATCH") {
    let answer: (body: unknown, status?: number) => void = () => {
      throw new Error(`No ${method} was sent`);
    };
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) =>
      init?.method === method
        ? new Promise<Response>((resolve) => {
            answer = (body, status = 200) => resolve(Response.json(body, { status }));
          })
        : Promise.resolve(Response.json({}, { status: 404 })),
    ));
    return async (body: unknown, status?: number) => {
      await act(async () => {
        answer(body, status);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
  }

  it("starts over with the next contact's own goal and status", async () => {
    const answer = stubHeldFetch("POST");
    try {
      await renderCard(playbookOf("ann", "Ann", "follow_back"));
      await chooseGoal("Follow Back", "Partnership");
      await act(async () => buttonByText("Dispatch to Nurture Agent").click());
      await answer({ success: true, rtxDispatched: true, runbook: null }, 201);
      expect(container.textContent).toContain("In Progress");

      await renderCard(playbookOf("ben", "Ben", "warm_conversation"));
      expect(container.textContent).toContain("DM Outreach for Ben");
      expect(container.textContent).not.toContain("In Progress");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["contact", "goal"])("does not mark another %s when a dispatch answers late", async (changed) => {
    const answer = stubHeldFetch("POST");
    try {
      await renderCard(playbookOf("ann", "Ann", "follow_back"));
      await act(async () => buttonByText("Dispatch to Nurture Agent").click());
      if (changed === "contact") await renderCard(playbookOf("ben", "Ben", "follow_back"));
      else await chooseGoal("Follow Back", "Partnership");
      await answer({ success: true, rtxDispatched: true, runbook: null }, 201);

      expect(container.textContent).toContain(changed === "contact" ? "Strategy for Ben" : "Partnership / Collab");
      expect(container.textContent).not.toContain("In Progress");
      expect(container.textContent).not.toContain("Active Agent Nurture Task Staged");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says that no agent got the run, and keeps saying it, instead of showing progress", async () => {
    const answer = stubHeldFetch("POST");
    try {
      await renderCard(playbookOf("ann", "Ann", "follow_back"));
      await act(async () => buttonByText("Dispatch to Nurture Agent").click());
      vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true });
      await answer({ success: true, rtxDispatched: false, task: { status: "blocked" }, runbook: null }, 201);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "No agent got this run, so nothing was started. Its task is marked blocked. Check RealTimeX and dispatch again.",
      );
      expect(container.textContent).not.toContain("In Progress");
      expect(container.textContent).not.toContain("Active Agent Nurture Task Staged");
      expect(buttonByText("Dispatch to Nurture Agent").disabled).toBe(false);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("does not give the next contact a goal that was saved late for the last one", async () => {
    const answer = stubHeldFetch("PATCH");
    try {
      await renderCard(playbookOf("ann", "Ann", "follow_back"));
      await chooseGoal("Follow Back", "Partnership");
      await renderCard(playbookOf("ben", "Ben", "warm_conversation"));
      await answer({});
      expect(container.textContent).toContain("DM Outreach for Ben");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("generates persona, swaps projection, and sends force:false", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        generated: true,
        persona: {
          ...absentExplore.persona,
          visibility: "shared",
          summary: "Generated summary",
          stale: false,
          generatedAt: 1_800_000_000,
          conversionTriggers: [],
          engagementFormats: [],
        },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderCard({ contactId: "contact-1", explore: absentExplore });
    await act(async () => {
      buttonByText("Generate persona").click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/contacts/contact-1/generate-persona",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ force: false }),
      }),
    );
    expect(container.textContent).toContain("Generated summary");
    vi.unstubAllGlobals();
  });

  it("regenerates with force:true and shows API errors inline", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        json: async () => ({ error: "Insufficient evidence for persona generation" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          generated: true,
          persona: {
            ...baseSharedPersona,
            summary: "Regenerated summary",
            stale: false,
          },
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    await renderCard({
      contactId: "contact-1",
      explore: sharedExplore("Visible summary", false),
    });

    await act(async () => {
      buttonByText("Regenerate").click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      body: JSON.stringify({ force: true }),
    });
    expect(container.textContent).toContain("Insufficient evidence for persona generation");

    await act(async () => {
      buttonByText("Regenerate").click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Regenerated summary");
    vi.unstubAllGlobals();
  });

  it("refreshes stale persona with force:false", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        generated: true,
        persona: {
          ...baseSharedPersona,
          summary: "Refreshed summary",
          stale: false,
        },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderCard({
      contactId: "contact-1",
      explore: sharedExplore("Stale summary", true),
    });
    await act(async () => {
      buttonByText("Refresh persona").click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/contacts/contact-1/generate-persona",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ force: false }),
      }),
    );
    expect(container.textContent).toContain("Refreshed summary");
    expect(container.textContent).not.toContain("Stale summary");
    vi.unstubAllGlobals();
  });

  it("disables the button while generation is in flight", async () => {
    let resolveFetch: ((value: unknown) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await renderCard({ contactId: "contact-1", explore: absentExplore });

    await act(async () => {
      buttonByText("Generate persona").click();
    });

    const button = buttonByText("Generate persona");
    expect(button.disabled).toBe(true);
    expect(container.querySelector(".animate-spin")).toBeTruthy();

    await act(async () => {
      resolveFetch?.({
        ok: true,
        json: async () => ({
          generated: true,
          persona: {
            ...baseSharedPersona,
            summary: "Done",
            stale: false,
          },
        }),
      });
      await Promise.resolve();
    });

    expect(buttonByText("Regenerate").disabled).toBe(false);
    vi.unstubAllGlobals();
  });

  it("resets optimistic state when contactId or server projection changes", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        generated: true,
        persona: {
          ...baseSharedPersona,
          summary: "Optimistic summary",
          stale: false,
        },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderCard({ contactId: "contact-1", explore: absentExplore });
    await act(async () => {
      buttonByText("Generate persona").click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Optimistic summary");

    await renderCard({
      contactId: "contact-2",
      explore: sharedExplore("Server summary for contact 2", false),
    });

    expect(container.textContent).toContain("Server summary for contact 2");
    expect(container.textContent).not.toContain("Optimistic summary");
    vi.unstubAllGlobals();
  });

  it("ignores stale in-flight responses after contact rerender", async () => {
    let resolveA: ((value: unknown) => void) | undefined;
    const fetchMock = vi.fn((url: string) => {
      if (url.includes("contact-a")) {
        return new Promise((resolve) => {
          resolveA = resolve;
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          generated: true,
          persona: {
            ...baseSharedPersona,
            summary: "Contact B summary",
            stale: false,
          },
        }),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderCard({ contactId: "contact-a", explore: absentExplore });
    await act(async () => {
      buttonByText("Generate persona").click();
    });

    await renderCard({
      contactId: "contact-b",
      explore: sharedExplore("Server summary for contact B", false),
    });
    expect(container.textContent).toContain("Server summary for contact B");
    expect(container.textContent).not.toContain("Contact A summary");

    await act(async () => {
      buttonByText("Regenerate").click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Contact B summary");

    await act(async () => {
      resolveA?.({
        ok: true,
        json: async () => ({
          generated: true,
          persona: {
            ...baseSharedPersona,
            summary: "Contact A summary",
            stale: false,
          },
        }),
      });
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Contact B summary");
    expect(container.textContent).not.toContain("Contact A summary");
    vi.unstubAllGlobals();
  });

  it("ignores stale JSON completion after contact rerender", async () => {
    let resolveJson: ((value: unknown) => void) | undefined;
    const fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          new Promise((resolve) => {
            resolveJson = resolve;
          }),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await renderCard({ contactId: "contact-a", explore: absentExplore });
    await act(async () => {
      buttonByText("Generate persona").click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    await renderCard({
      contactId: "contact-b",
      explore: sharedExplore("Server summary for contact B", false),
    });
    expect(container.textContent).toContain("Server summary for contact B");
    expect(container.textContent).not.toContain("Contact A summary");

    await act(async () => {
      resolveJson?.({
        generated: true,
        persona: {
          ...baseSharedPersona,
          summary: "Contact A summary",
          stale: false,
        },
      });
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Server summary for contact B");
    expect(container.textContent).not.toContain("Contact A summary");
    vi.unstubAllGlobals();
  });
});
