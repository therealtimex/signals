// @vitest-environment happy-dom

import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CandidateCard, QuarantinePageClient } from "./quarantine-page-client";
import {
  buildQuarantineFilterParams,
  checkAgainHint,
  failureReasonFilterParam,
  failureReasonLabel,
  formatCandidateTimestamp,
  groupReasonCounts,
  statusFilterParam,
  updateQuarantineFilterUrl,
} from "./quarantine-utils";
import type { QuarantineCandidateItem } from "./types";

const router = { refresh: vi.fn(), push: vi.fn() };

vi.mock("next/navigation", () => ({ useRouter: () => router }));

const candidate: QuarantineCandidateItem = {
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
  version: "identity_unverified:200:2",
  knownContact: null,
  foundAgainAt: null,
  foundInRuns: [{ workflowRunId: "run-1", at: 200 }],
  promotion: { blocker: null, profileKey: "linkedin.com/in/jane-doe", contact: null, closes: [] },
  runStatus: "completed",
  agentThread: { state: "none", threadPath: null },
};

describe("CandidateCard", () => {
  it("presents quarantined person and company context without implying a CRM record", () => {
    const html = renderToStaticMarkup(createElement(CandidateCard, {
      candidate,
      onReview: vi.fn(),
    }));

    expect(html).toContain("Jane Doe");
    expect(html).toContain("Founder · Acme");
    expect(html).toContain("Needs verification");
    expect(html).toContain("Company or role not on the profile");
    expect(html).toContain("Review candidate");
    expect(html).toContain("https://www.linkedin.com/in/jane-doe/");
  });

  it("asks for another check, not for a decision, when the check could not finish", () => {
    const html = renderToStaticMarkup(createElement(CandidateCard, {
      candidate: {
        ...candidate,
        failureReason: "profile_not_authenticated",
        checkFinished: false,
      },
      onReview: vi.fn(),
    }));

    expect(html).toContain("Not checked");
    expect(html).not.toContain("Needs verification");
    expect(html).toContain("Look at the sign-in first, then check again.");
    // The button opens the same dialog as for every other candidate.
    expect(html).toContain("Review candidate</button>");
  });
});

describe("quarantine filter parameters", () => {
  it("keeps All as an explicit status while clearing default status and failure reason", () => {
    expect(statusFilterParam("all")).toBe("all");
    expect(updateQuarantineFilterUrl(
      new URLSearchParams(),
      "status",
      statusFilterParam("all"),
    )).toBe("/dashboard/quarantine?status=all");
    expect(statusFilterParam("identity_unverified")).toBeUndefined();
    expect(failureReasonFilterParam("profile_corroboration_missing"))
      .toBe("profile_corroboration_missing");
    expect(failureReasonFilterParam("all")).toBeUndefined();
    expect(formatCandidateTimestamp(0)).toBe("1970-01-01 00:00 UTC");
  });

  it("keeps the tab in the address that paging and Select all use", () => {
    const state = { status: "unfinished", search: "ann", workflowRunId: "run-1" } as const;
    expect(buildQuarantineFilterParams(state).toString())
      .toBe("status=unfinished&search=ann&workflowRunId=run-1");
    expect(buildQuarantineFilterParams({ status: "identity_unverified" }).toString()).toBe("");
  });

  it("drops a reason only when the tab a person opens can't have it", () => {
    const go = (query: string, status: "identity_unverified" | "unfinished" | "all") =>
      updateQuarantineFilterUrl(new URLSearchParams(query), "status", statusFilterParam(status));
    expect(go("status=unfinished&reason=profile_unavailable&search=ann", "identity_unverified"))
      .toBe("/dashboard/quarantine?search=ann");
    expect(go("reason=profile_name_mismatch", "unfinished"))
      .toBe("/dashboard/quarantine?status=unfinished");
    expect(go("status=dismissed&reason=profile_unavailable", "unfinished"))
      .toBe("/dashboard/quarantine?status=unfinished&reason=profile_unavailable");
    expect(go("reason=profile_name_mismatch", "all"))
      .toBe("/dashboard/quarantine?reason=profile_name_mismatch&status=all");
  });
});

describe("quarantine reasons", () => {
  it("groups the reasons in plain words and keeps the current one after its last row", () => {
    expect(groupReasonCounts([
      { reason: "attestation_execution_error", count: 12 },
      { reason: "profile_name_mismatch", count: 73 },
      { reason: "some_new_reason", count: 1 },
    ], "profile_url_invalid")).toEqual([
      {
        label: "About the profile",
        options: [
          { reason: "profile_name_mismatch", label: "Different name on the profile", count: 73 },
          { reason: "profile_url_invalid", label: "Not a LinkedIn profile address", count: 0 },
        ],
      },
      {
        label: "The check could not finish",
        options: [{
          reason: "attestation_execution_error",
          label: "The check stopped with an error",
          count: 12,
        }],
      },
      { label: "Other", options: [{ reason: "some_new_reason", label: "Some new reason", count: 1 }] },
    ]);
    expect(failureReasonLabel("constructor")).toBe("Constructor");
  });
});

describe("selecting candidates", () => {
  type PageProps = ComponentProps<typeof QuarantinePageClient>;
  let container: HTMLDivElement;
  let root: Root;
  let requests: Array<{ url: string; body: Record<string, unknown> | null }>;
  let respond: (url: string, body: Record<string, unknown> | null) => unknown;

  const row = (id: string, overrides: Partial<QuarantineCandidateItem> = {}) => ({
    ...candidate,
    id,
    proposedName: `Person ${id}`,
    proposedNameKey: `person ${id}`,
    profileUrl: `https://www.linkedin.com/in/${id}/`,
    profileKey: `linkedin.com/in/${id}`,
    promotion: { blocker: null, profileKey: `linkedin.com/in/${id}`, contact: null, closes: [] },
    ...overrides,
  });

  const ready = (slug: string, overrides: {
    contact?: { id: string; name: string; archived: boolean };
    closes?: Array<{ id: string; name: string }>;
  } = {}) => ({
    blocker: null,
    profileKey: `linkedin.com/in/${slug}`,
    contact: null,
    closes: [],
    ...overrides,
  });

  const render = (overrides: Partial<PageProps> = {}) => act(async () => {
    root.render(createElement(QuarantinePageClient, {
      candidates: [row("a"), row("b"), row("c")],
      total: 60,
      page: 1,
      pageSize: 25,
      stats: { identity_unverified: 60, unfinished: 0, promoted: 0, dismissed: 0, known: 0 },
      selectableTotal: 60,
      reasonCounts: [{ reason: "profile_corroboration_missing", count: 60 }],
      uncheckedMatches: 0,
      knownMatches: 0,
      currentStatus: "identity_unverified",
      ...overrides,
    }));
  });

  const byName = (role: string, name: string | RegExp) => {
    const found = [...document.querySelectorAll<HTMLElement>(
      role === "button" ? "button:not([role])" : `[role="${role}"]`,
    )].find((element) => {
      const text = element.getAttribute("aria-label") ?? element.textContent ?? "";
      return typeof name === "string" ? text.trim() === name : name.test(text);
    });
    if (!found) throw new Error(`No ${role} named ${name}`);
    return found;
  };
  const click = (role: string, name: string | RegExp) =>
    act(async () => byName(role, name).click());
  const region = (name: string) => byName("region", name);

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    router.refresh.mockClear();
    requests = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url, body });
      const answer = respond(url, body);
      return answer instanceof Response ? answer : Response.json(answer);
    }));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("counts what a person can decide apart from what could not be checked", async () => {
    const stats = { identity_unverified: 60, unfinished: 53, promoted: 2, dismissed: 1, known: 4 };
    await render({ stats });
    const tabs = [...container.querySelectorAll('[aria-label="Candidate status filters"] button')]
      .map((tab) => tab.textContent);
    expect(tabs).toEqual(["Awaiting7", "Not checked53", "Promoted2", "Dismissed1", "Already in contacts4", "All67"]);
    expect(container.textContent).toContain("7 awaiting verification");
    expect(container.textContent).not.toContain("could not finish");
    await click("button", "Not checked53");
    expect(router.push).toHaveBeenCalledWith("/dashboard/quarantine?status=unfinished");

    await render({ stats, currentStatus: "unfinished" });
    expect(container.textContent).toContain("The check of these candidates could not finish");
    expect(container.textContent).not.toContain("paused");

    await render({
      stats,
      currentStatus: "unfinished",
      reasonCounts: [{ reason: "check_paused", count: 4 }, { reason: "profile_unavailable", count: 3 }],
    });
    expect(container.textContent).toContain("4 candidates were not opened at all.");
    expect(container.textContent).toContain("Signals paused the checks of their run");
  });

  it("leads from the open lists to the people who are in contacts already (#919)", async () => {
    const stats = { identity_unverified: 3, unfinished: 1, promoted: 0, dismissed: 0, known: 2 };
    const link = () => container.querySelector('[role="note"] a[href="/dashboard/quarantine?status=known"]');
    for (const currentStatus of ["identity_unverified", "unfinished"] as const) {
      await render({ stats, knownMatches: 2, currentStatus });
      expect(link()?.parentElement?.textContent)
        .toBe("2 people who were found are already in your contacts, so there is nothing to decide. Show these people");
    }
    await render({ stats, knownMatches: 2, currentStatus: "dismissed" });
    expect(link()).toBeNull();
    await render({ stats, knownMatches: 0 });
    expect(link()).toBeNull();
    // Under other filters it counts what matches them and keeps them.
    await render({ stats, knownMatches: 1, currentStatus: "unfinished", currentSearch: "Ann", currentWorkflowRunId: "run-1" });
    const filtered = container.querySelector<HTMLAnchorElement>('[role="note"] a[href*="status=known"]')!;
    expect(filtered.textContent).toBe("Show this person");
    expect(Object.fromEntries(new URL(filtered.href, "http://signals.local").searchParams))
      .toEqual({ status: "known", search: "Ann", workflowRunId: "run-1" });
    await render({
      stats,
      currentStatus: "known",
      candidates: [row("a", {
        knownContact: { id: "c-1", name: "Known Person" },
        checkFinished: false,
        foundInRuns: [{ workflowRunId: "run-2", at: 300 }, { workflowRunId: "run-1", at: 200 }],
      })],
    });
    const card = container.querySelector('[data-testid="quarantine-candidate-a"]')!;
    expect(card.querySelector('a[href="/dashboard/contacts/c-1"]')?.textContent).toBe("Known Person");
    expect(card.textContent).toContain("Already in contacts");
    expect(card.textContent).toContain("Found in 2 runs");
    // The same row on nobody's contact needs another check, and one run is nothing to mention.
    const hint = checkAgainHint(row("b").failureReason);
    expect(card.textContent).not.toContain(hint);
    await render({ stats, currentStatus: "unfinished", candidates: [row("b", { checkFinished: false })] });
    const open = container.querySelector('[data-testid="quarantine-candidate-b"]')!;
    expect(open.textContent).toContain(hint);
    expect(open.textContent).not.toContain("Found in");
    await render({ stats, currentStatus: "dismissed", candidates: [row("a", { status: "dismissed", foundAgainAt: 1_800_000_000 })] });
    expect(container.textContent).toContain("Found again after the dismissal: 2027-01-15 08:00 UTC");
  });

  it("doesn't call the quarantine clear while candidates still need a check", async () => {
    const empty = { candidates: [], total: 0, selectableTotal: 0, reasonCounts: [] };
    await render({
      ...empty,
      stats: { identity_unverified: 1, unfinished: 1, promoted: 0, dismissed: 0, known: 0 },
      uncheckedMatches: 1,
    });
    expect(container.textContent).toContain("Nothing awaits your decision");
    expect(container.textContent).toContain("1 candidate could not be checked and needs another check.");
    expect(container.querySelector('a[href="/dashboard/quarantine?status=unfinished"]')).not.toBeNull();
    await render({
      ...empty,
      stats: { identity_unverified: 0, unfinished: 0, promoted: 0, dismissed: 0, known: 0 },
    });
    expect(container.textContent).toContain("Quarantine is clear");
  });

  it("says that a search has matches under Not checked, and leads there with the same search", async () => {
    const empty = { candidates: [], total: 0, selectableTotal: 0, reasonCounts: [] };
    const filters = { currentSearch: "ann", currentWorkflowRunId: "run-1" };
    await render({ ...empty, ...filters, uncheckedMatches: 2 });
    expect(container.textContent)
      .toContain("2 candidates with these filters could not be checked and need another check.");
    const link = [...container.querySelectorAll("a")]
      .find(({ textContent }) => textContent?.trim() === "Show not checked");
    expect(link?.getAttribute("href"))
      .toBe("/dashboard/quarantine?search=ann&workflowRunId=run-1&status=unfinished");

    await render({ ...empty, ...filters, uncheckedMatches: 0 });
    expect(container.textContent).toContain("No candidates match these filters");
  });

  it("gives each row a focusable checkbox with the person's name and says how many are selected", async () => {
    await render({ candidates: [row("a"), row("p", { status: "promoted" })] });
    const box = byName("checkbox", "Select Person a, Acme");
    expect(box.tagName).toBe("BUTTON");
    expect(box.tabIndex).toBe(0);
    expect(document.querySelectorAll('[role="checkbox"]')).toHaveLength(1);
    const status = region("Selected candidates").querySelector('[aria-live="polite"]')!;
    expect(status.textContent).toBe("No candidates selected");
    await click("checkbox", "Select Person a, Acme");
    expect(box.getAttribute("aria-checked")).toBe("true");
    expect(status.textContent).toBe("1 candidate selected");
  });

  it("dismisses exactly the rows it counted, in requests of at most 1,000", async () => {
    const matching = Array.from({ length: 2_500 }, (_, index) => ({
      id: `m${index}`,
      status: "identity_unverified",
      version: `v${index}`,
    }));
    respond = (_url, body) => body
      ? { results: (body.candidates as Array<{ id: string }>).map(({ id }) => id === "m7"
          ? { id, name: "Moved On", status: "identity_unverified", outcome: "changed" }
          : { id, name: id, status: "dismissed", outcome: "dismissed" }) }
      : { candidates: matching };
    await render({ selectableTotal: 2_499, currentFailureReason: "profile_corroboration_missing" });
    await click("button", "Select all 2,499 that match");
    expect(requests[0].url).toBe("/api/snowball-candidates?reason=profile_corroboration_missing");
    // One row arrived since the page was drawn: the exact number is the one that was read.
    await click("button", "Dismiss 2,500");
    expect(byName("alertdialog", /Dismiss 2,500 candidates\?/)).toBeTruthy();
    expect(requests).toHaveLength(1);

    await click("button", "Dismiss 2,500 candidates");
    const sent = requests.slice(1).map(({ body }) => body!.candidates as Array<{ id: string }>);
    expect(sent.map(({ length }) => length)).toEqual([1_000, 1_000, 500]);
    expect(sent.flat()).toEqual(matching.map(({ id, version }) => ({ id, version })));
    const report = region("Result of the last bulk action");
    expect(report.textContent).toContain("2,499 candidates dismissed, 1 left as it was");
    expect(report.textContent).toContain("Moved On: not changed; the row changed after you selected it");
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("does not offer promotion after select all, even when rows are unticked again", async () => {
    respond = () => ({ candidates: ["a", "b", "c"].map((id) => ({
      id, status: "identity_unverified", version: "v",
    })) });
    await render();
    await click("checkbox", "Select Person a, Acme");
    expect((byName("button", "Promote 1") as HTMLButtonElement).disabled).toBe(false);
    await click("button", "Select all 60 that match");
    await click("checkbox", "Select Person b, Acme");
    const promote = byName("button", "Promote") as HTMLButtonElement;
    expect(promote.disabled).toBe(true);
    expect(document.getElementById(promote.getAttribute("aria-describedby")!)?.textContent)
      .toContain("tick each person yourself");
  });

  it("lists every person before a promotion, names the ones left out, and needs the tick", async () => {
    respond = (_url, body) => ({ results: (body!.candidates as Array<{ id: string }>)
      .map(({ id }) => ({ id, name: `Person ${id}`, status: "promoted", outcome: "promoted", contactId: `c-${id}` })) });
    await render({ candidates: [
      row("a"),
      row("b", { profileUrl: "https://www.linkedin.com/in/a/", promotion: ready("a") }),
      row("c", { promotion: { blocker: "profile_address" }, proposedCompany: null }),
    ] });
    await click("checkbox", "Select Person a, Acme");
    await click("checkbox", "Select Person b, Acme");
    await click("checkbox", "Select Person c");
    await click("button", "Promote 3");

    const dialog = byName("alertdialog", /Promote 2 candidates\?/);
    expect(dialog.textContent).toContain("Person aAcmehttps://www.linkedin.com/in/a/");
    expect(dialog.textContent).toContain("Same LinkedIn profile as Person a above");
    expect(dialog.textContent).toContain("Person c: its address is not a LinkedIn profile");
    const submit = byName("button", "Promote 2 candidates") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await act(async () => dialog.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());

    expect(requests).toEqual([{ url: "/api/snowball-candidates", body: {
      action: "promote",
      confirmed: true,
      candidates: ["a", "b"].map((id) => ({ id, version: candidate.version })),
    } }]);
    const report = region("Result of the last bulk action");
    expect(report.textContent).toContain("2 candidates promoted, 1 left as it was");
    expect(report.textContent).toContain("Person c: left out; its address is not a LinkedIn profile");
    expect(report.querySelector("a")?.getAttribute("href")).toBe("/dashboard/contacts/c-a");
  });

  /** Ticks every row, opens the confirmation, and returns its description and the text per row. */
  async function confirmation(candidates: QuarantineCandidateItem[]) {
    await render({ candidates });
    for (const { id } of candidates) {
      await act(async () => document
        .querySelector<HTMLElement>(`[data-testid="quarantine-candidate-${id}"] [role="checkbox"]`)!
        .click());
    }
    await click("button", `Promote ${candidates.length}`);
    const dialog = byName("alertdialog", /^Promote/);
    return {
      summary: document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent,
      rows: [...dialog.querySelectorAll('[aria-label="Candidates to promote"] > li')]
        .map((item) => item.textContent ?? ""),
    };
  }

  it.each(["country address first", "country address last"])(
    "promises one contact for two address forms of a profile, %s",
    async (order) => {
      const twins = [
        row("vn", {
          proposedNameKey: "lan tran",
          profileUrl: "https://vn.linkedin.com/in/lan-tran",
          profileKey: "vn.linkedin.com/in/lan-tran",
          promotion: ready("lan-tran", { closes: [{ id: "www", name: "Person www" }] }),
        }),
        row("www", { proposedNameKey: "lan tran", promotion: ready("lan-tran") }),
      ];
      const { rows } = await confirmation(
        order === "country address first" ? twins : [...twins].reverse(),
      );
      expect(rows[1]).toContain("Same LinkedIn profile as");
      expect(rows[1]).toContain("They become one contact");
      expect(rows.join()).not.toContain("another LinkedIn profile");
      // The other row is ticked too, so it is no extra row.
      expect(rows.join()).not.toContain("This also promotes");
    },
  );

  it("reports both rows of a company's profile as left out and sends neither", async () => {
    respond = () => ({ results: [
      { id: "c", name: "Person c", status: "promoted", outcome: "promoted", contactId: "c-c" },
    ] });
    // Person a was ticked before the company had the profile.
    const { rows } = await confirmation([
      row("a", { promotion: ready("lan-tran") }),
      row("b", { promotion: { blocker: "company_profile", profileKey: "linkedin.com/in/lan-tran" } }),
      row("c"),
    ]);
    expect(rows).toHaveLength(1);
    const dialog = byName("alertdialog", /^Promote 1 candidate\?/);
    for (const name of ["a", "b"]) {
      expect(dialog.textContent)
        .toContain(`Person ${name}: a company already uses this LinkedIn profile`);
    }
    await act(async () => dialog.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    await click("button", "Promote 1 candidate");

    expect(requests.map(({ body }) => body?.candidates))
      .toEqual([[{ id: "c", version: candidate.version }]]);
    const report = region("Result of the last bulk action").textContent;
    expect(report).toContain("1 candidate promoted, 2 left as they were");
    for (const name of ["a", "b"]) {
      expect(report).toContain(`Person ${name}: left out; a company already uses this LinkedIn profile`);
    }
  });

  it("promises nothing when every row is left out", async () => {
    const { summary, rows } = await confirmation([
      row("a", { promotion: { blocker: "company_profile", profileKey: "linkedin.com/in/a" } }),
    ]);
    expect(rows).toEqual([]);
    expect(summary).toBe("None of these candidates can be promoted.");
  });

  it("names the contact a profile is already on, and does not promise a new one", async () => {
    const known = row("a", {
      promotion: ready("a", { contact: { id: "c1", name: "Lan Tran", archived: false } }),
    });
    const archived = row("b", {
      proposedNameKey: known.proposedNameKey,
      promotion: ready("b", { contact: { id: "c2", name: "Old Lan", archived: true } }),
    });
    const only = await confirmation([known, archived]);
    expect(only.summary).toContain("Nobody is added to Contacts");
    expect(only.rows[0]).toContain("already on the contact Lan Tran. No new contact is added.");
    expect(only.rows[1]).toContain("already on the contact Old Lan, which is archived.");
    expect(only.rows[1]).toContain(
      "Same name as a row above, but another LinkedIn profile. Check whether these profiles belong to the same person.",
    );
  });

  it("says that only people who are not in Contacts yet are added", async () => {
    const { summary, rows } = await confirmation([
      row("a", { promotion: ready("a", { contact: { id: "c1", name: "Lan Tran", archived: false } }) }),
      row("b", { promotion: ready("a", { contact: { id: "c1", name: "Lan Tran", archived: false } }) }),
      row("c"),
    ]);
    expect(summary).toContain("Each person who is not in Contacts yet is added");
    expect(rows[1]).toContain("Same LinkedIn profile as Person a above, so it goes to the same contact.");
    expect(rows[2]).not.toContain("already on the contact");
  });

  it("names the rows that were not ticked but are closed too, before and after", async () => {
    const others = Array.from({ length: 6 }, (_, index) => ({ id: `o${index}`, name: `Other ${index}` }));
    respond = () => ({ results: [{
      id: "a",
      name: "Person a",
      status: "promoted",
      outcome: "promoted",
      contactId: "c-a",
      alsoPromoted: others.slice(0, 1),
    }] });
    const { rows } = await confirmation([row("a", { promotion: ready("a", { closes: others }) })]);
    expect(rows[0]).toContain(
      "This also promotes 6 other candidates with the same LinkedIn profile: Other 0, Other 1, Other 2, Other 3, Other 4 and 1 more.",
    );
    await act(async () => byName("alertdialog", /^Promote/)
      .querySelector<HTMLElement>('[role="checkbox"]')!.click());
    await click("button", "Promote 1 candidate");
    expect(region("Result of the last bulk action").textContent).toContain(
      "Person a: promoted, and with it 1 other candidate with the same LinkedIn profile: Other 0",
    );
  });

  it("keeps the selection across pages and drops it with the filter", async () => {
    await render();
    await click("checkbox", "Select Person a, Acme");
    await render({ page: 2, candidates: [row("d")] });
    await click("checkbox", "Select Person d, Acme");
    expect(region("Selected candidates").textContent).toContain("2 candidates selected");
    await render({ currentStatus: "dismissed", candidates: [row("e", { status: "dismissed" })] });
    expect(region("Selected candidates").textContent).toContain("No candidates selected");
    await click("checkbox", "Select Person e, Acme");
    expect(byName("button", "Reopen 1")).toBeTruthy();
  });

  it("keeps the selection when nothing was confirmed, and says how far it came otherwise", async () => {
    respond = () => Response.json({ error: "Signals is busy" }, { status: 500 });
    await render();
    await click("checkbox", "Select Person a, Acme");
    await click("button", "Dismiss 1");
    await click("button", "Dismiss 1 candidate");
    expect(byName("alert", /1 candidate not confirmed \(Signals is busy\)/)).toBeTruthy();
    expect(region("Selected candidates").textContent).toContain("1 candidate selected");
  });
});
