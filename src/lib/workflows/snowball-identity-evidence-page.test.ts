import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPlatformHomeUrl,
  probeAuthenticatedPlatformIdentity,
  withPlatformBrowserPage,
} from "@/lib/platforms/browser-connection";
import { recordSnowballCandidateFailure } from "@/lib/workflows/snowball-candidates";
import { resetCoreTables } from "@/test/db";
import { createSnowballIdentityEvidenceRun } from "@/test/snowball-identity-evidence-run";
import {
  attestSnowballLinkedInIdentity,
} from "@/lib/workflows/snowball-identity-evidence";

vi.mock("@/lib/platforms/browser-connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platforms/browser-connection")>();
  return {
    ...actual,
    probeAuthenticatedPlatformIdentity: vi.fn(),
    withPlatformBrowserPage: vi.fn(),
  };
});

const HOME = getPlatformHomeUrl("linkedin");
const PROFILE = "https://www.linkedin.com/in/guessed-jane/";
type RecordedPage = {
  page: Page;
  calls: string[];
  gotoUrls: string[];
};

function recordingPage(
  label: string,
  evaluateImpl: () => Promise<Record<string, unknown>> | Record<string, unknown>,
): RecordedPage {
  const calls: string[] = [];
  const gotoUrls: string[] = [];
  let currentUrl = "about:blank";
  const page = {
    url: () => currentUrl,
    goto: async (url: string) => {
      calls.push(`${label} goto ${url}`);
      gotoUrls.push(url);
      currentUrl = url;
    },
    waitForFunction: async () => {
      calls.push(`${label} waitForFunction`);
    },
    waitForTimeout: async (ms: number) => {
      calls.push(`${label} waitForTimeout ${ms}`);
    },
    waitForLoadState: async (state: string) => {
      calls.push(`${label} waitForLoadState ${state}`);
    },
    evaluate: async () => {
      calls.push(`${label} evaluate`);
      return evaluateImpl();
    },
  } as unknown as Page;
  return { page, calls, gotoUrls };
}

function usableExtraction() {
  return {
    visibleName: "Jane Doe",
    headline: "Founder at Acme",
    topCardText: "Jane Doe Founder at Acme Acme",
    affiliationLine: "Acme",
    experiencePreview: null,
    unavailable: false,
    avatarUrl: null,
    sessionViewerAvatarUrl: null,
  };
}

function mockConfirmedOwner(ownerHandle: string) {
  vi.mocked(probeAuthenticatedPlatformIdentity).mockResolvedValue({
    loggedIn: true,
    detectedHandle: ownerHandle,
  });
}

function inputFor(scopeToken: string) {
  return {
    snowballScopeToken: scopeToken,
    candidateName: "Jane Doe",
    candidateCompany: "Acme Inc.",
    candidateTitle: "Founder",
    profileUrl: PROFILE,
  };
}

describe("Snowball LinkedIn attestation page-bound retry", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.mocked(probeAuthenticatedPlatformIdentity).mockReset();
    vi.mocked(withPlatformBrowserPage).mockReset();
  });

  it("keeps one Page across a navigation-race retry and does not revisit home", async () => {
    const { run, scopeToken, ownerHandle } = createSnowballIdentityEvidenceRun();
    mockConfirmedOwner(ownerHandle);
    let evaluations = 0;
    const evaluate = async () => {
      evaluations += 1;
      if (evaluations === 1) {
        throw new Error("Execution context was destroyed, most likely because of a navigation");
      }
      return usableExtraction();
    };
    const first = recordingPage("page1", evaluate);
    const second = recordingPage("page2", evaluate);
    let acquisitions = 0;
    vi.mocked(withPlatformBrowserPage).mockImplementation((async (
      _platform: string,
      _sessionName: string,
      callback: (page: Page) => Promise<unknown>,
    ) => {
      acquisitions += 1;
      return callback((acquisitions === 1 ? first : second).page);
    }) as never);

    await expect(attestSnowballLinkedInIdentity(
      inputFor(scopeToken),
      { now: () => 1_800_000_100 },
    )).resolves.toMatchObject({ workflowRunId: run.id });

    expect(withPlatformBrowserPage).toHaveBeenCalledTimes(1);
    expect(second.gotoUrls).toEqual([]);
    expect(first.gotoUrls).toEqual([HOME, PROFILE]);
  });

  it("retries an authentication hiccup on the same tab without revisiting home", async () => {
    const { run, scopeToken, ownerHandle } = createSnowballIdentityEvidenceRun();
    const first = recordingPage("page1", usableExtraction);
    vi.mocked(withPlatformBrowserPage).mockImplementation((async (
      _platform: string,
      _sessionName: string,
      callback: (page: Page) => Promise<unknown>,
    ) => callback(first.page)) as never);
    const probeUrls: string[] = [];
    let probes = 0;
    vi.mocked(probeAuthenticatedPlatformIdentity).mockImplementation(async (_platform, page) => {
      probes += 1;
      probeUrls.push(page.url());
      return probes === 1
        ? { loggedIn: false, detectedHandle: null }
        : { loggedIn: true, detectedHandle: ownerHandle };
    });

    await expect(attestSnowballLinkedInIdentity(
      inputFor(scopeToken),
      { now: () => 1_800_000_100 },
    )).resolves.toMatchObject({ workflowRunId: run.id });

    expect(withPlatformBrowserPage).toHaveBeenCalledTimes(1);
    expect(first.gotoUrls).toEqual([HOME, PROFILE]);
    expect(probeAuthenticatedPlatformIdentity).toHaveBeenCalledTimes(2);
    expect(probeUrls).toEqual([HOME, HOME]);
  });

  it("knows the owner in another spelling of the same name", async () => {
    const { run, scopeToken, ownerHandle } = createSnowballIdentityEvidenceRun();
    mockConfirmedOwner(ownerHandle.replace("session-owner", "Session%2Downer"));
    const first = recordingPage("page1", usableExtraction);
    vi.mocked(withPlatformBrowserPage).mockImplementation((async (
      _platform: string,
      _sessionName: string,
      callback: (page: Page) => Promise<unknown>,
    ) => callback(first.page)) as never);

    await expect(attestSnowballLinkedInIdentity(
      inputFor(scopeToken),
      { now: () => 1_800_000_100 },
    )).resolves.toMatchObject({ workflowRunId: run.id });
  });

  it("fails closed on a confirmed different owner without visiting the candidate", async () => {
    const { scopeToken } = createSnowballIdentityEvidenceRun();
    const first = recordingPage("page1", usableExtraction);
    vi.mocked(withPlatformBrowserPage).mockImplementation((async (
      _platform: string,
      _sessionName: string,
      callback: (page: Page) => Promise<unknown>,
    ) => callback(first.page)) as never);
    vi.mocked(probeAuthenticatedPlatformIdentity).mockResolvedValue({
      loggedIn: true,
      detectedHandle: "/in/another-owner",
    });

    await expect(attestSnowballLinkedInIdentity(
      inputFor(scopeToken),
      { now: () => 1_800_000_100 },
    )).rejects.toMatchObject({ reason: "profile_not_authenticated" });

    expect(first.gotoUrls).toEqual([HOME]);
    expect(probeAuthenticatedPlatformIdentity).toHaveBeenCalledTimes(1);
  });

  it("visits the candidate once when the probe self-redirects before a retry", async () => {
    const { run, scopeToken, ownerHandle } = createSnowballIdentityEvidenceRun();
    let evaluations = 0;
    const evaluate = async () => {
      evaluations += 1;
      if (evaluations === 1) {
        throw new Error("Execution context was destroyed, most likely because of a navigation");
      }
      return usableExtraction();
    };
    const first = recordingPage("page1", evaluate);
    vi.mocked(withPlatformBrowserPage).mockImplementation((async (
      _platform: string,
      _sessionName: string,
      callback: (page: Page) => Promise<unknown>,
    ) => callback(first.page)) as never);
    vi.mocked(probeAuthenticatedPlatformIdentity).mockImplementation(async (_platform, page) => {
      await page.goto("https://www.linkedin.com/in/me/");
      await page.goto(`https://www.linkedin.com${ownerHandle}/`);
      return { loggedIn: true, detectedHandle: ownerHandle };
    });

    await expect(attestSnowballLinkedInIdentity(
      inputFor(scopeToken),
      { now: () => 1_800_000_100 },
    )).resolves.toMatchObject({ workflowRunId: run.id });

    expect(first.gotoUrls).toEqual([
      HOME,
      "https://www.linkedin.com/in/me/",
      `https://www.linkedin.com${ownerHandle}/`,
      PROFILE,
    ]);
    expect(probeAuthenticatedPlatformIdentity).toHaveBeenCalledTimes(1);
  });

  it("stops polling at the 54-extraction bound when no usable top card appears", async () => {
    const { scopeToken, ownerHandle } = createSnowballIdentityEvidenceRun();
    mockConfirmedOwner(ownerHandle);
    let evaluations = 0;
    const first = recordingPage("page1", () => {
      evaluations += 1;
      return {
        ...usableExtraction(),
        visibleName: "",
        headline: "",
        topCardText: "",
        affiliationLine: "",
      };
    });
    vi.mocked(withPlatformBrowserPage).mockImplementation((async (
      _platform: string,
      _sessionName: string,
      callback: (page: Page) => Promise<unknown>,
    ) => callback(first.page)) as never);

    await expect(attestSnowballLinkedInIdentity(
      inputFor(scopeToken),
      { now: () => 1_800_000_100 },
    )).rejects.toMatchObject({ reason: "profile_name_missing" });

    expect(evaluations).toBe(54);
    expect(first.gotoUrls).toEqual([HOME, PROFILE]);
    expect(withPlatformBrowserPage).toHaveBeenCalledTimes(1);
  });

  it("polls boundedly for a delayed usable top card instead of stopping after fixed reads", async () => {
    const { run, scopeToken, ownerHandle } = createSnowballIdentityEvidenceRun();
    mockConfirmedOwner(ownerHandle);
    let evaluations = 0;
    const first = recordingPage("page1", () => {
      evaluations += 1;
      if (evaluations < 3) {
        return {
          ...usableExtraction(),
          headline: "",
          topCardText: "Jane Doe",
          affiliationLine: "",
        };
      }
      return usableExtraction();
    });
    vi.mocked(withPlatformBrowserPage).mockImplementation((async (
      _platform: string,
      _sessionName: string,
      callback: (page: Page) => Promise<unknown>,
    ) => callback(first.page)) as never);

    await expect(attestSnowballLinkedInIdentity(
      inputFor(scopeToken),
      { now: () => 1_800_000_100 },
    )).resolves.toMatchObject({ workflowRunId: run.id });

    expect(evaluations).toBeGreaterThanOrEqual(3);
    expect(first.gotoUrls).toEqual([HOME, PROFILE]);
    expect(withPlatformBrowserPage).toHaveBeenCalledTimes(1);
  });
});

describe("a profile that LinkedIn calls unavailable", () => {
  const START = 1_800_000_000_000;
  type Load = "profile" | "unavailable" | "another person" | "no name" | Error;

  /** A tab whose every load takes `loadMs` and shows the next of `loads`; the last one stays. */
  function openTab(loads: Load[], loadMs = 1_000) {
    const requests: Array<{ url: string; timeout: number; at: number }> = [];
    const waits: number[] = [];
    let url = "about:blank";
    let shown: Load = "unavailable";
    let visits = 0;
    const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
    const page = {
      url: () => url,
      goto: async (next: string, options: { timeout: number }) => {
        requests.push({ url: next, timeout: options.timeout, at: Date.now() - START });
        pass(loadMs);
        url = next;
        if (next !== PROFILE) return;
        shown = loads[Math.min(visits, loads.length - 1)];
        visits += 1;
        if (shown instanceof Error) throw shown;
      },
      waitForTimeout: async (ms: number) => {
        waits.push(ms);
        pass(ms);
      },
      waitForLoadState: async () => undefined,
      evaluate: async () => {
        if (shown === "profile") return usableExtraction();
        if (shown === "another person") return { ...usableExtraction(), visibleName: "Janet Roe" };
        return {
          ...usableExtraction(),
          visibleName: "",
          headline: "",
          unavailable: shown === "unavailable",
        };
      },
    } as unknown as Page;
    vi.mocked(withPlatformBrowserPage).mockImplementation((async (
      _platform: string,
      _sessionName: string,
      callback: (page: Page) => Promise<unknown>,
    ) => callback(page)) as never);
    return { requests, waits, profileLoads: () => requests.filter(({ url: to }) => to === PROFILE) };
  }

  beforeEach(() => {
    resetCoreTables();
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    vi.mocked(probeAuthenticatedPlatformIdentity).mockReset();
    vi.mocked(withPlatformBrowserPage).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function check(run = createSnowballIdentityEvidenceRun()) {
    mockConfirmedOwner(run.ownerHandle);
    return attestSnowballLinkedInIdentity(inputFor(run.scopeToken));
  }

  it("is loaded once more after a pause, without the home page, and can pass then", async () => {
    const tab = openTab(["unavailable", "profile"]);
    await expect(check()).resolves.toMatchObject({ displayName: "Jane Doe" });
    expect(tab.requests.map(({ url }) => url)).toEqual([HOME, PROFILE, PROFILE]);
    // Reading a page waits too, 150 ms at a time.
    expect(tab.waits.filter((ms) => ms !== 150)).toEqual([5_000]);
  });

  it("fails after exactly one more load when it stays unavailable", async () => {
    const tab = openTab(["unavailable"]);
    await expect(check()).rejects.toMatchObject({ reason: "profile_unavailable" });
    expect(tab.profileLoads()).toHaveLength(2);
  });

  it("goes by what the second load shows", async () => {
    openTab(["unavailable", "another person"]);
    await expect(check()).rejects.toMatchObject({ reason: "profile_name_mismatch" });
  });

  it.each([
    ["breaks off", new Error("Timeout 30000ms exceeded")],
    ["shows a page without a name", "no name"],
  ] as const)("keeps LinkedIn's first answer when the second load %s", async (_, second) => {
    const tab = openTab(["unavailable", second]);
    // No word about the picture either, so one that an earlier check saved stays.
    await expect(check()).rejects.toMatchObject({
      reason: "profile_unavailable",
      observedPicture: undefined,
    });
    expect(tab.profileLoads()).toHaveLength(2);
  });

  it.each([1_000, 5_000, 10_000, 13_000, 14_000, 15_000, 20_000, 30_000])(
    "ends within the client's 60 seconds, or doesn't load again, when a load takes %i ms",
    async (loadMs) => {
      const tab = openTab(["unavailable"], loadMs);
      await expect(check()).rejects.toMatchObject({ reason: "profile_unavailable" });
      const [, second] = tab.profileLoads();
      if (loadMs <= 13_000) expect(second).toBeDefined();
      if (loadMs >= 15_000) expect(second).toBeUndefined();
      // The longest that this load and the reading after it can take.
      if (second) expect(second.at + second.timeout + 54 * 150).toBeLessThanOrEqual(55_000);
    },
  );

  it("isn't loaded again right after another profile was unavailable", async () => {
    const run = createSnowballIdentityEvidenceRun();
    recordSnowballCandidateFailure({
      run: run.run,
      candidateName: "John Roe",
      candidateCompany: "Acme",
      profileUrl: "https://www.linkedin.com/in/john-roe/",
      reason: "profile_unavailable",
      message: "Unavailable",
    });
    const tab = openTab(["unavailable"]);
    await expect(check(run)).rejects.toMatchObject({ reason: "profile_unavailable" });
    expect(tab.profileLoads()).toHaveLength(1);
  });
});
