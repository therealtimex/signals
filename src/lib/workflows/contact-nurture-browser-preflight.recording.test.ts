/**
 * #645, decision-rule8-645 addendum 1: what the nurture dispatch check may do in the browser and on
 * the RealTimeX transport. Runs the real preflight (`prepareCurrentPlatformTarget`,
 * `withPlatformBrowserPage`, `probeAuthenticatedPlatformIdentity`) against a recording CDP page and
 * a recording fetch. Allowed, on one platform in `signals-publish` only: A2a open a tab at the home
 * URL, A2b the home navigation, A2c LinkedIn `/in/me/` when the feed shows no handle. LinkedIn is
 * checked only in the tab Signals opened, which ends blank; a tab that was already open is neither
 * read nor navigated (#562). No click, typing, submit or account switch; nothing at all off loopback
 * or in another session.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chromium } from "playwright";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { resetCoreTables } from "@/test/db";
import { verifyContactNurtureBrowserTarget } from "@/lib/workflows/contact-nurture-browser-preflight";

vi.mock("playwright", () => ({ chromium: { connectOverCDP: vi.fn() } }));

const LOOPBACK_ENV = { RTX_APP_ID: "app-645", SERVER_URL: "http://127.0.0.1:3001" };
const FEED = "https://www.linkedin.com/feed/";
const SELF = "https://www.linkedin.com/in/me/";
const BLANK = "about:blank#signals-own-tab";
/** What reaches LinkedIn: a browser never sends the fragment. */
const sent = (url: unknown) => String(url).replace(/#signals-check-[0-9a-f-]{36}$/, "");
const ME_CONTROL = ".global-nav__me";
const ME_LINK = '.global-nav__me a[href*="/in/"]';

/** Any page or locator method whose name could act on the page instead of reading it. */
const ACTING = /click|dblclick|tap|fill|type|press|check|select|hover|drag|focus|dispatch|setInput|keyboard|mouse|submit|evaluate/i;

type Log = string[];

/** Wrap an object so every method call is logged; a method the fake lacks fails the test. */
function recording<T extends object>(target: T, prefix: string, log: Log): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop === "symbol" || prop === "then") return Reflect.get(obj, prop, receiver);
      const value = Reflect.get(obj, prop, receiver) as unknown;
      if (value === undefined) {
        return (..._args: unknown[]) => {
          log.push(`${prefix}${prop}`);
          throw new Error(`unexpected page call ${prefix}${prop}`);
        };
      }
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        log.push(`${prefix}${prop}${prop === "goto" || prop === "locator" ? ` ${String(args[0])}` : ""}`);
        const result = (value as (...a: unknown[]) => unknown).apply(obj, args);
        return result && typeof result === "object" && !(result instanceof Promise)
          ? recording(result as object, `${prefix}${prop}().`, log)
          : result;
      };
    },
  });
}

function linkedInPage(log: Log, opts: { feedShowsHandle: boolean; url?: string }) {
  let current = opts.url ?? FEED;
  const page = {
    url: () => current,
    goto: async (url: string) => {
      current = url;
    },
    waitForURL: async (match: (url: URL) => boolean) => {
      if (current === SELF) current = "https://www.linkedin.com/in/session-owner/";
      if (!match(new URL(current))) throw new Error("URL did not settle");
    },
    locator: (selector: string) => ({
      first: () => ({
        isVisible: async () => selector === ME_CONTROL || (opts.feedShowsHandle && selector === ME_LINK),
        getAttribute: async () => (opts.feedShowsHandle && selector === ME_LINK ? "/in/session-owner" : null),
      }),
    }),
  };
  return recording(page, "page.", log);
}

/** The RealTimeX Browser over CDP: tabs appear only when RealTimeX opens them. */
function fakeBrowser(tabs: object[], log: Log) {
  const browser = {
    contexts: () => [{ pages: () => tabs, on: () => undefined, off: () => undefined }],
    close: async () => undefined,
  };
  vi.mocked(chromium.connectOverCDP).mockImplementation((async (endpoint: unknown) => {
    log.push(`cdp ${String(endpoint)}`);
    return browser as never;
  }) as never);
}

/**
 * Recording transport for RealTimeX. It answers only the three requests the preflight may send, all
 * about `signals-publish`: register it (with no URL, so registering opens no tab), list sessions,
 * and start it at the checked platform's home URL (LinkedIn's feed unless a test says otherwise).
 * Any other method, path, session name or URL is logged as a violation and refused.
 */
function recordingFetch(log: Log, onStart?: (body: Record<string, unknown>) => void, homeUrl: string = FEED) {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    log.push(`rtx ${method} ${url}${body.url ? ` url=${sent(body.url)}` : ""}`);
    const path = url.replace(/^http:\/\/127\.0\.0\.1:3001/, "");
    const allowed =
      (method === "POST" &&
        path === "/cli/create-browser-session" &&
        body.sessionName === "signals-publish" &&
        !Object.hasOwn(body, "url")) ||
      (method === "GET" && path === "/cli/list-browser-sessions?includeReservedSessions=true") ||
      (method === "POST" &&
        path === "/cli/start-browser-session/signals-publish" &&
        sent(body.url) === homeUrl);
    if (!allowed) {
      log.push(`rtx-violation ${method} ${url} ${init?.body ? String(init.body) : ""}`);
      return new Response(JSON.stringify({ success: false, error: "not allowed" }), { status: 500 });
    }
    if (path === "/cli/start-browser-session/signals-publish") onStart?.(body);
    return new Response(
      JSON.stringify({
        success: true,
        sessions: [{ sessionName: "signals-publish", running: true, runtime: { remoteDebugPort: 9645 } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

function transportViolations(log: Log) {
  return log.filter((entry) => entry.startsWith("rtx-violation"));
}

function pageCalls(log: Log) {
  return log.filter((entry) => entry.startsWith("page."));
}

describe("nurture dispatch check: browser and transport operations (#645, rule 8 addendum 1)", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.mocked(chromium.connectOverCDP).mockReset();
  });

  it("A2a + A2b: opens the missing LinkedIn tab at home through loopback RealTimeX, then only reads", async () => {
    const log: Log = [];
    const tabs: object[] = [];
    fakeBrowser(tabs, log);
    const fetchImpl = recordingFetch(log, (body) => {
      tabs.push(linkedInPage(log, { feedShowsHandle: true, url: String(body.url) }));
    });

    const result = await verifyContactNurtureBrowserTarget(
      { config: {}, workflowRunId: "run-a2a" },
      LOOPBACK_ENV,
      fetchImpl,
    );

    expect(result).toMatchObject({ ok: true, target: { sessionName: "signals-publish", platform: "linkedin" } });
    const rtx = log.filter((entry) => entry.startsWith("rtx "));
    expect(rtx.length).toBeGreaterThan(0);
    expect(rtx.every((entry) => entry.includes(" http://127.0.0.1:3001/cli/"))).toBe(true);
    expect(rtx.some((entry) => entry.includes("start-browser-session") && entry.endsWith(`url=${FEED}`))).toBe(true);
    expect(log.filter((entry) => entry.startsWith("cdp "))).toEqual(["cdp http://127.0.0.1:9645"]);
    expect(pageCalls(log).filter((entry) => entry.startsWith("page.goto"))).toEqual([
      `page.goto ${FEED}`,
      `page.goto ${BLANK}`,
    ]);
    expect(pageCalls(log).filter((entry) => ACTING.test(entry))).toEqual([]);
    expect(transportViolations(log)).toEqual([]);
  });

  it("A2c: on a feed with no handle, only adds the LinkedIn /in/me/ read, and never acts on the page", async () => {
    const log: Log = [];
    const inUse: Log = [];
    const tabs: object[] = [linkedInPage(inUse, { feedShowsHandle: false })];
    fakeBrowser(tabs, log);
    const fetchImpl = recordingFetch(log, (body) => {
      tabs.push(linkedInPage(log, { feedShowsHandle: false, url: String(body.url) }));
    });

    const result = await verifyContactNurtureBrowserTarget(
      { config: { targetPlatform: "linkedin" }, workflowRunId: "run-a2c" },
      LOOPBACK_ENV,
      fetchImpl,
    );

    expect(result).toMatchObject({ ok: true, target: { platform: "linkedin", verifiedHandle: "/in/session-owner" } });
    expect(pageCalls(log).filter((entry) => entry.startsWith("page.goto"))).toEqual([
      `page.goto ${FEED}`,
      `page.goto ${SELF}`,
      `page.goto ${BLANK}`,
    ]);
    expect(pageCalls(log).filter((entry) => ACTING.test(entry))).toEqual([]);
    expect(transportViolations(log)).toEqual([]);
    // The LinkedIn tab that was open may be in use: only its address is looked at.
    expect(inUse.filter((entry) => entry !== "page.url")).toEqual([]);
    expect(log.filter((entry) => entry.includes("/cli/start-browser-session"))).toHaveLength(1);
    // One platform: nothing on X.
    expect(log.some((entry) => entry.includes("x.com"))).toBe(false);
  });

  it("compares a configured signals-publish profile with the signed-in one; no activation or switch", async () => {
    const log: Log = [];
    const tabs: object[] = [];
    fakeBrowser(tabs, log);
    const connection = ensureBrowserConnection({ sessionName: "signals-publish", kind: "shared", source: "test" });
    const other = registerPlatformTarget({
      connectionId: connection.id,
      platform: "linkedin",
      kind: "profile",
      name: "Someone else",
      handle: "/in/someone-else",
      source: "test",
    });

    const result = await verifyContactNurtureBrowserTarget(
      { config: { targetId: other.id }, workflowRunId: "run-other" },
      LOOPBACK_ENV,
      recordingFetch(log, (body) => {
        tabs.push(linkedInPage(log, { feedShowsHandle: true, url: String(body.url) }));
      }),
    );

    expect(result).toMatchObject({ ok: false, error: { code: "no_signed_in_session", reason: "TARGET_NOT_ACTIVE" } });
    expect(pageCalls(log).filter((entry) => entry.startsWith("page.goto"))).toEqual([
      `page.goto ${FEED}`,
      `page.goto ${BLANK}`,
    ]);
    expect(pageCalls(log).filter((entry) => ACTING.test(entry))).toEqual([]);
    expect(transportViolations(log)).toEqual([]);
  });

  it("knows the stored member in another spelling of the same name", async () => {
    const log: Log = [];
    const tabs: object[] = [];
    fakeBrowser(tabs, log);
    const connection = ensureBrowserConnection({ sessionName: "signals-publish", kind: "shared", source: "test" });
    const stored = registerPlatformTarget({
      connectionId: connection.id,
      platform: "linkedin",
      kind: "profile",
      name: "Owner",
      handle: "/in/Session%2Downer",
      source: "test",
    });

    const result = await verifyContactNurtureBrowserTarget(
      { config: { targetId: stored.id }, workflowRunId: "run-spelling" },
      LOOPBACK_ENV,
      recordingFetch(log, (body) => {
        tabs.push(linkedInPage(log, { feedShowsHandle: true, url: String(body.url) }));
      }),
    );

    expect(result).toMatchObject({ ok: true, target: { verifiedHandle: "/in/session-owner" } });
  });

  it("never touches a stored profile's own session when it is not signals-publish", async () => {
    const log: Log = [];
    fakeBrowser([], log);
    const fetchImpl = recordingFetch(log);
    const dedicated = ensureBrowserConnection({ sessionName: "dedicated-x", kind: "dedicated", source: "test" });
    const target = registerPlatformTarget({
      connectionId: dedicated.id,
      platform: "x",
      kind: "account",
      name: "@brand",
      handle: "@brand",
      source: "test",
    });

    const result = await verifyContactNurtureBrowserTarget(
      { config: { targetId: target.id }, workflowRunId: "run-dedicated" },
      LOOPBACK_ENV,
      fetchImpl,
    );

    expect(result).toMatchObject({
      ok: false,
      error: { code: "no_signed_in_session", reason: "SESSION_NOT_APPROVED", sessionName: "signals-publish" },
    });
    expect(result.ok ? "" : result.error.message).toMatch(/signals-publish/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(chromium.connectOverCDP).not.toHaveBeenCalled();
  });

  it("sends nothing when the RealTimeX base is off-host, and fails typed", async () => {
    const log: Log = [];
    fakeBrowser([linkedInPage(log, { feedShowsHandle: true })], log);
    const fetchImpl = recordingFetch(log);

    const result = await verifyContactNurtureBrowserTarget(
      { config: {}, workflowRunId: "run-offhost" },
      { RTX_APP_ID: "app-645", SERVER_URL: "http://10.20.30.40:3001" },
      fetchImpl,
    );

    expect(result).toMatchObject({ ok: false, error: { code: "no_signed_in_session", reason: "RTX_NOT_LOOPBACK" } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(chromium.connectOverCDP).not.toHaveBeenCalled();
    expect(log).toEqual([]);
  });
});
