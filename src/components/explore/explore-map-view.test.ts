// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ExploreContactDrawer } from "@/components/explore/explore-contact-drawer";
import { ExploreMapView } from "@/components/explore/explore-map-view";
import { formatExploreMapBadge } from "@/components/explore/explore-map-utils";
import { AppSidebar } from "@/components/app-sidebar";
import type { ContactExploreCard } from "@/lib/db/queries/contact-explore";
import packageMetadata from "../../../package.json";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/explore",
  useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock("next/image", () => ({
  default: (props: { alt: string }) => createElement("img", { alt: props.alt }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    className,
  }: {
    href: string;
    children: React.ReactNode;
    className?: string;
  }) => createElement("a", { href, className }, children),
}));

vi.mock("@/components/ui/sidebar", () => ({
  Sidebar: ({ children }: { children: React.ReactNode }) => createElement("aside", null, children),
  SidebarHeader: ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => createElement("div", { className, "data-testid": "app-sidebar-header" }, children),
  SidebarContent: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
  SidebarGroup: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
  SidebarGroupContent: ({ children }: { children: React.ReactNode }) =>
    createElement("div", null, children),
  SidebarMenu: ({ children }: { children: React.ReactNode }) => createElement("ul", null, children),
  SidebarMenuItem: ({ children }: { children: React.ReactNode }) => createElement("li", null, children),
  SidebarMenuBadge: ({ children }: { children: React.ReactNode }) => createElement("span", null, children),
  SidebarMenuButton: ({
    children,
    asChild,
  }: {
    children: React.ReactNode;
    asChild?: boolean;
  }) => (asChild ? children : createElement("button", null, children)),
  SidebarFooter: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
  SidebarTrigger: () => createElement("button", null, "Toggle Sidebar"),
}));

const exploreFixture: ContactExploreCard = {
  contact: {
    id: "contact-1",
    name: "Drawer Contact",
    headline: null,
    avatarUrl: null,
    location: null,
  },
  persona: {
    visibility: "shared",
    archetype: null,
    tone: null,
    summary: "Drawer summary",
    interests: [],
    confidence: null,
    generatedAt: null,
    stale: false,
    conversionTriggers: [],
    engagementFormats: [],
  },
  identities: [],
  niches: [],
  relationship: null,
  org: null,
  recentPosts: [],
};

describe("formatExploreMapBadge", () => {
  it("renders truncated and untruncated variants", () => {
    expect(
      formatExploreMapBadge({
        totalContacts: 12,
        shownContacts: 12,
        truncated: false,
        nodes: [{ kind: "niche" }, { kind: "niche" }, { kind: "contact" }],
      }),
    ).toBe("12 people · 2 niches");

    expect(
      formatExploreMapBadge({
        totalContacts: 40,
        shownContacts: 20,
        truncated: true,
        nodes: [{ kind: "niche" }],
      }),
    ).toBe("Showing 20 of 40 people · 1 niches");
  });
});

describe("AppSidebar explore entry", () => {
  it("renders the Explore link and sidebar chrome", () => {
    const html = renderToStaticMarkup(createElement(AppSidebar));
    const container = document.createElement("div");
    container.innerHTML = html;
    const header = container.querySelector('[data-testid="app-sidebar-header"]');

    expect(html).toContain("Explore");
    expect(html).toContain("/dashboard/explore");
    expect(html).toContain("/dashboard/quarantine");
    expect(html).not.toContain("Navigation");
    expect(header?.classList.contains("h-14")).toBe(true);
    expect(header?.querySelector("button")?.textContent).toBe("Toggle Sidebar");
    expect(html).toContain(`Signals version ${packageMetadata.version}`);
  });

  it("shows the quarantine awaiting count when work needs review", () => {
    const html = renderToStaticMarkup(createElement(AppSidebar, { quarantineCount: 12 }));

    expect(html).toContain("Quarantine");
    expect(html).toContain(">12<");
  });
});

vi.mock("@/components/explore/explore-map-force-graph", () => ({
  ExploreMapCanvas: (props: {
    highlightedNicheId: string | null;
    layers: { follows: boolean; niches: boolean };
    onContactClick: (contactId: string) => void;
  }) =>
    createElement("button", {
      "data-testid": "explore-map-canvas",
      "data-drawn": JSON.stringify([props.highlightedNicheId, props.layers.follows, props.layers.niches]),
      onClick: () => props.onContactClick("peer"),
    }),
}));

function mockFetchPair(
  mapBody: Record<string, unknown>,
  contactTotal = 1,
) {
  return vi.fn().mockImplementation((url: string) => {
    if (url.includes("/api/contacts")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ total: contactTotal, data: [] }),
      });
    }
    return Promise.resolve({
      ok: true,
      json: async () => mapBody,
    });
  });
}

describe("ExploreMapView", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    class ResizeObserverMock {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe() {
        this.callback(
          [{ contentRect: { width: 800, height: 600 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverMock);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders no-owner empty state with choose and create CTAs when candidates exist", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetchPair(
        {
          nodes: [],
          edges: [],
          meta: {
            ownerContactId: null,
            owner: null,
            totalContacts: 0,
            shownContacts: 0,
            truncated: false,
            limit: 200,
          },
        },
        2,
      ),
    );

    await act(async () => {
      root.render(createElement(ExploreMapView));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Set yourself to see your audience");
    expect(container.textContent).toContain("Choose my contact");
    expect(container.textContent).toContain("Create my profile");
    expect(container.textContent).not.toContain("update_contact");
  });

  it("renders create-only CTA when no contact candidates exist", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetchPair(
        {
          nodes: [],
          edges: [],
          meta: {
            ownerContactId: null,
            owner: null,
            totalContacts: 0,
            shownContacts: 0,
            truncated: false,
            limit: 200,
          },
        },
        0,
      ),
    );

    await act(async () => {
      root.render(createElement(ExploreMapView));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Create my profile");
    expect(container.textContent).not.toContain("Choose my contact");
  });

  it("falls back to both CTAs when the candidate-count fetch fails but the map succeeds", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url.includes("/api/contacts")) {
          return Promise.reject(new Error("contacts unavailable"));
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({
            nodes: [],
            edges: [],
            meta: {
              ownerContactId: null,
              owner: null,
              totalContacts: 0,
              shownContacts: 0,
              truncated: false,
              limit: 200,
            },
          }),
        });
      }),
    );

    await act(async () => {
      root.render(createElement(ExploreMapView));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Set yourself to see your audience");
    expect(container.textContent).toContain("Choose my contact");
    expect(container.textContent).toContain("Create my profile");
    expect(container.textContent).not.toContain("Could not load audience map");
  });

  it("renders no-audience empty state with owner chip even when owner has niches in the payload", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetchPair({
        nodes: [
          {
            id: "contact:owner",
            kind: "contact",
            entityId: "owner",
            label: "Owner",
            avatarUrl: null,
            isOwner: true,
            followersCount: null,
            nicheIds: ["niche-1"],
          },
          {
            id: "niche:niche-1",
            kind: "niche",
            entityId: "niche-1",
            label: "Builders",
            nicheType: "interest",
            memberCount: 1,
          },
        ],
        edges: [],
        meta: {
          ownerContactId: "owner",
          owner: { id: "owner", name: "Owner", avatarUrl: null },
          totalContacts: 0,
          shownContacts: 0,
          truncated: false,
          limit: 200,
        },
      }),
    );

    await act(async () => {
      root.render(createElement(ExploreMapView));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("No audience connections synced yet");
    expect(container.textContent).toContain("linked to your audience graph yet");
    expect(container.textContent).toContain("You: Owner");
    expect(container.textContent).toContain("Change");
    expect(container.querySelector('[data-testid="explore-map-canvas"]')).toBeNull();
  });

  it("renders owner chip on loaded graph state", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetchPair({
        nodes: [
          {
            id: "contact:owner",
            kind: "contact",
            entityId: "owner",
            label: "Owner",
            avatarUrl: null,
            isOwner: true,
            followersCount: 10,
            nicheIds: [],
          },
        ],
        edges: [],
        meta: {
          ownerContactId: "owner",
          owner: { id: "owner", name: "Owner", avatarUrl: null },
          totalContacts: 1,
          shownContacts: 1,
          truncated: false,
          limit: 200,
        },
      }),
    );

    await act(async () => {
      root.render(createElement(ExploreMapView));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("You: Owner");
    const change = [...container.querySelectorAll("button")].find((button) => button.textContent === "Change")!;
    // The row lies over the map and lets clicks through; the chip with the button takes them.
    expect(change.closest(".pointer-events-auto, .pointer-events-none")?.classList).toContain("pointer-events-auto");
    // On a phone, chip and count need two rows, else the count covers the button.
    expect(change.closest(".pointer-events-none")?.classList).toContain("flex-wrap");
    expect(change.closest(".pointer-events-none")?.textContent).toContain("1 people");
  });

  it("highlights a niche with a link to a new launch and hides lines without a request, and opens the drawer on a contact", async () => {
    const nicheNode = (id: string, label: string, memberCount: number) => ({
      id: `niche:${id}`, kind: "niche", entityId: id, label, nicheType: "interest", memberCount,
    });
    const loadMap = mockFetchPair({
      nodes: [nicheNode("n1", "Robotics", 1), nicheNode("n2", "AI agents", 12)],
      edges: [],
      meta: {
        ownerContactId: "owner",
        owner: { id: "owner", name: "Owner", avatarUrl: null },
        totalContacts: 12,
        shownContacts: 12,
        truncated: false,
        limit: 200,
      },
    });
    const fetchMock = vi.fn((url: string) =>
      url === "/api/contacts/peer/explore" ? Promise.resolve(Response.json(exploreFixture)) : loadMap(url),
    );
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => {
      root.render(createElement(ExploreMapView));
      await Promise.resolve();
      await Promise.resolve();
    });
    const requests = fetchMock.mock.calls.length;
    const canvas = () => container.querySelector<HTMLElement>('[data-testid="explore-map-canvas"]')!;
    const drawn = () => JSON.parse(canvas().dataset.drawn!);
    const press = async (element: HTMLElement) => act(async () => element.click());

    const chips = [...container.querySelectorAll<HTMLElement>('[aria-label="Highlight a niche"] button')];
    expect(chips.map((chip) => chip.textContent)).toEqual(["AI agents12 members", "Robotics1 member"]);
    expect(drawn()).toEqual([null, true, true]);
    const newLaunch = () => container.querySelector('a[href^="/dashboard/launches"]');
    const announced = () => container.querySelector('[role="status"]')!.textContent;
    expect(newLaunch()).toBeNull();
    expect(announced()).toBe("");
    await press(chips[1]);
    expect(drawn()[0]).toBe("n1");
    expect(newLaunch()?.textContent).toBe("New launch for Robotics");
    expect(newLaunch()?.getAttribute("href")).toBe("/dashboard/launches?audienceNiche=n1");
    expect(announced()).toContain("starts a launch for Robotics");
    expect(container.querySelector('a[href="/dashboard/niches/n1"]')?.textContent).toBe("About Robotics");
    expect(chips.map((chip) => chip.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    await press(chips[0]);
    expect(drawn()[0]).toBe("n2");
    await press(chips[0]);
    expect(drawn()[0]).toBeNull();
    expect(newLaunch()).toBeNull();

    const [follows, niches] = container.querySelectorAll<HTMLElement>('[role="switch"]');
    await press(follows);
    expect(drawn()).toEqual([null, false, true]);
    await press(niches);
    expect(drawn()).toEqual([null, false, false]);
    expect(fetchMock.mock.calls.length).toBe(requests);

    await press(canvas());
    expect(fetchMock).toHaveBeenLastCalledWith("/api/contacts/peer/explore");
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("Drawer summary");
  });
});

describe("ExploreContactDrawer", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  async function flushEffects() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("renders contact page fallback anchor on fetch error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({ error: "boom" }),
      }),
    );

    await act(async () => {
      root.render(
        createElement(ExploreContactDrawer, {
          contactId: "contact-1",
          open: true,
          onOpenChange: () => {},
        }),
      );
    });
    await flushEffects();

    const link = document.body.querySelector('a[href="/dashboard/contacts/contact-1"]');
    expect(link).toBeTruthy();
    expect(link?.textContent).toContain("Open contact page");
  });

  it("renders ContactExploreCardView output when explore fetch succeeds", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => exploreFixture,
      }),
    );

    await act(async () => {
      root.render(
        createElement(ExploreContactDrawer, {
          contactId: "contact-1",
          open: true,
          onOpenChange: () => {},
        }),
      );
    });
    await flushEffects();

    expect(document.body.textContent).toContain("Drawer summary");
  });

  it("shows the goal that was saved in the drawer when the contact is opened again", async () => {
    const goals: Record<string, string> = { "contact-1": "follow_back", "contact-2": "follow_back" };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const [, id, view] = /contacts\/([^/]+)\/?(\w*)/.exec(url)!;
      if (init?.method === "PATCH") goals[id] = JSON.parse(String(init.body)).relationshipGoal;
      return view === "explore" || init?.method === "PATCH"
        ? Response.json({
            ...exploreFixture,
            contact: { ...exploreFixture.contact, id, relationshipGoal: goals[id], relationshipGoalStatus: "not_started" },
          })
        : Response.json({}, { status: 404 });
    }));
    const open = async (contactId: string) => {
      await act(async () => {
        root.render(createElement(ExploreContactDrawer, { contactId, open: true, onOpenChange: () => {} }));
      });
      await flushEffects();
    };
    const goalButton = () => document.body.querySelector<HTMLElement>('button[aria-haspopup="menu"]')!;

    await open("contact-1");
    await act(async () => {
      goalButton().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    });
    const partnership = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
      item.textContent?.includes("Partnership"),
    )!;
    await act(async () => partnership.click());
    await flushEffects();

    await open("contact-2");
    expect(goalButton().textContent).toContain("Follow Back");
    await open("contact-1");
    expect(goalButton().textContent).toContain("Partnership");
  });
});
