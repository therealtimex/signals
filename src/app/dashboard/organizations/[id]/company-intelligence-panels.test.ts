// @vitest-environment happy-dom

import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { getOrgEmailIntelligence } from "@/lib/contacts/email-patterns/intelligence";
import {
  CompanyFeed,
  CompanyPeopleTable,
  EmailIntelligenceCard,
  RelationshipOverview,
} from "./company-intelligence-panels";

type EmailIntelligence = ReturnType<typeof getOrgEmailIntelligence>;

const emailIntelligenceFixture: EmailIntelligence = {
  canInfer: true,
  domain: "acme.test",
  domains: [{ id: "domain-1", orgId: "org-1", domain: "acme.test", kind: "primary", source: "test", mxStatus: "ok", catchAll: "no", mailCheckedAt: 1, mailEvidence: "{}", createdAt: 1, updatedAt: 1 }],
  domainMismatches: ["mail.acme.test"],
  patterns: [{ id: "pattern-1", orgId: "org-1", pattern: "{first}.{last}", rank: 1, confidence: "high", score: 1, matchCount: 2, sampleCount: 2, evidence: "[]", isSelected: true, source: "test", evaluatedAt: 1, createdAt: 1, updatedAt: 1 }],
  selected: { id: "pattern-1", orgId: "org-1", pattern: "{first}.{last}", rank: 1, confidence: "high", score: 1, matchCount: 2, sampleCount: 2, evidence: "[]", isSelected: true, source: "test", evaluatedAt: 1, createdAt: 1, updatedAt: 1 },
  candidates: [{ id: "candidate-1", contactId: "contact-1", orgId: "org-1", address: "ada@mail.acme.test", addressNormalized: "ada@mail.acme.test", pattern: "{first}", status: "predicted", confidence: "high", evidence: "{}", source: "test", verificationMethod: null, verifiedAt: null, checkedAt: null, probeAttempts: 0, promotedChannelId: null, createdAt: 1, updatedAt: 1, sendable: false, reason: "predicted_email_disabled" }],
  ladder: { level: "L2", label: "L2 · Predictions only", description: "1 predicted · 0 verified anchors." },
  verifiedAnchorCount: 0,
  candidateCounts: { predicted: 1, uncertain: 0, verified: 0, invalid: 0 },
  evaluatedAt: 1,
  automationEligibility: { storedValue: false, effectiveValue: false, source: "default", envLocked: false },
};

describe("company intelligence panels", () => {
  it("renders people linking, employment controls, unlinking, and strength evidence", () => {
    const markup = renderToStaticMarkup(createElement(CompanyPeopleTable, {
      orgId: "org-1",
      companyName: "Acme",
      people: [{
        id: "contact-1", name: "Ada Lovelace", worksAtTitle: "CTO", funnelStage: null, identities: [],
        contact: { id: "contact-1", name: "Ada Lovelace", avatarUrl: null, funnelStage: null, identities: [] },
        employment: { id: "employment-1", title: "CTO", isCurrent: true, startedAt: null, endedAt: null, source: "test" },
        strength: { score: 88, band: "strong", computedAt: 1, components: [{ key: "warmth", label: "Your rating", value: 88, weight: 0.4, detail: "Rated 88/100" }] },
        lastInteractionAt: 1, emailStatus: { status: "verified", address: "ada@acme.test" },
        nextAction: { kind: "reach_out", label: "Reach out" },
      }],
    }));
    expect(markup).toContain("Link person");
    expect(markup).toContain("Search contacts");
    expect(markup).toContain("Employment filter");
    expect(markup).toContain("People sort");
    expect(markup).toContain("Unlink Ada Lovelace");
    expect(markup).toContain("Rated 88/100");
  });

  it("renders ranked pattern evidence and every candidate correction action", () => {
    const markup = renderToStaticMarkup(createElement(EmailIntelligenceCard, {
      orgId: "org-1",
      initial: emailIntelligenceFixture,
    }));
    for (const text of ["Ranked alternatives", "Inspect evidence", "Use pattern", "Verify", "Invalidate", "Probe", "Correct"]) {
      expect(markup).toContain(text);
    }
    expect(markup).toContain("blocked from outreach by workspace policy");
    expect(markup).toContain("L2 · Predictions only");
    expect(markup).toContain("Mail domain mismatch");
    expect(markup).toContain("Add mail alias");
  });

  it("renders verified work-email coverage against current employees", () => {
    const summary: Parameters<typeof RelationshipOverview>[0]["summary"] = {
      people: { total: 3, current: 2, former: 1 },
      coverage: {
        withEmail: 2,
        withVerifiedEmail: 1,
        email: { verified: 1, total: 2 },
        withIdentity: 0,
        withRelationship: 0,
        withPersona: 0,
      },
      strength: { unknown: 2, weak: 0, moderate: 0, strong: 0, best: null },
      lastInteractionAt: null,
      owner: null,
      paths: [],
      pathCoverage: "none",
      snowball: null,
    };
    const markup = renderToStaticMarkup(createElement(RelationshipOverview, { summary }));
    expect(markup).toContain("Email coverage");
    expect(markup).toContain("1 / 2");
    expect(markup).toContain("verified work emails");
  });

  it("renders task/workflow actions and partial, stale scan states", () => {
    const markup = renderToStaticMarkup(createElement(CompanyFeed, {
      orgId: "org-1", initial: { data: [], total: 0 }, category: "signal", followedAt: null,
      onLaunchWorkflow: () => undefined,
      signalScanState: { status: "partial", stale: true, permissionDenied: false, lastRunAt: 1, message: "one source failed" },
    }));
    expect(markup).toContain("Create task");
    expect(markup).toContain("Snowball workflow");
    expect(markup).toContain("last scan was partial");
    expect(markup).toContain("coverage is stale");
  });

  it("links the source of an activity only to an http(s) address", () => {
    const activity = (id: string, url: string) => ({
      id, kind: "org_activity" as const, type: "funding" as const, category: "signal" as const,
      title: `Activity ${id}`, summary: null, whyItMatters: null, recommendedAction: {}, contact: null,
      occurredAt: 1, ingestedAt: 1, isNew: false, actor: "agent" as const, sourceLabel: "Agent",
      sourceDetail: "agent:signal_scan", url, workflowRunId: null, attachments: [],
    });
    const markup = renderToStaticMarkup(createElement(CompanyFeed, {
      orgId: "org-1", category: "signal", followedAt: null,
      initial: {
        data: [activity("web", "https://news.example/round"), activity("other", "ftp://news.example/round")],
        total: 2,
      },
    }));
    expect(markup).toContain("Activity web");
    expect(markup).toContain("Activity other");
    expect(markup.match(/href="[^"]*"/g)).toEqual(['href="https://news.example/round"']);
  });
});

describe("linking a person on the company page", () => {
  it("asks for private entries, too, and shows the address in the answer", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const button = (label: string) => [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label)!;
    const click = (label: string) => act(async () => button(label).click());
    // Like the route: a private address only for a call that asks for private entries.
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ data: [{ id: "contact-1", name: "Ada Lovelace" }] });
      const isAskedFor = new URL(path, "http://localhost").searchParams.get("includeLocalOnly") === "true";
      return Response.json({
        id: "contact-1", name: "Ada Lovelace", worksAtTitle: null, funnelStage: null, identities: [],
        contact: { id: "contact-1", name: "Ada Lovelace", avatarUrl: null, funnelStage: null, identities: [] },
        employment: { id: "employment-1", title: null, isCurrent: true, startedAt: null, endedAt: null, source: "test" },
        strength: { score: null, band: "unknown", computedAt: null, components: [] }, lastInteractionAt: null,
        emailStatus: isAskedFor ? { status: "unverified", address: "own@example.com" } : { status: "none", address: null },
        nextAction: { kind: "enrich", label: "Enrich relationship" },
      }, { status: 201 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await act(async () => root.render(createElement(CompanyPeopleTable, { orgId: "org-1", companyName: "Acme", people: [] })));
      await act(async () => {
        const input = container.querySelector<HTMLInputElement>('[aria-label="Search contacts"]')!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Ada");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click("Find");
      await click("Ada Lovelace");
      await click("Link person");
      expect(fetchMock.mock.lastCall![0]).toBe("/api/orgs/org-1/contacts?includeLocalOnly=true");
      expect(container.querySelector('[role="status"]')?.textContent).toBe("Person linked.");
      expect(container.querySelector("tbody")?.textContent).toContain("own@example.com");
    } finally {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });
});

describe("company feed actions", () => {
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

  async function renderFeed(category: "signal" | "note") {
    await act(async () => {
      root.render(createElement(CompanyFeed, {
        orgId: "org-1", initial: { data: [], total: 0 }, category, followedAt: null,
        signalScanState: category === "signal"
          ? { status: "idle", stale: false, permissionDenied: false, lastRunAt: null, message: null }
          : undefined,
      }));
    });
  }

  function button(label: string) {
    return [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((candidate) => candidate.textContent?.includes(label))!;
  }

  it("shows permission details when follow is forbidden", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ error: "Following companies is restricted", code: "FORBIDDEN" }),
      { status: 403 },
    )));
    await renderFeed("signal");
    await act(async () => { button("Follow").click(); await Promise.resolve(); });
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Permission denied: Following companies is restricted",
    );
  });

  it.each([
    ["waits", { behindRunId: null, message: "waits" }, "Signal scan requested.", "/dashboard/workflows/run-1"],
    ["starts", undefined, "Signal scan started.", undefined],
  ])("says after a click whether the scan %s", async (_case, waiting, message, href) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ workflowRunId: "run-1", waiting }), { status: 202 },
    )));
    await renderFeed("signal");
    await act(async () => { button("Scan now").click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(message);
    const state = container.querySelector('[aria-live="polite"] p')!;
    expect(state.querySelector("a")?.getAttribute("href")).toBe(href);
    expect(state.textContent!.includes("waits for its turn")).toBe(waiting !== undefined);
  });

  it("preserves the not-embedded task message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ error: "Company tasks are available inside RealTimeX", code: "RTX_UNAVAILABLE" }),
      { status: 503 },
    )));
    await renderFeed("signal");
    await act(async () => { button("Create task").click(); await Promise.resolve(); });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Company tasks are available inside RealTimeX",
    );
  });

  it("preserves note API errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ error: "Notes are read-only for this company" }),
      { status: 409 },
    )));
    await renderFeed("note");
    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Important note");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { button("Add note").click(); await Promise.resolve(); });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Notes are read-only for this company",
    );
  });
});

describe("email intelligence candidate actions", () => {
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

  it("shows verified after a successful candidate verify action", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      const path = typeof url === "string" ? url : url.toString();
      if (path.includes("/api/email-candidates/") && init?.method === "PATCH") {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (path.includes("/api/orgs/org-1/email-intelligence")) {
        return new Response(JSON.stringify(emailIntelligenceFixture), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }));

    await act(async () => {
      root.render(createElement(EmailIntelligenceCard, { orgId: "org-1", initial: emailIntelligenceFixture }));
    });
    await act(async () => {
      const verifyButton = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => candidate.textContent === "Verify")!;
      verifyButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[role="status"]')?.textContent).toBe("Candidate verified.");
    });
  });
});
