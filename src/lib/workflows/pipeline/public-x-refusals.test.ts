/**
 * What ends the reading of public X pages (#183). The session, the browser code and the steps are
 * the real ones; only the page of the browser, the clock and the personas are simulated. The page
 * behaves as Chromium does: a refusal without a text makes the load fail, and nothing can be read then.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";

const playwright = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock("playwright", () => ({ chromium: playwright }));

import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity, updateIdentity } from "@/lib/db/queries/identities";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { contacts, platformAccounts, workflowRuns } from "@/lib/db/schema";
import { hydrateXProfilesViaAnonWeb, resetXAnonWebCooldownForTests } from "@/lib/platforms/x/anon-web-transport";
import { PIPELINE_STEP_HANDLERS } from "@/lib/workflows/pipeline/handlers";
import { runPipelineTemplate } from "@/lib/workflows/pipeline/run-pipeline-template";
import type { PipelineRunResult } from "@/lib/workflows/pipeline/types";
import { resetCoreTables } from "@/test/db";
import {
  seedActiveIdentity,
  seedCachedAvatar,
  seedSharedPersona,
  setContactOrdering,
} from "@/test/profile-pipeline-fixture";

type Shown = {
  /** Missing when a script only changes the address, without a page load. */
  status?: number;
  /** Where the tab ends up; the address asked for if missing. */
  url?: string;
  html?: string;
  headers?: Record<string, string>;
  /** X's own notice in the middle of the page. */
  notice?: string;
  /** The script leads here before the page asked for counts as loaded. */
  isAtOnce?: boolean;
  isUnreadable?: boolean;
  /** Another site that the page tries to go to. */
  leadsTo?: string;
};
/** What a page load shows, and then what a script of that page leads to. */
type Load = [Shown] | [Shown, Shown];

/** The connection drops: no answer, and the tab shows Chromium's own page. */
const DROPPED: Shown = { url: "chrome-error://chromewebdata/" };
const SHELL = "<title>X</title><div id=\"react-root\"></div>";
const profile = (handle: string): Shown => ({
  status: 200,
  url: `https://x.com/${handle}`,
  html: `<title>Person (@${handle}) / X</title><link rel="canonical" href="https://x.com/${handle}">
    <script type="application/ld+json">${JSON.stringify({
      "@type": "ProfilePage",
      mainEntity: { "@type": "Person", identifier: handle.replace("person", ""), additionalName: handle, name: "Person" },
    })}</script>`,
});

/** Every page asked for, in order. */
let pages: string[] = [];
let load: (page: number) => Load | undefined;

function openTab() {
  const frame = {};
  const listeners: Array<(response: unknown) => void> = [];
  const onRequest: typeof listeners = [];
  let url = "about:blank";
  let shown: Shown = {};
  let hasFailed = false;

  const show = (next: Shown, asked: string) => {
    if (next.leadsTo) {
      const request = { url: () => next.leadsTo, isNavigationRequest: () => true, frame: () => frame };
      onRequest.forEach((listener) => listener(request));
    }
    shown = next;
    const address = next.url ?? asked;
    const isEmptyRefusal = next.status !== undefined && next.status >= 400 && !next.html;
    const response = next.status === undefined ? null : {
      status: () => next.status, headers: () => next.headers ?? {}, url: () => address,
      request: () => ({ isNavigationRequest: () => true }), frame: () => frame,
    };
    if (response) listeners.forEach((listener) => listener(response));
    url = isEmptyRefusal ? "chrome-error://chromewebdata/" : address;
    return { response, isEmptyRefusal };
  };

  return {
    on: (event: string, listener: (given: unknown) => void) => { (event === "request" ? onRequest : listeners).push(listener); },
    mainFrame: () => frame,
    route: async () => undefined,
    url: () => url,
    goto: async (asked: string) => {
      pages.push(asked);
      const id = /\/i\/user\/(\d+)$/.exec(asked)?.[1];
      const [first, then] = load(pages.length)
        ?? (id ? [{ status: 200, html: SHELL }, profile(`person${id}`)] : [profile(asked.split("/").pop()!)]);
      const { response, isEmptyRefusal } = show(first, asked);
      hasFailed = isEmptyRefusal;
      if (then?.isAtOnce) show(then, asked);
      else if (then) setTimeout(() => show(then, asked), 300);
      if (isEmptyRefusal) throw new Error(`page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE at ${asked}`);
      return response;
    },
    waitForLoadState: async () => undefined,
    content: async () => {
      if (hasFailed || shown.isUnreadable) throw new Error("page.content: Unable to retrieve content because the page is navigating");
      return shown.html ?? "<title>x.com</title>This page isn't working";
    },
    locator: (selector: string) => ({
      first: () => ({
        isVisible: async () => selector.includes("loginButton") || (selector.includes("emptyState") && !!shown.notice),
        textContent: async () => shown.notice ?? null,
      }),
      innerText: async () => shown.html ?? "",
    }),
  };
}

/** Runs on the simulated clock. */
async function timed<T>(work: Promise<T>): Promise<T> {
  let isDone = false;
  const watched = work.finally(() => { isDone = true; });
  while (!isDone) await vi.advanceTimersByTimeAsync(1_000);
  return watched;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  resetXAnonWebCooldownForTests();
  pages = [];
  load = () => undefined;
  playwright.launch.mockImplementation(async () => ({
    newContext: async () => ({ newPage: async () => openTab(), close: async () => undefined }),
    close: async () => undefined,
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const LIMIT_TEXT = "Rate limit exceeded";
const BY_NUMBER: Array<[string, Load, string]> = [
  ["a limit", [{ status: 429, html: LIMIT_TEXT }], "x_web_rate_limited"],
  ["a limit without a text", [{ status: 429 }], "x_web_rate_limited"],
  ["a limit after a redirect", [{ status: 429, url: "https://x.com/person1", html: LIMIT_TEXT }], "x_web_rate_limited"],
  ["a limit on the profile a script leads to", [{ status: 200, html: SHELL }, { status: 429, url: "https://x.com/person1", html: LIMIT_TEXT }], "x_web_rate_limited"],
  ["such a limit without a text", [{ status: 200, html: SHELL }, { status: 429 }], "x_web_rate_limited"],
  ["a bare 403", [{ status: 403, html: "Forbidden" }], "x_web_challenged"],
  ["a 403 without a text", [{ status: 403 }], "x_web_challenged"],
  ["a 403 without a text on the profile a script leads to", [{ status: 200, html: SHELL }, { status: 403 }], "x_web_challenged"],
  ["a bare 403 on the profile a script leads to", [{ status: 200, html: SHELL }, { status: 403, url: "https://x.com/person1", html: SHELL }], "x_web_challenged"],
  ["a 403 before the connection drops", [{ status: 403, html: "Forbidden" }, DROPPED], "x_web_challenged"],
  ["a 403 before the connection drops and nothing can be read", [{ status: 403, html: "Forbidden" }, { ...DROPPED, isUnreadable: true }], "x_web_challenged"],
  ["a login wall", [{ status: 200, html: SHELL }, { status: 200, url: "https://x.com/i/flow/login", html: SHELL }], "x_web_login_wall"],
  ["a way to another site that is not loaded", [{ status: 200, html: SHELL }, { ...DROPPED, leadsTo: "https://verify.example/" }], "x_web_login_wall"],
  ["a challenge", [{ status: 200, html: "Verify you are human" }], "x_web_login_wall"],
];
const BY_HANDLE: Array<[string, Load, string]> = [
  ["a limit", [{ status: 429, html: LIMIT_TEXT }], "x_web_rate_limited"],
  ["a limit without a text", [{ status: 429 }], "x_web_rate_limited"],
  ["a bare 403", [{ status: 403, html: "Forbidden" }], "x_web_challenged"],
  ["a 403 without a text", [{ status: 403 }], "x_web_challenged"],
  ["a limit without a text on the page a script leads to", [{ status: 200, html: SHELL }, { status: 429, isAtOnce: true }], "x_web_rate_limited"],
  ["a 403 without a text on the page a script leads to", [{ status: 200, html: SHELL }, { status: 403, isAtOnce: true }], "x_web_challenged"],
  ["a login wall", [{ status: 200, url: "https://x.com/i/flow/login", html: SHELL }], "x_web_login_wall"],
];

describe("public X pages, read one by one (#183)", () => {
  const read = async (...contacts: string[]) => {
    const outcomes = await timed(hydrateXProfilesViaAnonWeb(
      contacts.map((contact) => /^\d+$/.test(contact)
        ? { userId: contact } : { userId: contact, knownHandle: contact, handleOnly: true }),
      { fetchImpl: fetch, env: {} },
    ));
    return contacts.map((contact) => outcomes.get(contact)!);
  };

  it.each([
    ...BY_NUMBER.map((refusal) => ["a number", ["1", "2", "3"], ...refusal] as const),
    ...BY_HANDLE.map((refusal) => ["a handle", ["person1", "person2", "person3"], ...refusal] as const),
  ])("of contacts known by %s: %s reads no further one after %s", async (_kind, contacts, _case, refusal, reason) => {
    load = () => refusal;

    expect((await read(...contacts)).map((outcome) => outcome.status === "skip" && outcome.reason))
      .toEqual([reason, reason, reason]);
    expect(pages).toHaveLength(1);

    // The next batch, or another press.
    expect(await read("9")).toEqual([
      { status: "skip", reason: "x_web_deferred", detail: { cooldownReason: reason } },
    ]);
    expect(pages).toHaveLength(1);
  });

  it("passes on when X wants to be asked again", async () => {
    load = () => [{ status: 429, html: LIMIT_TEXT, headers: { "retry-after": "90" } }];

    expect(await read("1")).toEqual([
      { status: "skip", reason: "x_web_rate_limited", detail: { retryAfter: 90 } },
    ]);
  });

  it.each<[string, Load, object]>([
    ["is missing", [{ status: 404, html: SHELL, notice: "This account doesn’t exist" }],
      { status: "miss", missStatus: "not_found" }],
    ["is suspended", [{ status: 403, html: SHELL, notice: "Account suspended" }],
      { status: "miss", missStatus: "suspended" }],
    ["is suspended, as its profile says with a 403",
      [{ status: 200, html: SHELL }, { status: 403, url: "https://x.com/person1", html: "Account suspended" }],
      { status: "miss", missStatus: "suspended" }],
    ["is suspended, as only the text of a 403 says", [{ status: 403, html: "Account suspended" }],
      { status: "skip", reason: "x_web_resolve_failed" }],
    ["has a profile behind a 403", [{ status: 403, html: SHELL }, profile("person1")], { status: "hydrated" }],
    ["has a profile that shows nothing yet, with the 403 of the page before",
      [{ status: 403, html: SHELL }, { url: "https://x.com/person1", html: SHELL }],
      { status: "skip", reason: "x_web_parse_failed" }],
  ])("goes on after an account that %s", async (_case, answer, outcome) => {
    load = (page) => page === 1 ? answer : undefined;

    const [first, ...others] = await read("1", "2", "3");

    expect(first).toMatchObject(outcome);
    expect(others).toMatchObject([{ status: "hydrated" }, { status: "hydrated" }]);
    expect(pages).toHaveLength(3);
  });
});

describe("a connection that drops while a script of X leads on (#183)", () => {
  it.each([
    ["a number", ["1", "2", "3"], DROPPED],
    ["a handle", ["person1", "person2", "person3"], { ...DROPPED, isAtOnce: true }],
  ])("is no login wall for a contact known by %s", async (_kind, contacts, dropped) => {
    load = (page) => page === 1 ? [{ status: 200, html: SHELL }, dropped] : undefined;

    const outcomes = await timed(hydrateXProfilesViaAnonWeb(
      contacts.map((contact) => ({
        userId: contact, ...(/^\d+$/.test(contact) ? {} : { knownHandle: contact, handleOnly: true }),
      })),
      { fetchImpl: fetch, env: {} },
    ));

    expect(contacts.map((contact) => outcomes.get(contact))).toMatchObject([
      { status: "skip", reason: "x_web_unavailable" }, { status: "hydrated" }, { status: "hydrated" },
    ]);
    expect(pages).toHaveLength(3);
  });
});

describe("one press over 200 contacts from an archive (#183)", () => {
  let templateId = "";
  let onPersona: (contactId: string) => void | Promise<void>;
  const press = () => timed(runPipelineTemplate({
    templateId, env: {}, waitForCompletion: true,
    input: { batchSize: 50, filters: { platform: "x", maxEnrichmentScore: 40 }, scheduleDrain: true, maxContacts: 200 },
  }));
  const endings = () => db.select().from(workflowRuns).where(eq(workflowRuns.templateId, templateId))
    .orderBy(sql`rowid`).all().map((run) => (JSON.parse(run.result!) as PipelineRunResult).continuation);

  beforeEach(() => {
    resetCoreTables();
    db.delete(platformAccounts).run();
    onPersona = () => undefined;
    vi.stubEnv("SIGNALS_SCHEDULER_ENABLED", "0");
    vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockImplementation(async (ids, ctx) => {
      for (const id of ids) {
        await onPersona(id);
        seedSharedPersona(id);
      }
      return { stepId: ctx.stepId, aborted: false, outcomes: ids.map((contactId) => ({ contactId, status: "generated" })) };
    });
    templateId = createTemplate({
      name: "Contact profile pipeline", description: "", templateType: "enrichment", status: "active", systemPrompt: "",
      config: JSON.stringify({ pipeline: {
        version: 2, planner: "contact_profile", batchSize: 20,
        steps: [
          { id: "hydrate", executor: "code", handler: "hydrate_x_profiles" },
          { id: "persona", executor: "llm", handler: "generate_persona" },
        ],
      } }),
    }).id;
    for (let index = 0; index < 200; index++) {
      const contact = createContact({ name: `X user ${9_000_000 + index}` });
      updateIdentity(seedActiveIdentity(contact.id, { platform: "x" }).id, { platformUserId: String(9_000_000 + index) });
      seedCachedAvatar(contact.id);
      setContactOrdering(contact.id, 10, 1000 + index);
    }
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(BY_NUMBER)("asks for one page when X answers with %s", async (_case, refusal) => {
    load = () => refusal;

    await press();

    expect(pages).toEqual(["https://x.com/i/user/9000000"]);
    expect(endings()).toMatchObject([{ outcome: "stopped", remaining: 150 }]);

    await press();
    expect(pages).toHaveLength(1);
  }, 60_000);

  it("lets a lookup for a named contact go before the personas of a batch that has no more lookups", async () => {
    const [first, named, ...rest] = db.select().from(contacts).orderBy(contacts.updatedAt).all().map(({ id }) => id);
    db.delete(contacts).where(inArray(contacts.id, rest)).run();
    // Not due in the press itself: only X does not know this one yet.
    setContactOrdering(named, 90, 2000);
    seedSharedPersona(named);
    const order: string[] = [];
    let enrich: Promise<unknown> | undefined;
    onPersona = async (contactId) => {
      if (contactId !== first || enrich) return;
      enrich = runPipelineTemplate({ templateId, env: {}, waitForCompletion: true, input: { contactIds: [named] } });
      await vi.waitFor(() => expect(pages).toHaveLength(2), { timeout: 60_000 });
      order.push("persona");
    };

    await press();
    await timed(enrich!);

    expect(pages).toEqual(["https://x.com/i/user/9000000", "https://x.com/i/user/9000001"]);
    expect(order).toEqual(["persona"]);
  }, 60_000);

  it("reads no further page after a login wall for the second account of a contact whose first one was found", async () => {
    // The last contact of the first batch, so nobody after it in that batch meets the wall.
    const last = db.select().from(contacts).orderBy(contacts.updatedAt).all()[49].id;
    createIdentity({ contactId: last, platform: "x", platformUserId: "777", isActive: 1 });
    load = () => pages.at(-1)!.endsWith("/777")
      ? [{ status: 200, html: SHELL }, { status: 200, url: "https://x.com/i/flow/login", html: SHELL }] : undefined;
    // The wait after a refusal ends while this contact's persona is written.
    onPersona = (contactId) => {
      if (contactId === last) vi.setSystemTime(Date.now() + 20 * 60_000);
    };

    await press();

    expect(pages).toHaveLength(51);
    expect(pages.at(-1)).toBe("https://x.com/i/user/777");
    expect(endings()).toMatchObject([{ outcome: "stopped", remaining: 150 }]);
    expect(endings()[0]!.message).toContain("X is not connected, and some profiles could not be read without an account.");
  }, 60_000);
});
