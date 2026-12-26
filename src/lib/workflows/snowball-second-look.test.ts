import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleAttestSnowballLinkedInIdentity } from "@/lib/agent-tools/handlers";
import {
  probeAuthenticatedPlatformIdentity,
  withPlatformBrowserPage,
} from "@/lib/platforms/browser-connection";
import { listSnowballCandidates } from "@/lib/workflows/snowball-candidates";
import { resetCoreTables } from "@/test/db";
import { createSnowballIdentityEvidenceRun } from "@/test/snowball-identity-evidence-run";

vi.mock("@/lib/platforms/browser-connection", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/platforms/browser-connection")>(),
  probeAuthenticatedPlatformIdentity: vi.fn(),
  withPlatformBrowserPage: vi.fn(),
}));

type Shown = "unavailable" | "profile" | "no name" | "not found" | "signed out";

/** What LinkedIn shows for a person at the first, second … load; the last one stays. */
let answers: (slug: string) => Shown[];
/** Milliseconds of real time until a person's first load ends, and until a tab is closed. */
let firstLoadMs: (slug: string) => number;
let closeMs: number;
/** Every load of a profile page, by person. */
let loads: string[];
let run: ReturnType<typeof createSnowballIdentityEvidenceRun>;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const PAUSE_MS = 60;

/** Each check gets a tab of its own, as in the browser. */
function openTab(): Page {
  let url = "about:blank";
  let person = "";
  let shown: Shown = "unavailable";
  return {
    url: () => url,
    goto: async (next: string) => {
      url = next;
      const slug = /\/in\/([^/]+)/.exec(next)?.[1];
      if (!slug) return;
      person = slug;
      const visit = loads.filter((loaded) => loaded === slug).length;
      loads.push(slug);
      const script = answers(slug);
      shown = script[Math.min(visit, script.length - 1)];
      if (shown === "not found") url = "https://www.linkedin.com/404/";
      if (shown === "signed out") url = "https://www.linkedin.com/login";
      await sleep(visit === 0 ? firstLoadMs(slug) : 1);
    },
    // The pause before the second look is the only long one.
    waitForTimeout: async (ms: number) => {
      if (ms >= 5_000) await sleep(PAUSE_MS);
    },
    waitForLoadState: async () => undefined,
    evaluate: async () => ({
      visibleName: shown === "profile" ? `Person ${person}` : "",
      headline: shown === "profile" ? "Founder at Acme" : "",
      topCardText: shown === "profile" ? "Founder at Acme" : "",
      affiliationLine: "",
      experiencePreview: null,
      unavailable: shown === "unavailable",
      avatarUrl: null,
      sessionViewerAvatarUrl: null,
    }),
  } as unknown as Page;
}

const check = (slug: string) => handleAttestSnowballLinkedInIdentity({
  snowballScopeToken: run.scopeToken,
  candidateName: `Person ${slug}`,
  candidateCompany: "Acme",
  profileUrl: `https://www.linkedin.com/in/${slug}/`,
}).then(() => "ok", () => "failed");

async function oneAfterAnother(slugs: string[]): Promise<void> {
  for (const slug of slugs) {
    vi.setSystemTime(Date.now() + 10_000);
    await check(slug);
  }
}

function savedReasons(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { failureReason } of listSnowballCandidates({
    workflowRunId: run.run.id,
    pageSize: 100,
  }).data) counts[failureReason] = (counts[failureReason] ?? 0) + 1;
  return counts;
}

const people = (count: number) => Array.from({ length: count }, (_, index) => `p${index}`);

beforeEach(() => {
  resetCoreTables();
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  run = createSnowballIdentityEvidenceRun();
  answers = () => ["unavailable"];
  firstLoadMs = () => 1;
  closeMs = 0;
  loads = [];
  vi.mocked(probeAuthenticatedPlatformIdentity).mockResolvedValue({
    loggedIn: true,
    detectedHandle: run.ownerHandle,
  });
  vi.mocked(withPlatformBrowserPage).mockImplementation((async (
    _platform: string,
    _sessionName: string,
    callback: (page: Page) => Promise<unknown>,
  ) => {
    try {
      return await callback(openTab());
    } finally {
      await sleep(closeMs);
    }
  }) as never);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the second look at a profile that LinkedIn calls unavailable", () => {
  it.each(["no name", "not found", "signed out"] as const)(
    "counts only when it reads a profile, not when it shows a page with: %s",
    async (second) => {
      answers = () => ["unavailable", second];
      await oneAfterAnother(people(8));
      expect(loads).toEqual(["p0", "p0", "p1", "p2"]);
      expect(savedReasons()).toEqual({ profile_unavailable: 3, check_paused: 5 });
    },
  );

  it("isn't taken when three other checks were unavailable during the pause", async () => {
    await Promise.all(people(16).map(check));
    expect(loads.toSorted()).toEqual(people(16).toSorted());
    expect(savedReasons()).toEqual({ profile_unavailable: 16 });
    await check("late");
    expect(savedReasons()).toEqual({ profile_unavailable: 16, check_paused: 1 });
  });

  it("is taken by one check at most when many overlap", async () => {
    // Their first answers come before, during and after the one second look.
    firstLoadMs = (slug) => Number(slug.slice(1)) * 12;
    closeMs = 5;
    await Promise.all(people(16).map(check));
    expect(loads.length).toBeLessThanOrEqual(17);
    expect(new Set(loads).size).toBe(16);
    expect(savedReasons()).toEqual({ profile_unavailable: 16 });
  });

  it("stays taken until its result is saved, also while its tab closes", async () => {
    // The answer for b comes after a's second look has ended and before a's tab is closed.
    firstLoadMs = (slug) => slug === "b" ? PAUSE_MS + 80 : 1;
    closeMs = 200;
    await Promise.all(["a", "b"].map(check));
    expect(loads.toSorted()).toEqual(["a", "a", "b"]);
  });

  it("is free again after a profile was shown, whatever the last one showed", async () => {
    answers = (slug) => slug === "ann" ? ["unavailable", "profile"] : ["unavailable"];
    await oneAfterAnother(["ann", "a", "b", "ann", "c"]);
    expect(loads).toEqual(["ann", "ann", "a", "a", "b", "ann", "c", "c"]);
  });
});
