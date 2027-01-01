/**
 * The browser tab of a Contact Web Research run (#947): the real preparation, lease, brief, report and
 * database. Only the browser and RealTimeX are fakes, and the agent here does what its brief says.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chromium } from "playwright";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { browserSessionLeases } from "@/lib/db/schema";
import { acquireSessionLease, getSessionLease } from "@/lib/leases/session-lease";
import { prepareCurrentPlatformTarget } from "@/lib/platforms/platform-target-service";
import { settleAfterStop } from "@/lib/rtx/interrupted-runs";
import {
  buildContactWebResearchBriefSection,
  buildContactWebResearchTemplateConfig,
} from "@/lib/workflows/contact-web-research";
import {
  prepareContactWebResearchTarget,
  type ContactWebResearchPreparedTarget,
} from "@/lib/workflows/contact-web-research-target";
import { giveBackResearchTab, reserveResearchTab } from "@/lib/workflows/contact-web-research-tab";
import { resetCoreTables } from "@/test/db";

vi.mock("playwright", () => ({ chromium: { connectOverCDP: vi.fn() } }));

const NEW_TAB = "file:///Applications/RealTimeX/newtab.html";
const BLANK = "about:blank#signals-own-tab";
const GOOGLE = "https://www.google.com/search?q=alice+example";

/** A browser whose tabs are opened by RealTimeX only, as in the real one. */
function fakeBrowser(signedIn: { linkedin?: string; x?: string } = { linkedin: "session-owner" }) {
  type Listener = (value: unknown) => void;
  const listeners = new Set<Listener>();
  const tabs: ReturnType<typeof makeTab>[] = [];
  let lastId = 0;

  function resolve(target: string): string {
    const url = URL.parse(target);
    if (url?.hostname !== "www.linkedin.com") return target;
    if (!signedIn.linkedin && /^\/(feed|in\/me)/.test(url.pathname)) return `https://www.linkedin.com/login${url.hash}`;
    return url.pathname === "/in/me/" ? `https://www.linkedin.com/in/${signedIn.linkedin}/` : target;
  }

  function makeTab(address: string) {
    const id = `TARGET-${++lastId}`;
    let current = address;
    const frame = { url: () => current };
    const attribute = async (selector: string) =>
      current.startsWith("https://x.com/") && signedIn.x && /href|Profile/i.test(selector) ? `/${signedIn.x}` : null;
    return {
      id,
      url: () => current,
      mainFrame: () => frame,
      on: () => undefined,
      context: () => context,
      goto: vi.fn(async (target: string) => {
        if (!URL.canParse(target)) throw new Error("Cannot navigate to invalid URL");
        current = resolve(target);
      }),
      waitForURL: async (match: (url: URL) => boolean) => {
        if (!match(new URL(current))) throw new Error("Timeout exceeded");
      },
      locator: (selector: string) => {
        const element = { isVisible: async () => false, getAttribute: () => attribute(selector) };
        return { ...element, first: () => element };
      },
    };
  }

  const context = {
    pages: () => tabs,
    on: (_event: string, listener: Listener) => listeners.add(listener),
    off: (_event: string, listener: Listener) => listeners.delete(listener),
    newCDPSession: async (tab: { id: string }) => {
      if (browser.withoutIds) throw new Error("no CDP session");
      return { send: async () => ({ targetInfo: { targetId: tab.id } }), detach: async () => undefined };
    },
  };
  vi.mocked(chromium.connectOverCDP).mockResolvedValue({
    contexts: () => [context],
    close: async () => undefined,
  } as never);

  const open = (url: string) => {
    const tab = makeTab(resolve(url));
    tabs.push(tab);
    listeners.forEach((listener) => listener(tab));
    return tab;
  };
  const browser = { tabs, open, urls: () => tabs.map((tab) => tab.url()), withoutIds: false };
  return browser;
}

/** RealTimeX: it opens the tabs, and says who drives the browser. */
function fakeRealTimeX(browser: ReturnType<typeof fakeBrowser>) {
  const host = { person: false, running: true, refusesTabs: false, opened: [] as string[], answers: Promise.resolve() };
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (String(input).includes("list-browser-sessions")) await host.answers;
    if (String(input).includes("/cli/start-browser-session/") && body.url) {
      if (host.refusesTabs) return Response.json({ success: false, error: "no new tab" }, { status: 503 });
      host.opened.push(body.url);
      browser.open(body.url);
    }
    return Response.json({
      success: true,
      sessions: [{
        sessionName: "signals-publish",
        running: host.running,
        remoteDebugPort: 9223,
        control: { mode: host.person ? "person" : "idle" },
      }],
    });
  }));
  return host;
}

let templateId = "";
let contactId = "";

async function startRun(config: Record<string, unknown> = {}) {
  const runConfig = { ...buildContactWebResearchTemplateConfig(), contactId, ...config };
  const run = createWorkflowRun({
    templateId, workflowType: "enrich", status: "running", trigger: "template", config: JSON.stringify(runConfig),
  });
  const prepared = await prepareContactWebResearchTarget({ config, workflowRunId: run.id });
  if (!prepared.ok) throw new Error(prepared.error.message);
  updateWorkflowRun(run.id, { config: JSON.stringify({ ...runConfig, researchTarget: prepared.target }) });
  return { runId: run.id, target: prepared.target, brief: briefOf(run.id, prepared.target) };
}

function briefOf(workflowRunId: string, researchTarget: ContactWebResearchPreparedTarget) {
  return buildContactWebResearchBriefSection({
    workflowRunId,
    config: {},
    signalsBaseUrl: "http://127.0.0.1:4000",
    context: { contact: getContactById(contactId)!, arppMissing: [], researchTarget },
  });
}

/** The tab an agent works in when it follows step B2, or null when B2 tells it to end the run as failed. */
function tabOfAgent(browser: ReturnType<typeof fakeBrowser>, brief: string) {
  const step = brief.split("\n").find((line) => line.startsWith("B2."))!;
  const id = step.match(/ tab (TARGET-\d+)/)?.[1];
  if (id) return browser.tabs.find((tab) => tab.id === id) ?? null;
  const host = step.match(/whose host (?:is|matches) (\S+)[;.]/)?.[1];
  return browser.tabs.find((tab) => tab.url().startsWith("https:") && new URL(tab.url()).host === host) ?? null;
}

function shortenLimit(limitMs: number) {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === limitMs ? 50 : ms));
}

const report = (runId: string) =>
  invokeAgentTool("complete_workflow_run", { runId, status: "completed", result: { visitedUrls: [] } });

describe("the browser tab of a contact research run", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.stubEnv("RTX_APP_ID", "app-947");
    vi.stubEnv("SERVER_URL", "http://127.0.0.1:3001");
    vi.mocked(chromium.connectOverCDP).mockReset();
    contactId = createContact({ name: "Alice Example" }).id;
    templateId = createTemplate({
      name: "Contact Web Research", templateType: "enrichment", config: JSON.stringify(buildContactWebResearchTemplateConfig()),
    } as never).id;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("lets ten runs work one after the other without an open LinkedIn tab, in the same tab", async () => {
    const browser = fakeBrowser();
    browser.open(NEW_TAB);
    fakeRealTimeX(browser);

    for (let round = 0; round < 10; round += 1) {
      const { runId, brief } = await startRun();
      const tab = tabOfAgent(browser, brief);
      expect(tab, `run ${round + 1} has a tab`).not.toBeNull();
      await tab!.goto("https://www.linkedin.com/in/alice-example/");
      await tab!.goto(GOOGLE);
      // The agent reports the end and doesn't put its tab back.
      await report(runId);
      expect(browser.urls()).toEqual([NEW_TAB, BLANK]);
    }
  });

  it("works for the X account when LinkedIn is signed out", async () => {
    const browser = fakeBrowser({ x: "alice_example" });
    browser.open(NEW_TAB);
    fakeRealTimeX(browser);

    const { target, brief } = await startRun();
    expect(target.platform).toBe("x");
    expect(tabOfAgent(browser, brief)).not.toBeNull();
  });

  it.each([
    ["LinkedIn", { linkedin: "session-owner" }, "https://www.linkedin.com/messaging/thread/example/"],
    ["X", { x: "alice_example" }, "https://x.com/alice_example/status/1"],
  ])("leaves the %s page alone that a person has open", async (_name, signedIn, address) => {
    const browser = fakeBrowser(signedIn);
    browser.open(NEW_TAB);
    const ofPerson = browser.open(address);
    fakeRealTimeX(browser);

    const { runId, brief } = await startRun();
    expect(tabOfAgent(browser, brief)).not.toBe(ofPerson);
    await report(runId);
    expect(ofPerson.goto).not.toHaveBeenCalled();
    expect(ofPerson.url()).toBe(address);
  });

  it("checks X in the open X page when RealTimeX opens no tab for Signals", async () => {
    const browser = fakeBrowser({ x: "alice_example" });
    const open = browser.open("https://x.com/alice_example/status/1");
    fakeRealTimeX(browser).refusesTabs = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    let isDone = false;
    const prepared = prepareCurrentPlatformTarget({ platform: "x", intent: "browse", inOwnTab: true })
      .catch((error: Error) => error)
      .finally(() => { isDone = true; });
    while (!isDone) {
      await vi.advanceTimersByTimeAsync(250);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await prepared).toMatchObject({ platform: "x", verifiedHandle: "@alice_example" });
    expect(open.goto).toHaveBeenCalledOnce();
  });

  const publishLease = () => getSessionLease(ensureBrowserConnection({ sessionName: "signals-publish" }).id);

  it("gives a run with a chosen account a tab, too", async () => {
    const browser = fakeBrowser();
    fakeRealTimeX(browser);
    const target = registerPlatformTarget({
      connectionId: ensureBrowserConnection({ sessionName: "signals-publish" }).id, platform: "linkedin",
      kind: "profile", name: "Session owner", handle: "/in/session-owner", capabilities: ["browse"], source: "test",
    });
    const { target: prepared, brief } = await startRun({ targetId: target.id });
    expect(prepared).toMatchObject({ source: "config", tabId: tabOfAgent(browser, brief)!.id });
  });

  it("keeps the run's tab from Signals' own checks, which get a tab of their own", async () => {
    const browser = fakeBrowser();
    fakeRealTimeX(browser);
    const { runId, brief } = await startRun();
    const tab = tabOfAgent(browser, brief)!;
    await tab.goto(GOOGLE);
    // The same holder is let in, as when the agent renews its lease.
    await prepareCurrentPlatformTarget({
      platform: "linkedin", intent: "browse", holder: `contact-web-research:${runId}`, leaseTtlSeconds: 600,
    });
    expect(browser.urls()).toEqual([GOOGLE, BLANK]);
  });

  it("blanks the tab once: a second report leaves the next run's page alone", async () => {
    const browser = fakeBrowser();
    fakeRealTimeX(browser);
    const first = await startRun();
    await report(first.runId);
    expect(publishLease()).toBeUndefined();
    const second = await startRun();
    expect(second.target.tabId).toBe(first.target.tabId);
    await tabOfAgent(browser, second.brief)!.goto(GOOGLE);
    await report(first.runId);
    expect(browser.urls()).toEqual([GOOGLE]);
    expect(publishLease()?.holder).toContain(second.runId);
  });

  it.each([
    ["a person drives the browser", { person: true }],
    ["the browser is stopped", { running: false }],
  ])("leaves the browser alone at the end when %s", async (_case, state) => {
    const browser = fakeBrowser();
    const host = fakeRealTimeX(browser);
    const { runId, brief } = await startRun();
    await tabOfAgent(browser, brief)!.goto(GOOGLE);
    Object.assign(host, state);
    vi.mocked(chromium.connectOverCDP).mockClear();
    await report(runId);
    expect(browser.urls()).toEqual([GOOGLE]);
    expect(chromium.connectOverCDP).not.toHaveBeenCalled();
    expect(host.opened).toHaveLength(1);
    expect(publishLease()).toBeUndefined();
  });

  it.each(["refuses the connection", "never answers"])("ends the run and frees the session when the browser %s", async (how) => {
    fakeRealTimeX(fakeBrowser());
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { runId } = await startRun();
    vi.mocked(chromium.connectOverCDP).mockImplementation(() =>
      how === "never answers" ? new Promise(() => undefined) : Promise.reject(new Error("refused")));
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const limits = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(Math.min(ms, 50)));
    await report(runId);
    expect(limits).toHaveBeenCalledWith(5_000);
    expect(getWorkflowRun(runId)?.status).toBe("completed");
    expect(publishLease()).toBeUndefined();
  });

  it("names an open tab of the site when the run gets no tab, and leaves none behind", async () => {
    const browser = fakeBrowser();
    browser.withoutIds = true;
    fakeRealTimeX(browser);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { target, brief } = await startRun();
    expect(target.tabId).toBeUndefined();
    expect(browser.urls()).toEqual([BLANK]);
    expect(brief).toContain("whose host is www.linkedin.com, even if a person opened it; if none exists, fail closed");
    expect(brief).toContain("agent-browser --session signals-publish connect");
    expect(brief).not.toContain("signals-publish-research");
  });

  it("ends a run that an earlier version started, without touching its page", async () => {
    const browser = fakeBrowser();
    fakeRealTimeX(browser);
    const { runId, target, brief } = await startRun();
    const { tabId: _tabId, ...older } = target;
    updateWorkflowRun(runId, { config: JSON.stringify({ ...JSON.parse(getWorkflowRun(runId)!.config!), researchTarget: older }) });
    await tabOfAgent(browser, brief)!.goto(GOOGLE);
    await report(runId);
    expect(browser.urls()).toEqual([GOOGLE]);
    expect(getWorkflowRun(runId)?.status).toBe("completed");
    expect(publishLease()).toBeUndefined();
  });

  it("frees the tab that an interrupted start left, when the next run starts", async () => {
    const browser = fakeBrowser();
    fakeRealTimeX(browser);
    const first = await startRun();
    updateWorkflowRun(first.runId, { config: JSON.stringify({ ...JSON.parse(getWorkflowRun(first.runId)!.config!), _startedIn: "an earlier start" }) });
    settleAfterStop();
    const second = await startRun();
    expect(browser.urls().sort()).toEqual([BLANK, `about:blank#signals-run-${second.runId}`]);
    await tabOfAgent(browser, second.brief)!.goto(GOOGLE);
    await report(second.runId);
    await startRun();
    expect(browser.tabs).toHaveLength(2);
  });

  it("leaves a running run its tab when its lease has run out before its agent began", async () => {
    const browser = fakeBrowser();
    fakeRealTimeX(browser);
    const slow = await startRun();
    db.update(browserSessionLeases).set({ expiresAt: 1 }).run();
    const second = await startRun();
    expect(getWorkflowRun(slow.runId)?.status).toBe("running");
    expect(tabOfAgent(browser, slow.brief)!.url()).toBe(`about:blank#signals-run-${slow.runId}`);

    // So the late end of that run can't blank the page of a later one.
    await report(second.runId);
    const third = await startRun();
    expect(third.target.tabId).not.toBe(slow.target.tabId);
    const tab = tabOfAgent(browser, third.brief)!;
    await tab.goto(GOOGLE);
    await report(slow.runId);
    expect(tab.url()).toBe(GOOGLE);
  });

  it("lets a run that ended before its agent began never blank that tab later", async () => {
    const browser = fakeBrowser();
    fakeRealTimeX(browser);
    const first = await startRun();
    updateWorkflowRun(first.runId, { status: "cancelled" });
    db.update(browserSessionLeases).set({ expiresAt: 1 }).run();
    await report((await startRun()).runId);
    const third = await startRun();
    expect(third.target.tabId).toBe(first.target.tabId);
    const tab = tabOfAgent(browser, third.brief)!;
    await tab.goto(GOOGLE);
    // As when somebody cancels that run a second time.
    db.update(browserSessionLeases).set({ expiresAt: 1 }).run();
    await giveBackResearchTab(first.runId);
    expect(tab.url()).toBe(GOOGLE);
  });

  it("leaves the tab alone when something else has the session by the time RealTimeX answers", async () => {
    const browser = fakeBrowser();
    const host = fakeRealTimeX(browser);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { runId, brief } = await startRun();
    const tab = tabOfAgent(browser, brief)!;
    await tab.goto(GOOGLE);
    let answer = () => {};
    host.answers = new Promise<void>((resolve) => { answer = resolve; });
    shortenLimit(5_000);
    await report(runId);
    acquireSessionLease(ensureBrowserConnection({ sessionName: "signals-publish" }).id, { holder: "publish-job:1", intent: "publish" });
    await tab.goto("https://x.com/compose/post");
    vi.mocked(chromium.connectOverCDP).mockClear();
    answer();
    await vi.waitFor(() => expect(chromium.connectOverCDP).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(tab.url()).toBe("https://x.com/compose/post");
  });

  /** Ends the run while RealTimeX is slow. The blanking goes on once the answer is there. */
  async function endSlowly(host: ReturnType<typeof fakeRealTimeX>, runId: string) {
    let answer = () => {};
    host.answers = new Promise<void>((resolve) => { answer = resolve; });
    shortenLimit(5_000);
    await report(runId);
    vi.mocked(AbortSignal.timeout).mockRestore();
    host.answers = Promise.resolve();
    return async () => {
      vi.mocked(chromium.connectOverCDP).mockClear();
      answer();
      await vi.waitFor(() => expect(chromium.connectOverCDP).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
  }

  it("blanks the tabs of slow ends, although the next research run has begun (#948)", async () => {
    const browser = fakeBrowser();
    const host = fakeRealTimeX(browser);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const answers = [];
    for (let count = 0; count < 2; count += 1) {
      const { runId, brief } = await startRun();
      await tabOfAgent(browser, brief)!.goto(GOOGLE);
      answers.push(await endSlowly(host, runId));
    }
    const { brief } = await startRun();
    const tab = tabOfAgent(browser, brief)!;
    await tab.goto(GOOGLE);
    for (const answer of answers) await answer();
    expect(browser.urls()).toEqual([BLANK, BLANK, GOOGLE]);
    expect(tab.url()).toBe(GOOGLE);
  });

  it.each(["is being prepared", "is at work"])("leaves the tab to a later run that has it and %s (#948)", async (when) => {
    const browser = fakeBrowser();
    const host = fakeRealTimeX(browser);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // Its agent ended the run before it opened a page, so this tab is free for a later run.
    const first = await startRun();
    const answer = await endSlowly(host, first.runId);
    await report((await startRun()).runId);
    const next = await startRun();
    expect(next.target.tabId).toBe(first.target.tabId);
    const tab = tabOfAgent(browser, next.brief)!;
    if (when === "is at work") await tab.goto(GOOGLE);
    else updateWorkflowRun(next.runId, { config: "{}" });
    const address = tab.url();
    await answer();
    expect(tab.url()).toBe(address);
  });

  it("leaves the page alone in which Signals checks the sign-in for the next run (#948)", async () => {
    const browser = fakeBrowser({ x: "alice_example" });
    const host = fakeRealTimeX(browser);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const account = registerPlatformTarget({
      connectionId: ensureBrowserConnection({ sessionName: "signals-publish" }).id, platform: "x",
      kind: "profile", name: "@alice_example", handle: "@alice_example", capabilities: ["browse"], source: "test",
    });
    const first = await startRun();
    const tab = tabOfAgent(browser, first.brief)!;
    await tab.goto("https://x.com/bob_example");
    const answer = await endSlowly(host, first.runId);
    // The check reads the first open X page. RealTimeX answers the earlier run in the middle of it.
    const locate = tab.locator;
    let address = "";
    tab.locator = (selector) => {
      const element = locate(selector);
      const getAttribute = async () => {
        if (!address) {
          await answer();
          address = tab.url();
        }
        return element.getAttribute();
      };
      return { ...element, getAttribute, first: () => ({ ...element.first(), getAttribute }) };
    };
    await startRun({ targetId: account.id });
    expect(address).toMatch(/^https:\/\/x\.com\//);
  });

  it("leaves the page alone when the next run has no tab and may use any open page (#948)", async () => {
    const browser = fakeBrowser();
    const host = fakeRealTimeX(browser);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const first = await startRun();
    const profile = "https://www.linkedin.com/in/alice-example/";
    await tabOfAgent(browser, first.brief)!.goto(profile);
    const answer = await endSlowly(host, first.runId);
    browser.withoutIds = true;
    const next = await startRun();
    expect(next.target.tabId).toBeUndefined();
    expect(next.brief).toContain("select the HTTPS content target whose host is www.linkedin.com");
    browser.withoutIds = false;
    await answer();
    expect(browser.urls()).toContain(profile);
  });

  it("starts the run without a tab of its own when RealTimeX never answers", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    shortenLimit(30_000);
    const input = { platform: "linkedin" as const, sessionName: "signals-publish", workflowRunId: "run-1" };
    const env = { RTX_APP_ID: "app-947", SERVER_URL: "http://127.0.0.1:3001" };
    expect(await reserveResearchTab(input, env, () => new Promise<never>(() => undefined))).toBeUndefined();
  });

  it("blanks the tab later when RealTimeX takes its time, without holding up the end", async () => {
    const browser = fakeBrowser();
    const host = fakeRealTimeX(browser);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { runId, brief } = await startRun();
    await tabOfAgent(browser, brief)!.goto(GOOGLE);
    let answer = () => {};
    host.answers = new Promise<void>((resolve) => { answer = resolve; });
    shortenLimit(5_000);
    await report(runId);
    expect(publishLease()).toBeUndefined();
    expect(browser.urls()).toEqual([GOOGLE]);
    answer();
    await vi.waitFor(() => expect(browser.urls()).toEqual([BLANK]));
  });

  it("tells the agent how to stay in its tab, also with an agent-browser that has no pin", async () => {
    const browser = fakeBrowser();
    fakeRealTimeX(browser);
    const { runId, target, brief } = await startRun();
    const address = `about:blank#signals-run-${runId}`;
    expect(browser.urls()).toEqual([address]);
    expect(brief).toContain(`agent-browser --session signals-publish-research --pin-tab tab ${target.tabId}.`);
    expect(brief).toContain(`find the tab at ${address}`);
    expect(brief).toContain("run agent-browser --session signals-publish-research tab <ID> before every open");
    expect(brief).toContain("browser_session_unavailable: the tab of this run is gone");
    // Publishing uses the plain name, and a pin would stay on for it.
    expect(brief).not.toMatch(/--session signals-publish /);
    expect(brief).toContain('exact entry with sessionName "signals-publish"');
  });
});
