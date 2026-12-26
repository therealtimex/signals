import { eq } from "drizzle-orm";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleAttestSnowballLinkedInIdentity } from "@/lib/agent-tools/handlers";
import { db } from "@/lib/db/client";
import { updateWorkflowRun } from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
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
/** Keeps a person's page from loading until the promise is done. */
let hold: (slug: string) => Promise<void> | undefined;
/** Runs during the pause before a second look. */
let duringPause: () => void;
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
      await hold(slug);
      await sleep(visit === 0 ? firstLoadMs(slug) : 1);
    },
    // The pause before the second look is the only long one.
    waitForTimeout: async (ms: number) => {
      if (ms < 5_000) return;
      duringPause();
      await sleep(PAUSE_MS);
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

const check = (slug: string, candidateName = `Person ${slug}`) => handleAttestSnowballLinkedInIdentity({
  snowballScopeToken: run.scopeToken,
  candidateName,
  candidateCompany: "Acme",
  profileUrl: `https://www.linkedin.com/in/${slug}/`,
}).then(
  () => "ok",
  (error: { details?: { reason?: string } }) => error.details?.reason ?? "failed",
);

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
  hold = () => undefined;
  duringPause = () => undefined;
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
    await Promise.all(people(16).map((slug) => check(slug)));
    expect(loads.toSorted()).toEqual(people(16).toSorted());
    expect(savedReasons()).toEqual({ profile_unavailable: 16 });
    await check("late");
    expect(savedReasons()).toEqual({ profile_unavailable: 16, check_paused: 1 });
  });

  it("is taken by one check at most when many overlap", async () => {
    // Their first answers come before, during and after the one second look.
    firstLoadMs = (slug) => Number(slug.slice(1)) * 12;
    closeMs = 5;
    await Promise.all(people(16).map((slug) => check(slug)));
    expect(loads.length).toBeLessThanOrEqual(17);
    expect(new Set(loads).size).toBe(16);
    expect(savedReasons()).toEqual({ profile_unavailable: 16 });
  });

  it("stays taken until its result is saved, also while its tab closes", async () => {
    // The answer for b comes after a's second look has ended and before a's tab is closed.
    firstLoadMs = (slug) => slug === "b" ? PAUSE_MS + 80 : 1;
    closeMs = 200;
    await Promise.all(["a", "b"].map((slug) => check(slug)));
    expect(loads.toSorted()).toEqual(["a", "a", "b"]);
  });

  it("is free again after a profile was shown, whatever the last one showed", async () => {
    answers = (slug) => slug === "ann" ? ["unavailable", "profile"] : ["unavailable"];
    await oneAfterAnother(["ann", "a", "b", "ann", "c"]);
    expect(loads).toEqual(["ann", "ann", "a", "a", "b", "ann", "c", "c"]);
  });
});

describe("a second look that would come too late or count for nothing", () => {
  it.each(["cancelled", "failed", "completed"] as const)(
    "isn't taken when the run was %s during the pause",
    async (status) => {
      duringPause = () => void updateWorkflowRun(run.run.id, { status });
      expect(await check("a")).toBe("profile_unavailable");
      expect(loads).toEqual(["a"]);
    },
  );

  it("isn't taken when the run was deleted during the pause", async () => {
    duringPause = () => void db.delete(workflowRuns).where(eq(workflowRuns.id, run.run.id)).run();
    await check("a");
    expect(loads).toEqual(["a"]);
  });

  it("isn't taken for a name of only spaces, because such a candidate isn't saved", async () => {
    for (const slug of people(8)) expect(await check(slug, "   ")).toBe("profile_unavailable");
    expect(loads).toEqual(people(8));
    expect(savedReasons()).toEqual({});
  });
});

describe("a run that has stopped", () => {
  /** Starts a check of `slow` that reads its page only after `meanwhile` is done. */
  async function whileSlowIsUnderWay(meanwhile: () => Promise<void>): Promise<void> {
    answers = (slug) => slug === "slow" ? ["profile"] : ["unavailable"];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    hold = (slug) => slug === "slow" ? held : undefined;
    const slow = check("slow");
    await vi.waitFor(() => expect(loads).toContain("slow"));
    await meanwhile();
    release();
    expect(await slow).toBe("ok");
  }

  it("stays stopped when a check that was under way reads its page afterwards", async () => {
    await whileSlowIsUnderWay(async () => {
      await oneAfterAnother(["a", "b", "c"]);
      expect(await check("d")).toBe("check_paused");
      vi.setSystemTime(Date.now() + 10_000);
    });
    const opened = loads.length;
    expect(await check("e")).toBe("check_paused");
    expect(await check("f")).toBe("check_paused");
    expect(loads).toHaveLength(opened);
    expect(savedReasons()).toEqual({ profile_unavailable: 3, check_paused: 3 });
  });

  it("stays stopped also when nobody was turned away before that page was read", async () => {
    await whileSlowIsUnderWay(async () => {
      await oneAfterAnother(["a", "b", "c"]);
      vi.setSystemTime(Date.now() + 10_000);
    });
    expect(await check("d")).toBe("check_paused");
    expect(loads).not.toContain("d");
  });

  it("isn't stopped when the page was read between the unavailable ones", async () => {
    await whileSlowIsUnderWay(async () => {
      await oneAfterAnother(["a", "b"]);
      vi.setSystemTime(Date.now() + 10_000);
    });
    await oneAfterAnother(["c", "d"]);
    expect(savedReasons()).toEqual({ profile_unavailable: 4 });
    await oneAfterAnother(["e", "f"]);
    expect(savedReasons()).toEqual({ profile_unavailable: 5, check_paused: 1 });
  });

  it("stays stopped after a restart of the app", async () => {
    await oneAfterAnother(["a", "b", "c"]);
    const opened = loads.length;
    vi.resetModules();
    (globalThis as { __signalsSnowballSecondLooks?: Set<string> })
      .__signalsSnowballSecondLooks?.clear();
    const { attestSnowballLinkedInIdentity } = await import(
      "@/lib/workflows/snowball-identity-evidence"
    );
    await expect(attestSnowballLinkedInIdentity({
      snowballScopeToken: run.scopeToken,
      candidateName: "Person d",
      candidateCompany: "Acme",
      profileUrl: "https://www.linkedin.com/in/d/",
    })).rejects.toMatchObject({ reason: "check_paused" });
    expect(loads).toHaveLength(opened);
  });

  it("lets a page that was read count when a profile was unavailable in the same second", async () => {
    answers = (slug) => slug === "ann" ? ["profile"] : ["unavailable"];
    await oneAfterAnother(["a", "b", "ann"]);
    await check("c");
    await oneAfterAnother(["d"]);
    expect(loads).toContain("d");
    expect(savedReasons()).toEqual({ profile_unavailable: 4 });
  });

  it("stays stopped when somebody was turned away in that same second", async () => {
    await whileSlowIsUnderWay(async () => {
      await oneAfterAnother(["a", "b", "c"]);
      expect(await check("d")).toBe("check_paused");
    });
    vi.setSystemTime(Date.now() + 10_000);
    expect(await check("e")).toBe("check_paused");
    expect(loads).not.toContain("e");
  });
});
