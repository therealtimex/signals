/**
 * A post check without X API access (#774): the real check, lease and database, with stand-ins for
 * RealTimeX, its browser and X's page. The page follows the marks the publish scripts use; those for
 * pictures, links and numbers haven't been confirmed on a real page.
 */
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ContentDetailPage from "@/app/dashboard/content/[id]/page";
import { handleCompletePublish } from "@/lib/agent-tools/publish-handlers";
import { encrypt } from "@/lib/auth/crypto";
import { db } from "@/lib/db/client";
import { createContentItem } from "@/lib/db/queries/content";
import { createMediaAsset } from "@/lib/db/queries/media";
import { ensureBrowserConnection, registerPlatformTarget } from "@/lib/db/queries/platform-targets";
import { createPublishJob } from "@/lib/db/queries/publish-jobs";
import { contentActivities, contentPosts, engagementMetrics, platformAccounts } from "@/lib/db/schema";
import { acquireSessionLease, getSessionLease } from "@/lib/leases/session-lease";
import type { PublishJobPayload } from "@/lib/publish/types";
import { buildPublishAgentInitialMessage } from "@/lib/rtx/runtime-sessions";
import { resetCoreTables } from "@/test/db";
import { checkPublishedPost, type PostCheck } from "./check-published-post";

vi.mock("playwright", () => ({ chromium: { connectOverCDP: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  notFound: () => { throw new Error("not found"); },
}));

const ID = "1900000000000000001";
const POST = `https://x.com/brand/status/${ID}`;
const BLANK = "about:blank#signals-own-tab";
const text = "Launch day! https://example.com/launch";

const LINK = '<a href="https://t.co/1" role="link"><span>https://</span>example.com/launch</a>';
const LABELS = "2 replies, 1 repost, 1,234 likes, 3 bookmarks, 250 views";
type Page = { account?: string | null; lang?: string; body?: string; articles?: string };
const article = (o: { handle?: string; id?: string; body?: string; media?: string; labels?: string; quoted?: string } = {}) => `
  <article data-testid="tweet">
    <div data-testid="tweetText">${o.body ?? `Launch day! ${LINK}`}</div>${o.media ?? ""}
    ${o.quoted ? `<div role="link">${o.quoted}</div>` : ""}
    <a href="/${o.handle ?? "Brand"}/status/${o.id ?? ID}" role="link"><time>9:00</time></a>
    <div role="group" aria-label="${o.labels ?? LABELS}"><button data-testid="like">1.2K</button></div>
  </article>`;
const html = ({ account = "Brand", lang = "en", body, articles = article() }: Page = {}) => `<html lang="${lang}"><body>
  ${account ? `<a href="/${account}" data-testid="AppTabBar_Profile_Link">Profile</a>` : ""}
  <div data-testid="primaryColumn">${body ?? articles}</div></body></html>`;

/** X, as the tab shows it: the page for an address, and where X leads instead. */
interface Site {
  html?: string | ((look: number) => string);
  landsOn?: string;
  onLook?: (look: number, tab: { address: string }) => void;
  hangs?: boolean;
}

/** Only what a reader needs. Anything else that is asked of a tab fails the test. */
const refused: string[] = [];
function strict<T extends object>(value: T): T {
  return new Proxy(value, {
    get(target, key) {
      if (key in target || typeof key === "symbol" || key === "then") return Reflect.get(target, key);
      refused.push(String(key));
      throw new Error(`The check used ${String(key)} on a tab`);
    },
  });
}

function browser(site: Site) {
  const loads: string[] = [];
  const tabs: { address: string }[] = [];
  const pages: object[] = [];
  let looks = 0;
  const open = (address: string) => {
    const go = (url: string) => {
      if (url.startsWith("http")) loads.push(url);
      return url.startsWith("http") && site.landsOn ? site.landsOn + new URL(url).hash : url;
    };
    const tab = { address: go(address) };
    const frame = { url: () => tab.address };
    tabs.push(tab);
    pages.push(strict({
      url: () => tab.address,
      mainFrame: () => frame,
      on: () => undefined,
      goto: async (url: string) => { tab.address = go(url); },
      content: async () => {
        if (site.hangs) return new Promise<string>(() => undefined);
        looks += 1;
        site.onLook?.(looks, tab);
        return typeof site.html === "function" ? site.html(looks) : site.html ?? html();
      },
    }));
    return tab;
  };
  const context = { pages: () => pages, on: () => undefined, off: () => undefined };
  vi.mocked(chromium.connectOverCDP).mockResolvedValue({ contexts: () => [context], close: async () => undefined } as never);
  return { loads, tabs, open, looks: () => looks };
}

/** RealTimeX. `session`: what it says about the publishing session, or null for none. */
function realTimeX(x: ReturnType<typeof browser>, session: () => object | null = () => ({})) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname;
    calls.push(path);
    const url = init?.body && JSON.parse(String(init.body)).url;
    if (path.includes("/cli/start-browser-session/") && url) x.open(url);
    const entry = session();
    return Response.json({
      success: true, sessions: entry ? [{ sessionName: "signals-publish", running: true, remoteDebugPort: 9223, ...entry }] : [],
    });
  }));
  return calls;
}

async function publish(payload: Partial<PublishJobPayload> = {}, id = ID) {
  const item = createContentItem({
    body: text, contentType: "post", platformTarget: "x", status: "draft", origin: "authored",
    direction: "outbound", platformAccountId: null, contactId: null,
  });
  const job = createPublishJob({
    contentItemId: item.id, platforms: ["x"],
    payload: { text, mediaAssetIds: [], platforms: ["x"], composedAt: 1, ...payload },
  });
  await handleCompletePublish({ jobId: job.id, platform: "x", success: true, handle: "@Brand", platformPostId: id });
  return item.id;
}

/** Runs a check to its end on fake time, so waiting for a page costs nothing. */
async function check(contentItemId: string, ms = 50_000): Promise<PostCheck> {
  const result = checkPublishedPost({ contentItemId }, "agent");
  await vi.advanceTimersByTimeAsync(ms);
  return result;
}
const run = async (site: Site, payload?: Partial<PublishJobPayload>) => {
  const x = browser(site);
  const calls = realTimeX(x);
  return { x, calls, result: await check(await publish(payload)) };
};
const connection = () => ensureBrowserConnection({ sessionName: "signals-publish" });
const file = (mimeType: string) =>
  createMediaAsset({ filename: "file", storagePath: "file", mimeType, fileSize: 10 }).id;
const connect = (more: Partial<typeof platformAccounts.$inferInsert> = {}) =>
  db.insert(platformAccounts).values({
    id: "api", platform: "x", displayName: "@brand", authType: "oauth",
    credentialsEncrypted: encrypt(JSON.stringify({ accessToken: "token", expiresAt: 4_000_000_000 })), ...more,
  }).run();

describe("a post check without X API access", () => {
  beforeEach(() => {
    resetCoreTables();
    db.delete(platformAccounts).run();
    refused.length = 0;
    vi.stubEnv("RTX_APP_ID", "app-774");
    vi.stubEnv("SERVER_URL", "http://127.0.0.1:3001");
    vi.useFakeTimers();
  });
  afterEach(() => {
    expect(refused).toEqual([]);
    expect(getSessionLease(connection().id)).toBeUndefined();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reads the post once in a tab of its own, and stores what it saw", async () => {
    const x = browser({});
    const others = [x.open("https://x.com/home"), x.open(POST)].map((tab) => ({ tab, address: tab.address }));
    x.loads.length = 0;
    realTimeX(x);
    const id = await publish();

    const result = await check(id);

    expect(result).toMatchObject({
      readIn: "browser", askedAs: "@brand", read: true,
      live: { state: "right" }, text: { state: "right" }, media: { state: "right" }, links: { state: "right" },
      linkTargets: [{ url: "https://example.com/launch" }],
      numbers: { likes: 1234, replies: 2, reposts: 1, quotes: null, bookmarks: 3, views: 250 },
      notReportedByX: ["quotes"],
    });
    expect(x.loads).toEqual([expect.stringMatching(`^${POST}#signals-check-`)]);
    others.forEach(({ tab, address }) => expect(tab.address).toBe(address));
    expect(x.tabs[2].address).toBe(BLANK);
    expect(db.select().from(engagementMetrics).all()).toEqual([expect.objectContaining({ likes: 1234, impressions: 250 })]);
    const page = renderToStaticMarkup(await ContentDetailPage({ params: Promise.resolve({ id }) }));
    expect(page).toContain("in the RealTimeX Browser as @brand");
    expect(page).toContain("Not read");
    expect(page).not.toContain("Not reported by X");
  });

  it("uses its blank tab again, with one page load for each check, and does nothing in between", async () => {
    const { x, calls } = await run({});
    const [{ contentItemId }] = db.select().from(contentPosts).all();
    const before = calls.length;
    await vi.advanceTimersByTimeAsync(24 * 3600_000);
    expect(calls).toHaveLength(before);
    await check(contentItemId);
    expect(x.tabs).toHaveLength(1);
    expect(x.loads).toHaveLength(2);
    expect(x.loads[1]).toBe(POST);
  });

  it("asks the API and no browser when the account has API access", async () => {
    const x = browser({});
    connect();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ title: "Down" }, { status: 503 })));
    expect(await check(await publish())).toMatchObject({ readIn: "api", live: { state: "not_checked" } });
    expect(x.loads).toEqual([]);
  });

  it.each([
    ["has to be connected again", { status: "needs_reauth" as const }, /has to be connected to X again/],
    ["has a sign-in that can't be read", { credentialsEncrypted: "broken" }, /can't use the stored sign-in/],
  ])("reads in the browser when the account %s, and says so", async (_, more, note) => {
    connect(more);
    const { result } = await run({});
    expect(result).toMatchObject({ read: true, readIn: "browser", note: expect.stringMatching(note) });
  });

  it.each<[string, Site, RegExp, string | null]>([
    ["another account is signed in", { html: html({ account: "Other" }) }, /published by @brand, but @other is signed in/, "@other"],
    ["nobody is signed in", { landsOn: "https://x.com/i/flow/login" }, /Nobody is signed in to X/, null],
    ["X shows the post to a visitor", { html: html({ account: null }).replace("<body>", '<body><a data-testid="loginButton">Log in</a>') }, /Nobody is signed in/, null],
    ["X asks for a security check", { landsOn: "https://x.com/account/access" }, /security check/, null],
    ["X leads to another post", { landsOn: "https://x.com/brand/status/5" }, /showed another page instead/, null],
    ["the page holds only another post", { html: html({ articles: article({ id: "5" }) }) }, /didn't show the post within 20 seconds/, null],
    ["somebody else's post has the ID", { html: html({ articles: article({ handle: "other" }) }) }, /didn't show the post/, null],
    ["another post quotes it", { html: html({ articles: article({ id: "5", quoted: `<a href="/brand/status/${ID}"><time>8:00</time></a>` }) }) }, /didn't show the post/, null],
    ["the page shows an error", { html: html({ body: "Something went wrong. Try reloading." }) }, /showed an error instead/, null],
    ["the tab can't be read", { onLook: () => { throw new Error("net::ERR_FAILED"); } }, /couldn't read the post in/, null],
    ["the message is in another language", { html: html({ lang: "vi", body: "Trang này không tồn tại." }) }, /didn't show the post/, null],
    ["a message is about another post", { html: html({ articles: `${article({ id: "5" })} This Post doesn't exist` }) }, /didn't show the post/, null],
    ["the browser hangs", { hangs: true }, /didn't answer within 45 seconds/, null],
  ])("says so when %s, and stores no numbers", async (_, site, detail, askedAs) => {
    const x = browser(site);
    realTimeX(x);
    const id = await publish();
    const result = await check(id);
    expect(result).toMatchObject({
      read: false, readIn: "browser", askedAs, numbers: null,
      live: { state: "not_checked", detail: expect.stringMatching(detail) }, text: { state: "not_checked" },
    });
    expect(x.loads).toHaveLength(1);
    expect(db.select().from(engagementMetrics).all()).toEqual([]);
    expect(db.select().from(contentActivities).all()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(x.tabs.map((tab) => tab.address)).toEqual([BLANK]);
  });

  it("ends when RealTimeX hangs, and asks for nothing more afterwards", async () => {
    const x = browser({});
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((input: string, init?: RequestInit) => new Promise((_, reject) => {
      calls.push(input);
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      if (init?.signal?.aborted) reject(new Error("aborted"));
    })));
    const result = await check(await publish(), 45_000);
    expect(result.live.detail).toMatch(/didn't answer within 45 seconds/);
    const before = calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls.length - before).toBeLessThanOrEqual(1);
    expect(x.tabs).toEqual([]);
  });

  it("doesn't call a post deleted that X may only hide", async () => {
    const { result } = await run({ html: html({ body: "Hmm...this page doesn’t exist. Try searching." }) });
    expect(result).toMatchObject({ read: false, askedAs: "@brand", live: { state: "not_right" }, numbers: null });
    expect(result.live.detail).toContain("A deleted post and one that X hides look the same.");
  });

  it.each<[string, Site]>([
    ["site", { onLook: (_, tab) => { tab.address = "https://example.com/"; } }],
    ["address", { onLook: (look, tab) => { if (look === 2) tab.address = "https://x.com/brand/status/5"; } }],
    ["account", { html: (look) => html({ account: look === 1 ? "Brand" : "Other" }) }],
  ])("uses nothing when the %s changed before the second look, and leaves the tab alone", async (_, site) => {
    const { x, result } = await run(site);
    expect(result).toMatchObject({ read: false, live: { detail: expect.stringContaining("showed something else") } });
    expect(x.tabs[0].address).not.toBe(BLANK);
    expect(db.select().from(engagementMetrics).all()).toEqual([]);
  });

  it("waits for a page that is still filling", async () => {
    const { x, result } = await run({ html: (look) => (look < 4 ? "<html><body></body></html>" : html()) });
    expect(result.read).toBe(true);
    expect(x.looks()).toBe(5);
  });

  it.each([
    ["a publish job", "agent:1", /A publish job or another run is using/],
    ["another check", "post-check:1", /Another check is using/],
  ])("leaves the session to %s", async (_, holder, detail) => {
    const x = browser({});
    const calls = realTimeX(x);
    const lease = acquireSessionLease(connection().id, { holder });
    const result = await check(await publish(), 0);
    expect(result).toMatchObject({ askedAs: null, live: { state: "not_checked", detail: expect.stringMatching(detail) } });
    expect(result.readIn).toBeUndefined();
    expect(calls).toEqual([]);
    expect(getSessionLease(connection().id)?.leaseId).toBe(lease.leaseId);
    db.run("delete from browser_session_leases");
  });

  it("creates no session, and takes none from a person, also not during the read", async () => {
    const x = browser({ onLook: () => { throw new Error("Target closed"); } });
    const calls = realTimeX(x, () => null);
    const id = await publish();
    expect((await check(id)).live.detail).toContain('doesn\'t have the browser session "signals-publish"');
    expect(calls).toEqual(["/cli/list-browser-sessions"]);
    realTimeX(x, () => ({ control: { mode: "person" } }));
    expect((await check(id)).live.detail).toContain("A person has taken over");
    expect(x.loads).toEqual([]);
    realTimeX(x, () => ({ control: { mode: x.looks() ? "person" : "idle" } }));
    expect(await check(id)).toMatchObject({ readIn: "browser", live: { detail: expect.stringContaining("A person has taken over") } });
  });

  it("opens nothing in a Dev app", async () => {
    vi.stubEnv("SIGNALS_INSTANCE", "dev");
    const { x, result } = await run({});
    expect(result.live).toEqual({ state: "not_checked", detail: expect.stringContaining("Signals Dev app") });
    expect(x.tabs).toEqual([]);
  });

  it("reads in the session of the profile that published", async () => {
    const x = browser({});
    const calls = realTimeX(x);
    const id = await publish();
    const own = ensureBrowserConnection({ sessionName: "brand-only", kind: "dedicated" });
    const target = registerPlatformTarget({ connectionId: own.id, platform: "x", kind: "account", name: "@brand", handle: "@brand", source: "test" });
    db.update(contentPosts).set({ targetId: target.id }).run();
    expect((await check(id)).live.detail).toContain('the browser session "brand-only"');
    expect(calls).toEqual(["/cli/list-browser-sessions"]);
  });

  const photo = '<div data-testid="tweetPhoto"><img alt="5 likes"></div>';
  it.each<[string, Parameters<typeof article>[0], Partial<PublishJobPayload>, Partial<Record<"text" | "media" | "links", string>>]>([
    ["other words", { body: `Lunch day! ${LINK}` }, {}, { text: "not_right", links: "right" }],
    ["fewer words", { body: "Launch" }, {}, { text: "not_right", links: "not_checked" }],
    ["a link without its address", { body: 'Launch day! <a href="https://t.co/1">example.com/lau…</a>' }, {}, { text: "not_checked", links: "not_checked" }],
    ["no link", { body: "Launch day!" }, {}, { text: "not_checked", links: "not_checked" }],
    ["emoji and line breaks", { body: 'Hi <img alt="🚀">\nall' }, { text: "Hi 🚀\nall" }, { text: "right" }],
    ["another emoji", { body: "Hi all" }, { text: "Hi 🚀 all" }, { text: "not_checked" }],
    ["a long text cut short", { body: "word ".repeat(50) }, { text: "word ".repeat(80) }, { text: "not_checked" }],
    ["no text at all", { body: "" }, {}, { text: "not_checked" }],
    ["the picture that was sent", { media: photo }, { mediaAssetIds: ["photo"] }, { media: "right" }],
    ["no picture", {}, { mediaAssetIds: ["photo"] }, { media: "not_checked" }],
    ["a picture in the quoted post only", { quoted: photo }, { mediaAssetIds: ["photo"] }, { media: "not_checked" }],
    ["the video that was sent", { media: '<div data-testid="tweetPhoto"><div data-testid="videoPlayer"></div></div>' }, { mediaAssetIds: ["video"] }, { media: "right" }],
  ])("judges %s", async (_, shown, payload, states) => {
    const mediaAssetIds = payload.mediaAssetIds?.map((kind) => file(kind === "photo" ? "image/png" : "video/mp4")) ?? [];
    const { result } = await run({ html: html({ articles: article(shown) }) }, { ...payload, mediaAssetIds });
    for (const [part, state] of Object.entries(states)) expect(result[part as "text"], result[part as "text"].detail).toMatchObject({ state });
  });

  it.each<[string, Page, object, RegExp | null]>([
    ["shortened", { articles: article({ labels: "1.2K likes, 0 replies" }) }, { likes: null, replies: 0, reposts: null, views: null }, /only rounded: likes \(1\.2K\)/],
    ["in another language", { lang: "de" }, { likes: null, replies: null, views: null }, /isn't in English/],
    ["in two versions", { articles: article({ labels: "5 likes" }).replace('data-testid="like"', 'data-testid="like" aria-label="6 Likes. Like"') }, { likes: null }, null],
  ])("doesn't guess numbers that are %s", async (_, shown, numbers, note) => {
    const { result } = await run({ html: html(shown) });
    expect(result).toMatchObject({ read: true, text: { state: "right" }, numbers });
    if (note) expect(result.note).toMatch(note);
  });
});

describe("what the publishing agent is told", () => {
  it.each([
    ["job message", () => buildPublishAgentInitialMessage({ jobId: "job", contentItemId: "item", title: null, platforms: ["x"], signalsBaseUrl: "http://127.0.0.1:3010" }), "Release the lease"],
    ["publish skill", () => readFileSync(".claude/skills/signals-publish/SKILL.md", "utf8"), "targets release --lease"],
  ])("the %s has the lease released before the check", (_, read, release) => {
    const told = read();
    expect(told).toContain(release);
    expect(told.indexOf(release)).toBeLessThan(told.indexOf("check_published_post"));
  });
});
