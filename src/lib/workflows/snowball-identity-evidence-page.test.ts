import type { Page } from "playwright";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPlatformHomeUrl,
  probeAuthenticatedPlatformIdentity,
  withPlatformBrowserPage,
} from "@/lib/platforms/browser-connection";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import {
  ensureBrowserConnection,
  registerPlatformTarget,
} from "@/lib/db/queries/platform-targets";
import { acquireSessionLease } from "@/lib/leases/session-lease";
import { resetCoreTables } from "@/test/db";
import { buildNetworkSnowballTemplateConfig } from "@/lib/workflows/network-snowball";
import {
  SNOWBALL_BROWSER_TARGET_CONFIG_KEY,
} from "@/lib/workflows/network-snowball-target";
import {
  SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY,
  attestSnowballLinkedInIdentity,
  mintSnowballIdentityScopeToken,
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
const OWNER_HANDLE = "/in/session-owner";

function createPageBoundSnowballRun() {
  const template = createTemplate({
    name: "Network Snowball",
    templateType: "prospecting",
    status: "active",
    config: JSON.stringify(buildNetworkSnowballTemplateConfig()),
  });
  const created = createWorkflowRun({
    templateId: template.id,
    workflowType: "search",
    status: "running",
    trigger: "template",
    startedAt: 1_800_000_000,
    config: JSON.stringify(buildNetworkSnowballTemplateConfig()),
  });
  const sessionName = "signals-publish-page-bound-test";
  const connection = ensureBrowserConnection({ sessionName });
  const target = registerPlatformTarget({
    connectionId: connection.id,
    platform: "linkedin",
    kind: "profile",
    name: OWNER_HANDLE,
    handle: OWNER_HANDLE,
    capabilities: ["browse", "publish"],
    source: "test",
  });
  const lease = acquireSessionLease(connection.id, {
    holder: `network-snowball:${created.id}`,
    targetId: target.id,
    intent: "browse",
    ttlSeconds: 1_800,
  });
  const scope = mintSnowballIdentityScopeToken(created.id);
  updateWorkflowRun(created.id, {
    config: JSON.stringify({
      ...buildNetworkSnowballTemplateConfig(),
      [SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY]: scope.tokenHash,
      [SNOWBALL_BROWSER_TARGET_CONFIG_KEY]: {
        targetId: target.id,
        platform: "linkedin",
        source: "session",
        sessionName,
        startUrl: `https://www.linkedin.com${OWNER_HANDLE}`,
        expectedHandle: OWNER_HANDLE,
        verifiedHandle: OWNER_HANDLE,
        leaseId: lease.leaseId,
        leaseExpiresAt: lease.expiresAt,
        preparedAt: Math.floor(Date.now() / 1_000),
      },
    }),
  });
  return { run: getWorkflowRun(created.id)!, scopeToken: scope.token };
}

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
    vi.mocked(probeAuthenticatedPlatformIdentity).mockReset().mockResolvedValue({
      loggedIn: true,
      detectedHandle: OWNER_HANDLE,
    });
    vi.mocked(withPlatformBrowserPage).mockReset();
  });

  it("keeps one Page across a navigation-race retry and does not revisit home", async () => {
    const { run, scopeToken } = createPageBoundSnowballRun();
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
    const { run, scopeToken } = createPageBoundSnowballRun();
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
        : { loggedIn: true, detectedHandle: OWNER_HANDLE };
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

  it("fails closed on a confirmed different owner without visiting the candidate", async () => {
    const { scopeToken } = createPageBoundSnowballRun();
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
    const { run, scopeToken } = createPageBoundSnowballRun();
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
      await page.goto(`https://www.linkedin.com${OWNER_HANDLE}/`);
      return { loggedIn: true, detectedHandle: OWNER_HANDLE };
    });

    await expect(attestSnowballLinkedInIdentity(
      inputFor(scopeToken),
      { now: () => 1_800_000_100 },
    )).resolves.toMatchObject({ workflowRunId: run.id });

    expect(first.gotoUrls).toEqual([
      HOME,
      "https://www.linkedin.com/in/me/",
      `https://www.linkedin.com${OWNER_HANDLE}/`,
      PROFILE,
    ]);
    expect(probeAuthenticatedPlatformIdentity).toHaveBeenCalledTimes(1);
  });

  it("stops polling at the 54-extraction bound when no usable top card appears", async () => {
    const { scopeToken } = createPageBoundSnowballRun();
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
    const { run, scopeToken } = createPageBoundSnowballRun();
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
