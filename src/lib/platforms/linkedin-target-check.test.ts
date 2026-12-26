/**
 * LinkedIn target preparation against a RealTimeX Browser with LinkedIn's current pages (#596, #562
 * part A): no account navigation in the feed, `/in/me/` redirecting to the signed-in member, several
 * tabs open. Real service, adapter, lease and database; only the browser and RealTimeX are fakes.
 */
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chromium } from "playwright";
import {
  LINKEDIN_CHECK_TAB_URL,
  LINKEDIN_SIGNED_OUT_PATHS,
  isLinkedInLoggedInUrl,
  isLinkedInLoggedOutUrl,
} from "@/lib/platforms/browser-connection";
import { db } from "@/lib/db/client";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { browserConnections } from "@/lib/db/schema";
import { acquireSessionLease, getSessionLease } from "@/lib/leases/session-lease";
import {
  discoverAndRegisterPlatformTargets,
  prepareCurrentPlatformTarget,
  preparePlatformTarget,
} from "@/lib/platforms/platform-target-service";
import { resetCoreTables } from "@/test/db";

vi.mock("playwright", () => ({ chromium: { connectOverCDP: vi.fn() } }));

const ENV = { RTX_APP_ID: "app-596", SERVER_URL: "http://127.0.0.1:3001" };
const SELF = "https://www.linkedin.com/in/me/";
const BLANK = "about:blank#signals-own-tab";

type Site = {
  /** The signed-in member's name in the address, or null when signed out. */
  member: string | null;
  /** Where `/in/me/` ends instead of the member's profile. */
  selfLandsOn?: string;
  /** Older LinkedIn pages: the feed's account navigation links to this profile. */
  navProfile?: string;
  /** Addresses that fail to load. */
  broken?: RegExp;
  /** LinkedIn's script drops the fragment as soon as the page is there. */
  dropsFragment?: boolean;
  /** Called at every navigation. */
  onGoto?: (url: string) => void;
  /** How long a page takes to load. */
  delay?: number;
};

function fakeBrowser(site: Site) {
  type Listener = (value: unknown) => void;
  const pageListeners = new Set<Listener>();
  const tabs: ReturnType<typeof makeTab>[] = [];

  function resolve(target: string): string {
    const url = new URL(target);
    if (url.hostname !== "www.linkedin.com") return target;
    if (!site.member && /^\/(feed|in\/me)/.test(url.pathname)) {
      return `https://www.linkedin.com/login?session_redirect=x${url.hash}`;
    }
    if (url.pathname === "/in/me/") {
      return site.selfLandsOn ?? `https://www.linkedin.com/in/${site.member}/?isSelfProfile=true${url.hash}`;
    }
    return target;
  }

  function makeTab(url: string) {
    let current = url;
    const listeners = new Set<Listener>();
    const frame = { url: () => current };
    const tab = {
      url: () => current,
      mainFrame: () => frame,
      on: (event: string, listener: Listener) => {
        if (event === "framenavigated") listeners.add(listener);
      },
      goto: vi.fn(async (target: string) => {
        site.onGoto?.(target);
        if (site.broken?.test(target)) {
          throw new Error(`net::ERR_CONNECTION_RESET at ${target}\nCall log:\n  - navigating`);
        }
        if (site.delay) await new Promise((done) => setTimeout(done, site.delay));
        current = resolve(target);
      }),
      waitForURL: vi.fn(async (match: (url: URL) => boolean) => {
        if (!match(new URL(current))) throw new Error("Timeout exceeded");
      }),
      locator: (selector: string) => ({
        first: () => ({
          isVisible: async () => Boolean(site.navProfile) && selector === ".global-nav__me",
          getAttribute: async () => {
            if (selector === '.global-nav__me a[href*="/in/"]') return site.navProfile ?? null;
            // The feed is full of other members' profile links.
            return selector.includes("/in/") && !selector.includes("global-nav") ? "/in/somebody-in-the-feed" : null;
          },
        }),
      }),
      drop: () => {
        current = current.replace(/#.*$/, "");
        listeners.forEach((listener) => listener(frame));
      },
    };
    return tab;
  }

  const context = {
    pages: () => tabs,
    on: (_event: string, listener: Listener) => pageListeners.add(listener),
    off: (_event: string, listener: Listener) => pageListeners.delete(listener),
  };
  vi.mocked(chromium.connectOverCDP).mockResolvedValue({
    contexts: () => [context],
    close: async () => undefined,
  } as never);

  const add = (url: string) => {
    const tab = makeTab(url);
    tabs.push(tab);
    pageListeners.forEach((listener) => listener(tab));
    return tab;
  };
  return { tabs, add, open: (url: string) => {
    const tab = add(resolve(url));
    if (site.dropsFragment) tab.drop();
    return tab;
  } };
}

function rtx(onOpen: (url: string) => void, refusal?: string) {
  const opened: string[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.includes("/cli/start-browser-session/")) {
      if (refusal) return { ok: false, status: 409, json: async () => ({ success: false, error: refusal }) };
      opened.push(body.url);
      onOpen(body.url);
    }
    return {
      ok: true,
      json: async () => ({
        success: true,
        sessions: [{ sessionName: "signals-publish", running: true, remoteDebugPort: 9223 }],
      }),
    };
  });
  return { opened, fetchImpl: fetchImpl as unknown as typeof fetch };
}

function storedTarget(handle = "/in/session-owner") {
  const connection = ensureBrowserConnection({ sessionName: "signals-publish" });
  const target = registerPlatformTarget({
    connectionId: connection.id,
    platform: "linkedin",
    kind: "profile",
    name: handle,
    handle,
    capabilities: ["browse", "publish"],
    source: "test",
  });
  return { connection, target };
}

/** Runs a preparation to its end on fake time, so waiting for a page costs nothing. */
async function settle<T>(work: Promise<T>): Promise<{ value?: T; error?: { code?: string; message: string; details?: object } }> {
  const result = work.then((value) => ({ value }), (error) => ({ error }));
  await vi.advanceTimersByTimeAsync(40_000);
  return result;
}

describe("LinkedIn target preparation on LinkedIn's current pages", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.mocked(chromium.connectOverCDP).mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("verifies the stored member through LinkedIn's own redirect, in a tab of its own", async () => {
    const browser = fakeBrowser({ member: "session-owner" });
    const feed = browser.add("https://www.linkedin.com/feed/foryou/");
    const { opened, fetchImpl } = rtx(browser.open);
    const { connection, target } = storedTarget();

    const { value, error } = await settle(
      preparePlatformTarget({ targetId: target.id, intent: "publish", holder: "run-1" }, ENV, fetchImpl),
    );

    expect(error).toBeUndefined();
    expect(value).toMatchObject({ verified: true, verifiedHandle: "/in/session-owner", activation: { switched: false } });
    expect(getSessionLease(connection.id)).toMatchObject({ leaseId: value?.lease.leaseId, holder: "run-1" });
    expect(feed.goto).not.toHaveBeenCalled();
    expect(opened).toHaveLength(1);
    expect(browser.tabs[1].goto.mock.calls.map(([url]) => url)).toEqual(["https://www.linkedin.com/feed/", SELF, BLANK]);
  });

  it("never navigates one of several open tabs, whichever comes first", async () => {
    const browser = fakeBrowser({ member: "session-owner" });
    const others = [
      browser.add("https://www.linkedin.com/in/alice"),
      browser.add("https://www.linkedin.com/login"),
      browser.add("https://www.linkedin.com/messaging/thread/1/"),
    ];
    const urls = others.map((tab) => tab.url());
    const { fetchImpl } = rtx((url) => {
      // A person opens a LinkedIn tab at the same moment.
      others.push(browser.add("https://www.linkedin.com/feed/"));
      urls.push("https://www.linkedin.com/feed/");
      browser.open(url);
    });
    const { target } = storedTarget();

    const { value } = await settle(preparePlatformTarget({ targetId: target.id, intent: "browse" }, ENV, fetchImpl));

    expect(value).toMatchObject({ verified: true });
    expect(others.map((tab) => tab.url())).toEqual(urls);
    others.forEach((tab) => expect(tab.goto).not.toHaveBeenCalled());
  });

  it("finds its tab when LinkedIn drops the fragment at once", async () => {
    const browser = fakeBrowser({ member: "session-owner", dropsFragment: true });
    const { fetchImpl } = rtx(browser.open);
    const { target } = storedTarget();

    const { value } = await settle(preparePlatformTarget({ targetId: target.id, intent: "browse" }, ENV, fetchImpl));

    expect(value).toMatchObject({ verified: true });
  });

  it("reuses its blank tab, and leaves it alone once somebody has opened a page in it", async () => {
    const browser = fakeBrowser({ member: "session-owner" });
    const { opened, fetchImpl } = rtx(browser.open);
    const { target } = storedTarget();
    const prepare = () =>
      settle(preparePlatformTarget({ targetId: target.id, intent: "browse", holder: "same" }, ENV, fetchImpl));

    await prepare();
    await prepare();
    expect(opened).toHaveLength(1);

    const [taken] = browser.tabs;
    await taken.goto("https://www.linkedin.com/in/alice/");
    taken.goto.mockClear();
    expect((await prepare()).value).toMatchObject({ verified: true });
    expect(opened).toHaveLength(2);
    expect(taken.goto).not.toHaveBeenCalled();
    expect(taken.url()).toBe("https://www.linkedin.com/in/alice/");
  });

  it("reads the older account navigation without asking for the redirect", async () => {
    const browser = fakeBrowser({ member: "session-owner", navProfile: "/in/session-owner/" });
    const { fetchImpl } = rtx(browser.open);
    const { target } = storedTarget();

    const { value } = await settle(preparePlatformTarget({ targetId: target.id, intent: "browse" }, ENV, fetchImpl));

    expect(value).toMatchObject({ verified: true });
    expect(browser.tabs[0].goto).not.toHaveBeenCalledWith(SELF, expect.anything());
  });

  it("accepts the same member written percent-encoded", async () => {
    const browser = fakeBrowser({ member: "tr%E1%BB%8Bnh-an" });
    const { fetchImpl } = rtx(browser.open);
    const { target } = storedTarget("/in/Trịnh-An");

    const { value } = await settle(preparePlatformTarget({ targetId: target.id, intent: "browse" }, ENV, fetchImpl));

    expect(value).toMatchObject({ verified: true });
  });

  describe("stays blocked and releases the lease", () => {
    const cases: [string, Site, string, RegExp][] = [
      ["not signed in", { member: null }, "LOGIN_REQUIRED", /Sign in to LinkedIn there/],
      [
        "signed in as somebody else",
        { member: "someone-else" },
        "TARGET_ACTIVATION_UNSUPPORTED",
        /signed in as \/in\/someone-else, not as \/in\/session-owner.*Sign in as \/in\/session-owner/,
      ],
      [
        "the redirect doesn't resolve",
        { member: "session-owner", selfLandsOn: SELF },
        "TARGET_IDENTITY_UNREADABLE",
        /couldn't read which member.*your own LinkedIn profile opens/,
      ],
      [
        "the redirect ends in the feed, which links to other members",
        { member: "session-owner", selfLandsOn: "https://www.linkedin.com/feed/" },
        "TARGET_IDENTITY_UNREADABLE",
        /couldn't read which member/,
      ],
      [
        "the redirect ends on LinkedIn's page for a missing profile",
        { member: "session-owner", selfLandsOn: "https://www.linkedin.com/in/unavailable/" },
        "TARGET_IDENTITY_UNREADABLE",
        /couldn't read which member/,
      ],
      [
        "the redirect ends on a sign-in wall",
        { member: "session-owner", selfLandsOn: "https://www.linkedin.com/authwall?trk=x" },
        "LOGIN_REQUIRED",
        /Sign in to LinkedIn there/,
      ],
      [
        "the redirect ends on a sign-up page",
        { member: "session-owner", selfLandsOn: "https://www.linkedin.com/signup/cold-join?x=1" },
        "LOGIN_REQUIRED",
        /Sign in to LinkedIn there/,
      ],
      [
        "the expected name is only in the query",
        { member: "session-owner", selfLandsOn: "https://www.linkedin.com/feed/?next=/in/session-owner/" },
        "TARGET_IDENTITY_UNREADABLE",
        /couldn't read which member/,
      ],
      [
        "the expected name is in an address outside LinkedIn",
        { member: "session-owner", selfLandsOn: "https://example.com/in/session-owner/" },
        "TARGET_IDENTITY_UNREADABLE",
        /couldn't read which member/,
      ],
      [
        "the home page doesn't load",
        { member: "session-owner", broken: /\/feed\// },
        "TARGET_PAGE_UNAVAILABLE",
        /\(net::ERR_CONNECTION_RESET at [^\n]*\)\. Check that LinkedIn loads/,
      ],
      [
        "the redirect doesn't load",
        { member: "session-owner", broken: /\/in\/me\// },
        "TARGET_PAGE_UNAVAILABLE",
        /Check that LinkedIn loads/,
      ],
    ];

    it.each(cases)("%s", async (_name, site, code, message) => {
      const browser = fakeBrowser(site);
      const { fetchImpl } = rtx(browser.open);
      const { connection, target } = storedTarget();

      const { error } = await settle(preparePlatformTarget({ targetId: target.id, intent: "publish" }, ENV, fetchImpl));

      expect(error).toMatchObject({ code });
      expect(error?.message).toMatch(message);
      expect(getSessionLease(connection.id)).toBeUndefined();
      expect(browser.tabs[0].url()).toBe(BLANK);
    });

    it("signed in as somebody else in the account's own browser session", async () => {
      const browser = fakeBrowser({ member: "someone-else" });
      const { fetchImpl } = rtx(browser.open);
      const { connection, target } = storedTarget();
      db.update(browserConnections).set({ kind: "dedicated" }).where(eq(browserConnections.id, connection.id)).run();

      const { error } = await settle(preparePlatformTarget({ targetId: target.id, intent: "publish" }, ENV, fetchImpl));

      expect(error).toMatchObject({ code: "TARGET_ACTIVATION_UNSUPPORTED" });
      expect(error?.message).toContain('a browser session of its own ("signals-publish"): sign in as /in/session-owner there');
      expect(error?.message).not.toMatch(/shared browser session|dedicated connection/);
    });

    it("RealTimeX refuses the tab", async () => {
      fakeBrowser({ member: "session-owner" });
      const { fetchImpl } = rtx(() => undefined, "A person is in control of session signals-publish.");
      const { connection, target } = storedTarget();

      const { error } = await settle(preparePlatformTarget({ targetId: target.id, intent: "browse" }, ENV, fetchImpl));

      expect(error).toMatchObject({ code: "TARGET_PAGE_UNAVAILABLE" });
      expect(error?.message).toContain("A person is in control");
      expect(getSessionLease(connection.id)).toBeUndefined();
    });

    it("the tab never appears, and no other tab is used in its place", async () => {
      const browser = fakeBrowser({ member: "session-owner" });
      const feed = browser.add("https://www.linkedin.com/feed/");
      const { fetchImpl } = rtx(() => undefined);
      const { target } = storedTarget();

      const { error } = await settle(preparePlatformTarget({ targetId: target.id, intent: "browse" }, ENV, fetchImpl));

      expect(error).toMatchObject({ code: "TARGET_PAGE_UNAVAILABLE" });
      expect(feed.goto).not.toHaveBeenCalled();
    });

    it("another run holds the browser: nothing is opened", async () => {
      fakeBrowser({ member: "session-owner" });
      const { fetchImpl } = rtx(() => undefined);
      const { connection, target } = storedTarget();
      acquireSessionLease(connection.id, { holder: "another-run" });

      const { error } = await settle(preparePlatformTarget({ targetId: target.id, intent: "browse" }, ENV, fetchImpl));

      expect(error).toMatchObject({ code: "SESSION_LEASE_HELD" });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(chromium.connectOverCDP).not.toHaveBeenCalled();
    });
  });

  it.each(["prepare", "prepareCurrent", "discover"] as const)(
    "holds the lease during a whole check, so no other check shares the tab: %s",
    async (first) => {
      const { connection, target } = storedTarget();
      const held: [string, boolean][] = [];
      const others: ReturnType<typeof settleOther>[] = [];
      const settleOther = (work: Promise<unknown>) => work.then(() => "ran", (error) => error.code);
      const browser = fakeBrowser({
        member: "session-owner",
        onGoto: (url) => {
          held.push([url, Boolean(getSessionLease(connection.id))]);
          others.push(...Object.values(checks("other")).map((check) => settleOther(check())));
        },
      });
      const { opened, fetchImpl } = rtx(browser.open);
      const checks = (holder: string) => ({
        prepare: () => preparePlatformTarget({ targetId: target.id, intent: "browse", holder }, ENV, fetchImpl),
        prepareCurrent: () =>
          prepareCurrentPlatformTarget({ platform: "linkedin", intent: "browse", holder }, ENV, fetchImpl),
        discover: () => discoverAndRegisterPlatformTargets("linkedin", connection.id, ENV, fetchImpl),
      });

      const { error } = await settle<unknown>(checks("first")[first]());

      expect(error).toBeUndefined();
      expect(held).toEqual([
        ["https://www.linkedin.com/feed/", true],
        [SELF, true],
        [BLANK, true],
      ]);
      expect(await Promise.all(others)).toEqual(Array(9).fill("SESSION_LEASE_HELD"));
      expect(opened).toHaveLength(1);
    },
  );

  it("gives a second check of the same holder a tab of its own, and frees the blank one after a failure", async () => {
    const site: Site = { member: "session-owner", delay: 500 };
    const browser = fakeBrowser(site);
    const blank = browser.add(BLANK);
    const { opened, fetchImpl } = rtx(browser.open);
    const { target } = storedTarget();
    const prepare = () =>
      preparePlatformTarget({ targetId: target.id, intent: "browse", holder: "same" }, ENV, fetchImpl);

    const both = await settle(Promise.all([prepare(), prepare()]));

    expect(both.value).toMatchObject([{ verified: true }, { verified: true }]);
    expect(opened).toHaveLength(1);
    const visits = ["https://www.linkedin.com/feed/", SELF, BLANK];
    const own = expect.stringMatching(/^about:blank#signals-check-/);
    expect(browser.tabs.map((tab) => tab.goto.mock.calls.map(([url]) => url))).toEqual([[own, ...visits], visits]);

    // LinkedIn fails: the tab is blank again afterwards, and the next check uses it.
    site.broken = /linkedin/;
    expect((await settle(prepare())).error).toMatchObject({ code: "TARGET_PAGE_UNAVAILABLE" });
    site.broken = undefined;
    blank.goto.mockClear();
    expect((await settle(prepare())).value).toMatchObject({ verified: true });
    expect(blank.goto).toHaveBeenCalledTimes(4);
    expect(opened).toHaveLength(1);
  });

  it("uses every free blank tab, so overlapping checks don't add tabs each time", async () => {
    const browser = fakeBrowser({ member: "session-owner", delay: 500 });
    const { opened, fetchImpl } = rtx(browser.open);
    const { target } = storedTarget();
    const prepare = () =>
      preparePlatformTarget({ targetId: target.id, intent: "browse", holder: "same" }, ENV, fetchImpl);

    for (let round = 0; round < 3; round += 1) {
      const { value } = await settle(Promise.all([prepare(), prepare()]));
      expect(value).toMatchObject([{ verified: true }, { verified: true }]);
      expect(browser.tabs.map((tab) => tab.url())).toEqual([BLANK, BLANK]);
    }
    expect(opened).toHaveLength(2);
    // Never two checks in one tab: each visit ends before the next one begins.
    for (const tab of browser.tabs) {
      const urls = tab.goto.mock.calls.map(([url]) => url);
      expect(urls.filter((url) => url === SELF)).toHaveLength(3);
      expect(urls.join(" ")).not.toMatch(/feed\/ \S*feed\/|me\/ \S*me\//);
    }
  });

  it.each(["/in/me/", "/in/unavailable/", "https://www.linkedin.com/in/me?trk=nav", "https://example.com/in/alice"])(
    "doesn't take the navigation link %s for a member's name",
    async (navProfile) => {
      const browser = fakeBrowser({ member: "session-owner", navProfile });
      const { value } = await settle(
        discoverAndRegisterPlatformTargets("linkedin", undefined, ENV, rtx(browser.open).fetchImpl),
      );
      expect(value?.targets).toEqual([expect.objectContaining({ handle: "/in/session-owner" })]);
    },
  );

  it("says what to do when the stored account has no member name", async () => {
    const browser = fakeBrowser({ member: "session-owner" });
    const { fetchImpl } = rtx(browser.open);
    const connection = ensureBrowserConnection({ sessionName: "signals-publish" });
    // As Validate in Settings stores it when the page names nobody.
    const target = registerPlatformTarget({
      connectionId: connection.id,
      platform: "linkedin",
      kind: "profile",
      name: "LinkedIn (RTX Browser)",
      handle: null,
      source: "browser-session-validation",
    });

    const { error } = await settle(preparePlatformTarget({ targetId: target.id, intent: "publish" }, ENV, fetchImpl));

    expect(error).toMatchObject({ code: "TARGET_ACTIVATION_UNSUPPORTED" });
    expect(error?.message).toMatch(/saved without a member name.*choose Discover for LinkedIn, then Set default/);
    expect(error?.message).not.toMatch(/Sign in as/);
    expect(getSessionLease(connection.id)).toBeUndefined();
  });

  it("agrees with the publish script about sign-in pages and the blank tab", () => {
    const script = readFileSync(".claude/skills/signals-publish/scripts/linkedin-publish.cjs", "utf8");
    const constant = (name: string) => JSON.parse(script.match(new RegExp(`^const ${name} = (.+);$`, "m"))?.[1] ?? "null");
    expect(constant("LINKEDIN_SIGNED_OUT_PATHS")).toEqual(LINKEDIN_SIGNED_OUT_PATHS);
    expect(constant("SIGNALS_BLANK_TAB_URL")).toBe(LINKEDIN_CHECK_TAB_URL);
  });

  it.each(["in/signup-smith", "company/signupgenius", "company/loginradius", "school/login-academy", "showcase/signup-day"])(
    "doesn't take the page /%s/ for a sign-in page",
    (path) => {
      expect(isLinkedInLoggedOutUrl(`https://www.linkedin.com/${path}/`)).toBe(false);
      // Of these, only a company page is taken as a sign of being signed in.
      expect(isLinkedInLoggedInUrl(`https://www.linkedin.com/${path}/`)).toBe(path.startsWith("company/"));
    },
  );

  it("binds a run to the signed-in member, and registers nobody it couldn't read", async () => {
    const browser = fakeBrowser({ member: "session-owner" });
    const person = browser.add("https://www.linkedin.com/in/alice");
    const { fetchImpl } = rtx(browser.open);
    const { value } = await settle(
      prepareCurrentPlatformTarget({ platform: "linkedin", intent: "browse", holder: "run-2" }, ENV, fetchImpl),
    );
    expect(value).toMatchObject({ verifiedHandle: "/in/session-owner" });
    expect(person.goto).not.toHaveBeenCalled();

    resetCoreTables();
    const unread = fakeBrowser({ member: "session-owner", selfLandsOn: SELF });
    const { error } = await settle(
      prepareCurrentPlatformTarget({ platform: "linkedin", intent: "browse", holder: "run-3" }, ENV, rtx(unread.open).fetchImpl),
    );
    expect(error).toMatchObject({ code: "TARGET_IDENTITY_UNREADABLE" });
  });

  it("discovers the signed-in member the same way", async () => {
    const browser = fakeBrowser({ member: "session-owner" });
    const { value } = await settle(
      discoverAndRegisterPlatformTargets("linkedin", undefined, ENV, rtx(browser.open).fetchImpl),
    );
    expect(value?.targets).toEqual([expect.objectContaining({ handle: "/in/session-owner", kind: "profile" })]);

    const { error } = await settle(
      discoverAndRegisterPlatformTargets("linkedin", undefined, ENV, rtx(fakeBrowser({ member: null }).open).fetchImpl),
    );
    expect(error).toMatchObject({ code: "LOGIN_REQUIRED" });
  });
});
