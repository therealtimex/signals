// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ContactAvatarUpload } from "@/components/contact-avatar-upload";
import { ContactDetailClient } from "@/app/dashboard/contacts/[id]/contact-detail-client";
import { ContactRelationshipSection } from "@/components/contact-relationship-section";
import { ContactTimelineTab, filesFromDataTransfer } from "@/components/contact-timeline-tab";
import { ActivityMarkdown } from "@/components/activity-markdown";
import type { ContactExploreCard } from "@/lib/db/queries/contact-explore";
import type { ContactWithIdentities } from "@/lib/db/types";

// Stable across renders: EnrichContactButton's polling effect depends on the router identity.
const router = vi.hoisted(() => ({ refresh: () => {}, push: () => {} }));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/dashboard/contacts/c1",
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    createElement("a", { href }, children),
}));

vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h } = await import("react");
  const passthrough =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      h(tag, null, children);
  return {
    Dialog: passthrough("div"),
    DialogClose: passthrough("div"),
    DialogContent: passthrough("div"),
    DialogHeader: passthrough("div"),
    DialogTitle: ({ children }: { children?: React.ReactNode }) => h("h2", null, children),
    DialogDescription: passthrough("p"),
    DialogFooter: passthrough("div"),
    DialogTrigger: passthrough("div"),
  };
});

const contactFixture: ContactWithIdentities = {
  id: "c1",
  name: "Jordan Lee",
  firstName: "Jordan",
  lastName: "Lee",
  headline: "Founder",
  company: "Acme",
  title: "Founder",
  profileUrl: "https://example.com/jordan",
  avatarUrl: null,
  email: "jordan@example.com",
  phone: null,
  primaryEmail: "jordan@example.com",
  primaryPhone: null,
  channelCount: 1,
  channels: [],
  employments: [
    {
      id: "emp1",
      contactId: "c1",
      orgId: "org1",
      orgName: "Acme",
      title: "Founder",
      startedAt: 1_704_067_200,
      endedAt: null,
      isCurrent: true,
      scope: "shared",
      source: "manual",
      metadata: "{}",
      createdAt: 1,
      updatedAt: 1,
    },
  ],
  currentEmployment: {
    orgId: "org1",
    orgName: "Acme",
    title: "Founder",
  },
  bio: "Builds things",
  location: "SF",
  website: "http://jordan.example/",
  photoUrl: null,
  resolvedAvatarUrl: null,
  profile: {
    headline: "Founder",
    bio: "Builds things",
    location: "SF",
    website: "http://jordan.example/",
  },
  tags: JSON.stringify(["Founder"]),
  funnelStage: "prospect",
  relationshipGoal: null,
  relationshipGoalStatus: null,
  relationshipGoalUpdatedAt: null,
  score: 0,
  enrichmentScore: 67,
  lastInteractionAt: null,
  metadata: "{}",
  isSelf: false,
  createdAt: 1,
  updatedAt: 1,
  createdSource: "agent",
  createdSourceDetail: "agent:create_contact",
  createdWorkflowRunId: null,
  createdTemplateId: null,
  fitScore: null,
  fitTier: null,
  fitProduct: null,
  fitConfidence: null,
  fitRationale: null,
  fitScoreVersion: null,
  fitScoredAt: null,
  aliases: [],
  identities: [
    {
      id: "id1",
      contactId: "c1",
      platform: "x",
      platformUserId: "x1",
      platformHandle: "jordan",
      platformUrl: null,
      platformData: "{}",
      displayName: "Jordan Lee",
      headline: null,
      bio: null,
      avatarUrl: null,
      location: null,
      websiteUrl: null,
      isVerified: null,
      followersCount: null,
      followingCount: null,
      postsCount: null,
      listedCount: null,
      platformCreatedAt: null,
      statsUpdatedAt: null,
      isPrimary: 1,
      isActive: 1,
      lastSyncedAt: null,
      syncErrors: null,
      provenanceKind: null,
      provenanceSourceUrl: null,
      provenanceObservedAt: null,
      createdAt: 1,
      updatedAt: 1,
    },
  ],
};

const exploreFixture: ContactExploreCard = {
  contact: {
    id: "c1",
    name: "Jordan Lee",
    headline: "Founder",
    avatarUrl: null,
    location: "SF",
  },
  persona: {
    visibility: "shared",
    archetype: null,
    tone: null,
    summary: null,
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

describe("ActivityMarkdown", () => {
  it("renders headings and lists from markdown", () => {
    const html = renderToStaticMarkup(
      createElement(ActivityMarkdown, {
        content: "## POC meeting\n- agreed on timeline\n- follow up next week",
      }),
    );
    expect(html).toContain("<h2>");
    expect(html).toContain("POC meeting");
    expect(html).not.toContain("## POC meeting");
    expect(html).toContain("<li>");
    expect(html).toContain("agreed on timeline");
  });
});

describe("ContactAvatarUpload", () => {
  it("hides the native file picker chrome", () => {
    const html = renderToStaticMarkup(
      createElement(ContactAvatarUpload, {
        contactId: "c1",
        currentAvatarUrl: null,
        name: "Jordan Lee",
      }),
    );
    expect(html).not.toContain("Choose File");
    expect(html).not.toContain("No file chosen");
    expect(html).toContain("sr-only");
    expect(html).toContain("Change photo");
    expect(html).toContain("JL");
  });
});

describe("ContactDetailClient details layout", () => {
  it("shows a read snapshot instead of stacked edit fields", () => {
    const html = renderToStaticMarkup(
      createElement(ContactDetailClient, {
        contact: contactFixture,
        tasks: [],
        explore: exploreFixture,
        profilePipelineTemplateId: "tmpl-1",
      }),
    );
    expect(html).toContain("Edit");
    expect(html).toContain(">jordan.example<");
    expect(html).toContain("SF");
    expect(html).not.toContain("Contact Information");
    expect(html).not.toContain("Save relationship");
    expect(html).toContain("Enrich profile");
    expect(html).toContain("This is me");
    expect(html).toContain("Added");
    expect(html).toContain("Profile");
    expect(html).toContain("Experience");
    expect(html).toContain('href="/dashboard/organizations/org1"');
  });

  it("says that a research run searched with the contact's own number or address, with a link to it (#743)", () => {
    const render = (privateSearchRunHref: string | null) => renderToStaticMarkup(
      createElement(ContactDetailClient, { contact: contactFixture, tasks: [], explore: exploreFixture, privateSearchRunHref }),
    );
    const words = "The agent used a phone number or email address of this contact in a web search or to open a WhatsApp or Telegram page.";
    expect(render("/dashboard/workflows/run-1")).toContain(words);
    expect(render("/dashboard/workflows/run-1")).toContain('href="/dashboard/workflows/run-1"');
    expect(render(null)).not.toContain(words);
  });

  it("puts relationship context before the profile", () => {
    const html = renderToStaticMarkup(
      createElement(ContactDetailClient, {
        contact: contactFixture,
        tasks: [],
        explore: exploreFixture,
        profilePipelineTemplateId: "tmpl-1",
      }),
    );
    const wrapper = document.createElement("div");
    wrapper.innerHTML = html;
    const sectionOrder = Array.from(
      wrapper.querySelectorAll<HTMLElement>("[data-contact-detail-section]"),
    ).map((section) => section.dataset.contactDetailSection);

    expect(sectionOrder.slice(0, 2)).toEqual(["relationship", "profile"]);
  });

  it("keeps contact actions within the mobile content width", () => {
    const html = renderToStaticMarkup(
      createElement(ContactDetailClient, {
        contact: contactFixture,
        tasks: [],
        explore: exploreFixture,
        profilePipelineTemplateId: "tmpl-1",
      }),
    );
    const wrapper = document.createElement("div");
    wrapper.innerHTML = html;
    const actions = wrapper.querySelector('[role="group"][aria-label="Contact actions"]');

    expect(actions).not.toBeNull();
    expect(actions?.classList.contains("w-full")).toBe(true);
    expect(actions?.classList.contains("min-w-0")).toBe(true);
    expect(actions?.classList.contains("flex-wrap")).toBe(true);
    expect(actions?.classList.contains("sm:w-auto")).toBe(true);
    expect(actions?.classList.contains("sm:shrink-0")).toBe(true);
    expect(actions?.classList.contains("shrink-0")).toBe(false);
  });

  it("contains the contact tab strip within the mobile content width", () => {
    const html = renderToStaticMarkup(
      createElement(ContactDetailClient, {
        contact: contactFixture,
        tasks: [],
        explore: exploreFixture,
        profilePipelineTemplateId: "tmpl-1",
      }),
    );
    const wrapper = document.createElement("div");
    wrapper.innerHTML = html;
    const tabs = wrapper.querySelector('[role="tablist"]');

    expect(tabs).not.toBeNull();
    expect(tabs?.classList.contains("max-w-full")).toBe(true);
    expect(tabs?.classList.contains("overflow-x-auto")).toBe(true);
    // Centred overflow puts the first tab left of scrollLeft 0, out of reach (#534 UX1).
    expect(tabs?.classList.contains("justify-start")).toBe(true);
  });

  it("hides a headline that repeats title and company", () => {
    const html = renderToStaticMarkup(
      createElement(ContactDetailClient, {
        contact: {
          ...contactFixture,
          name: "Sam Altman",
          title: "CEO",
          company: "OpenAI",
          headline: "CEO at OpenAI",
          currentEmployment: { orgId: "org-openai", orgName: "OpenAI", title: "CEO" },
        },
        tasks: [],
        explore: exploreFixture,
        profilePipelineTemplateId: "tmpl-1",
      }),
    );
    expect(html).toContain("OpenAI");
    expect(html).toContain("CEO");
    expect(html).not.toContain(">CEO at OpenAI<");
  });

  it("prompts to enrich a thin profile", () => {
    const html = renderToStaticMarkup(
      createElement(ContactDetailClient, {
        contact: { ...contactFixture, enrichmentScore: 20, bio: null, headline: null },
        tasks: [],
        explore: exploreFixture,
        profilePipelineTemplateId: "tmpl-1",
      }),
    );
    expect(html).toContain("This profile is still thin");
    expect(html).toContain('data-enrichment-route="web-research"');
  });

  it("routes a rich linked contact to the profile pipeline", () => {
    const html = renderToStaticMarkup(
      createElement(ContactDetailClient, {
        contact: contactFixture,
        tasks: [],
        explore: exploreFixture,
        profilePipelineTemplateId: "tmpl-1",
      }),
    );
    expect(html).toContain('data-enrichment-route="profile-pipeline"');
  });

  it("shows actionable empty-state controls for a sparse profile", () => {
    const html = renderToStaticMarkup(
      createElement(ContactDetailClient, {
        contact: {
          ...contactFixture,
          company: null,
          title: null,
          headline: null,
          bio: null,
          currentEmployment: null,
          employments: [],
          profile: { ...contactFixture.profile, headline: null, bio: null },
        },
        tasks: [],
        explore: exploreFixture,
        profilePipelineTemplateId: "tmpl-1",
      }),
    );
    expect(html).toContain("Profile details are still sparse");
    expect(html).toContain("Edit profile");
    expect(html).toContain("Enrich profile");
    const wrapper = document.createElement("div");
    wrapper.innerHTML = html;
    expect(wrapper.querySelectorAll("[data-enrichment-route]")).toHaveLength(1);
  });
});

describe("ContactDetailClient Identities & Channels (#534)", () => {
  const channelFixture = (
    id: string,
    channelType: string,
    value: string,
  ): ContactWithIdentities["channels"][number] => ({
    id,
    contactId: "c1",
    channelType,
    value,
    valueNormalized: value.toLowerCase(),
    label: null,
    isPrimary: true,
    isVerified: false,
    contactIdentityId: null,
    scope: "shared",
    source: "agent:create_contact",
    metadata: "{}",
    createdAt: 1,
    updatedAt: 1,
  });

  it("counts channels and platform identities in one tab", () => {
    const html = renderToStaticMarkup(
      createElement(ContactDetailClient, {
        contact: {
          ...contactFixture,
          channels: [
            channelFixture("ch-email", "email", "bui-sy.giang@mes-engineering.com.vn"),
            channelFixture("ch-phone", "phone", "+84913039986"),
          ],
        },
        tasks: [],
        explore: exploreFixture,
      }),
    );
    expect(html).toContain("Identities &amp; Channels (3)");
    expect(html).not.toContain("Identities (");
  });

  it("reads (0) only when the contact has neither", () => {
    const html = renderToStaticMarkup(
      createElement(ContactDetailClient, {
        contact: { ...contactFixture, channels: [], identities: [] },
        tasks: [],
        explore: exploreFixture,
      }),
    );
    expect(html).toContain("Identities &amp; Channels (0)");
  });

  describe("live", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) =>
          String(input).includes("/web-research")
            ? { ok: false, json: async () => ({}) }
            : { ok: true, json: async () => ({ relationship: null }) },
        ),
      );
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      document.body.replaceChildren();
      vi.unstubAllGlobals();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    });

    it("no longer edits channels and points to the tab instead", async () => {
      await act(async () => {
        root.render(
          createElement(ContactDetailClient, {
            contact: {
              ...contactFixture,
              channels: [channelFixture("ch-email", "email", "jordan@example.com")],
            },
            tasks: [],
            explore: exploreFixture,
          }),
        );
      });
      const edit = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Edit",
      );
      expect(edit).toBeTruthy();
      await act(async () => {
        edit!.click();
        await Promise.resolve();
      });

      const sheetText = document.body.querySelector('[role="dialog"]')?.textContent ?? "";
      expect(sheetText).toContain("Edit contact");
      expect(sheetText).toContain("Email, phone and messaging live under Identities & Channels.");
      expect(sheetText).not.toContain("Add Channel");
      expect(sheetText).not.toContain("Optional — add email, phone, or messenger handles.");
      // The legacy scalar fields saved through applyLegacyEmailPhone, which adds or deletes rows.
      const sheet = document.body.querySelector('[role="dialog"]')!;
      expect(sheet.querySelector("input#email")).toBeNull();
      expect(sheet.querySelector("input#phone")).toBeNull();

      const headline = sheet.querySelector<HTMLInputElement>("input#headline")!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(headline, "Representative, MES-Engineering");
        headline.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const save = Array.from(sheet.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Save changes",
      );
      await act(async () => {
        save!.click();
        await Promise.resolve();
      });
      const put = vi
        .mocked(fetch)
        .mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PUT");
      expect(put?.[0]).toBe("/api/contacts/c1");
      const body = JSON.parse(String((put?.[1] as RequestInit).body)) as Record<string, unknown>;
      expect(body).toEqual({ headline: "Representative, MES-Engineering" });
    });

    async function openIdentitiesTab(contact: ContactWithIdentities) {
      await act(async () => {
        root.render(createElement(ContactDetailClient, { contact, tasks: [], explore: exploreFixture }));
      });
      const trigger = Array.from(container.querySelectorAll('[role="tab"]')).find((tab) =>
        tab.textContent?.startsWith("Identities & Channels"),
      );
      expect(trigger).toBeTruthy();
      await act(async () => {
        trigger!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
        await Promise.resolve();
      });
    }

    it("offers enrichment with the employer domain in the empty identities group", async () => {
      await openIdentitiesTab({
        ...contactFixture,
        email: "bui-sy.giang@mes-engineering.com.vn",
        identities: [],
        channels: [channelFixture("ch-email", "email", "bui-sy.giang@mes-engineering.com.vn")],
      });

      const panel = container.querySelector('[role="tabpanel"][data-state="active"]');
      expect(panel?.textContent).toContain("Channels");
      expect(panel?.textContent).toContain("Platform identities");
      expect(panel?.textContent).toContain(
        "Enrich public social profiles for Jordan Lee at mes-engineering.com.vn?",
      );
      expect(panel?.querySelectorAll("[data-enrichment-route]")).toHaveLength(1);
    });

    it("scrolls a keyboard-focused tab fully into the strip (#534 UX1)", async () => {
      const scrollIntoView = vi.fn();
      const original = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = scrollIntoView;
      try {
        await act(async () => {
          root.render(createElement(ContactDetailClient, { contact: contactFixture, tasks: [], explore: exploreFixture }));
        });
        const audience = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find(
          (tab) => tab.textContent === "Audience",
        );
        await act(async () => audience!.focus());
        expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
        expect(scrollIntoView.mock.contexts.at(-1)).toBe(audience);
      } finally {
        HTMLElement.prototype.scrollIntoView = original;
      }
    });

    it("does not offer enrichment for an archived contact", async () => {
      await openIdentitiesTab({
        ...contactFixture,
        identities: [],
        metadata: JSON.stringify({ archived: 1 }),
      });

      const panel = container.querySelector('[role="tabpanel"][data-state="active"]');
      expect(panel?.textContent).toContain("No platform identities linked yet.");
      expect(panel?.querySelector("[data-enrich-identities-prompt]")).toBeNull();
    });
  });
});

describe("ContactRelationshipSection", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("renders stage pills and a warmth slider", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          relationship: {
            edgeId: "e1",
            ownerContactId: "owner",
            contactId: "c1",
            stage: "warm",
            warmth: 72,
            notes: "Met at a dinner",
            relationshipType: null,
            lastMeaningfulInteraction: null,
            desiredDirection: null,
            context: null,
          },
        }),
      }),
    );

    await act(async () => {
      root.render(createElement(ContactRelationshipSection, { contactId: "c1" }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain("Warm");
    expect(document.body.textContent).toContain("Inner circle");
    expect(document.body.textContent).not.toContain("Save relationship");
    const slider = document.querySelector("#relationship-warmth") as HTMLInputElement;
    expect(slider).toBeTruthy();
    expect(slider.type).toBe("range");
    expect(slider.value).toBe("72");
    const selected = document.body.querySelector('[aria-pressed="true"]');
    expect(selected?.textContent).toBe("Warm");
    expect(document.body.textContent).toContain("Met at a dinner");
    expect(document.querySelector("#relationship-notes")).toBeNull();

    const editNotes = document.querySelector(
      '[aria-label="Edit relationship notes"]',
    ) as HTMLButtonElement;
    await act(async () => {
      editNotes.click();
    });
    expect(document.querySelector("#relationship-notes")).toBeTruthy();
  });

  it("saves the warmth only when the slider was moved", async () => {
    let stored = { edgeId: "e1", ownerContactId: "owner", contactId: "c1", stage: "warm", warmth: 72, notes: null } as Record<string, unknown>;
    const saves: unknown[] = [];
    let isRefused = false;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        saves.push(JSON.parse(String(init.body)));
        if (isRefused) return new Response(JSON.stringify({ error: "Not saved" }), { status: 500 });
        stored = { ...stored, ...JSON.parse(String(init.body)) };
      }
      return new Response(JSON.stringify({ relationship: stored }), { status: 200 });
    }));
    await act(async () => {
      root.render(createElement(ContactRelationshipSection, { contactId: "c1" }));
    });
    const slider = () => document.querySelector("#relationship-warmth") as HTMLInputElement;
    const press = (key: string) => act(async () => {
      slider().dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
    });
    const move = (value: number) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider(), String(value));
      slider().dispatchEvent(new Event("input", { bubbles: true }));
    });

    await press("Tab");
    await act(async () => {
      slider().dispatchEvent(new Event("pointerup", { bubbles: true }));
    });
    expect(saves).toEqual([]);

    await move(73);
    await press("ArrowRight");
    expect(saves).toEqual([{ warmth: 73 }]);
    await press("Tab");
    expect(saves).toHaveLength(1);

    // An agent stores another warmth, and the person changes only the stage.
    stored = { ...stored, warmth: 20 };
    const cold = [...document.querySelectorAll("button")].find((button) => button.getAttribute("aria-pressed") === "false")!;
    await act(async () => cold.click());
    await press("Tab");
    expect(saves).toHaveLength(2);
    expect(saves[1]).not.toHaveProperty("warmth");
    expect(stored.warmth).toBe(20);

    // What wasn't saved is saved with the next key.
    isRefused = true;
    await move(80);
    await press("ArrowRight");
    isRefused = false;
    await press("Tab");
    expect(saves.slice(2)).toEqual([{ warmth: 80 }, { warmth: 80 }]);
  });

  it("does not fetch a self-relationship editor", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(createElement(ContactRelationshipSection, { contactId: "c1", isSelf: true }));
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("This contact is you");
  });
});

describe("ContactTimelineTab", () => {
  it("hides native file picker chrome and stacked admin headings", () => {
    const html = renderToStaticMarkup(createElement(ContactTimelineTab, { contactId: "c1" }));
    expect(html).not.toContain("Choose File");
    expect(html).not.toContain("No file chosen");
    expect(html).not.toContain("Log interaction");
    expect(html).not.toContain("Activity timeline");
    expect(html).toContain("sr-only");
    expect(html).toContain("Attach");
    expect(html).toContain("What happened?");
    expect(html).toContain(">Log<");
    expect(html).toContain("Drop files to attach");
    expect(html).toContain("min-h-20");
  });

  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("shows a compact empty timeline hint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ items: [] }),
      }),
    );

    await act(async () => {
      root.render(createElement(ContactTimelineTab, { contactId: "c1" }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain("No activity yet.");
    expect(document.body.textContent).not.toContain("Choose File");
    expect(document.body.textContent).not.toContain("Activity timeline");
  });

  it("shows the note first and keeps type with the timestamp", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          items: [
            {
              id: "i1",
              kind: "interaction",
              eventType: "message",
              category: "communication",
              direction: null,
              summary: "what's up",
              occurredAt: Math.floor(new Date(2026, 7, 20, 23, 10).getTime() / 1000),
              scope: "local_only",
              source: "manual",
              contentItemId: null,
              contentPostId: null,
              platform: null,
              isMeaningful: true,
              attachments: [],
            },
          ],
        }),
      }),
    );

    await act(async () => {
      root.render(createElement(ContactTimelineTab, { contactId: "c1" }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const timeline = container.querySelector("[data-timeline]")?.textContent ?? "";
    expect(timeline).toContain("what's up");
    expect(timeline).toContain("Message · Aug 20, 11:10 PM");
    expect(timeline.indexOf("what's up")).toBeLessThan(timeline.indexOf("Message"));
  });

  it("renders markdown notes and opens attachments in a modal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          items: [
            {
              id: "i2",
              kind: "interaction",
              eventType: "meeting",
              category: "communication",
              direction: null,
              summary: "## POC meeting\n- agreed on timeline\n- follow up next week",
              occurredAt: Math.floor(new Date(2026, 7, 20, 23, 23).getTime() / 1000),
              scope: "local_only",
              source: "manual",
              contentItemId: null,
              contentPostId: null,
              platform: null,
              isMeaningful: true,
              attachments: [
                {
                  id: "a1",
                  mediaAssetId: "m1",
                  role: "attachment",
                  sortOrder: 0,
                  caption: null,
                  filename: "shot.png",
                  mimeType: "image/png",
                  fileSize: 12,
                  scope: "local_only",
                  url: "/api/media/m1",
                },
              ],
            },
          ],
        }),
      }),
    );

    await act(async () => {
      root.render(createElement(ContactTimelineTab, { contactId: "c1" }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const heading = container.querySelector("[data-timeline] h2");
    expect(heading?.textContent).toBe("POC meeting");
    expect(container.textContent).toContain("agreed on timeline");
    expect(container.textContent).not.toContain("## POC meeting");
    expect(container.querySelector('[data-timeline] img[src="/api/media/m1"]')).toBeTruthy();

    const previewButton = container.querySelector(
      '[aria-label="Preview shot.png"]',
    ) as HTMLButtonElement;
    await act(async () => {
      previewButton.click();
    });
    expect(container.textContent).toContain("Open original");
    expect(container.querySelector('img[alt="shot.png"]')).toBeTruthy();
  });

  it("reads dropped files from dataTransfer", () => {
    const file = new File(["hello"], "notes.pdf", { type: "application/pdf" });
    expect(filesFromDataTransfer({ files: [file] }).map((item) => item.name)).toEqual(["notes.pdf"]);
    expect(filesFromDataTransfer(null)).toEqual([]);
  });
});
