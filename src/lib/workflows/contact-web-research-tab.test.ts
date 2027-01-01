/**
 * The browser tab of a Contact Web Research run (#947): the real preparation, lease, brief, report and
 * database. Only the browser and RealTimeX are fakes, and the agent here does what its brief says.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chromium } from "playwright";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import {
  buildContactWebResearchBriefSection,
  buildContactWebResearchTemplateConfig,
} from "@/lib/workflows/contact-web-research";
import {
  prepareContactWebResearchTarget,
  type ContactWebResearchPreparedTarget,
} from "@/lib/workflows/contact-web-research-target";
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
    newCDPSession: async (tab: { id: string }) => ({
      send: async () => ({ targetInfo: { targetId: tab.id } }),
      detach: async () => undefined,
    }),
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
  return { tabs, open, urls: () => tabs.map((tab) => tab.url()) };
}

/** RealTimeX: it opens the tabs, and says who drives the browser. */
function fakeRealTimeX(browser: ReturnType<typeof fakeBrowser>) {
  const host = { person: false, running: true, opensTabs: true, opened: [] as string[] };
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (String(input).includes("/cli/start-browser-session/") && body.url) {
      if (!host.opensTabs) return Response.json({ success: false, error: "no tab" }, { status: 409 });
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
});
