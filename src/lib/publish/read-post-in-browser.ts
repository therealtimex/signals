import { nanoid } from "nanoid";
import {
  ensureBrowserConnection,
  getBrowserConnectionById,
  getBrowserConnectionBySessionName,
  resolveTargetById,
} from "@/lib/db/queries/platform-targets";
import { sleep } from "@/lib/browser/anti-detection";
import { ExternalEffectDeniedError } from "@/lib/instance/guard";
import { acquireSessionLease, releaseSessionLease } from "@/lib/leases/session-lease";
import { untilStopped, urlMatchesPlatformHost, withPlatformBrowserPage } from "@/lib/platforms/browser-connection";
import { PlatformTargetError } from "@/lib/platforms/target-errors";
import { placeOf, readPostPage, type PostPage, type ShownPost, type WantedPost } from "@/lib/platforms/x/post-page";
import { RTX_PUBLISH_SESSION_NAME } from "@/lib/publish/constants";
import { findRtxBrowserSession, listRtxBrowserSessions } from "@/lib/rtx/browser-sessions";
import type { EnvLike } from "@/lib/rtx/env";
import { isPersonInControl } from "@/lib/rtx/resource-teardown";

/** For the page alone, once its tab is there. */
const PAGE_LIMIT_MS = 20_000;
const LOOK_AGAIN_MS = 500;
/**
 * Longer than the tab can be in use: 45 seconds for the read, then 5 to look for a late tab and 5 to blank
 * it. The lease ends by itself when Signals stops during a read, or when a tab can still open.
 */
const LEASE_SECONDS = 90;
const HOLDER = "post-check:";

export type BrowserRead =
  | ShownPost
  | { state: "missing"; account: string }
  /** `isOpened`: whether the post's page was opened. `account`: who is signed in there, if that was read. */
  | { state: "unread"; reason: string; isOpened: boolean; account?: string };

/** The page a check may use. It has nothing that clicks, types or runs code in the page. */
interface ReadablePage {
  url(): string;
  content(): Promise<string>;
}

const FINAL = new Set<PostPage["state"]>(["post", "missing", "other_account", "signed_out", "challenge"]);
const essence = (page: PostPage) =>
  JSON.stringify([page.state, "account" in page && page.account, page.state === "post" && [page.tweet.text, page.media]]);

/**
 * Whether the tab is still Signals' own. Once it has been at the post, only X's own sign-in and security
 * pages can follow; any other address, X's start page too, counts as used by somebody, even if X led there.
 * Before that, X can have led to its start page or to one other page.
 */
function watchTab(wanted: WantedPost) {
  let wasAtPost = false;
  let ledTo: string | null = null;
  return (address: string): boolean => {
    // The browser's own pages: blank, or the one it shows when a load fails.
    if (/^(about:blank|chrome-error:)/.test(address)) return true;
    const place = placeOf(address, wanted);
    wasAtPost ||= place === "post";
    if (place === "start" ? !wasAtPost : place !== "elsewhere") return true;
    if (wasAtPost || !urlMatchesPlatformHost(address, "x.com")) return false;
    ledTo ??= address;
    return address === ledTo;
  };
}

/** Look until the page says the same twice. The second look also proves that nobody moved the tab meanwhile. */
async function watchPage(
  page: ReadablePage, wanted: WantedPost, isOurs: (address: string) => boolean, stop: AbortSignal
): Promise<PostPage | "moved"> {
  const end = Date.now() + PAGE_LIMIT_MS;
  let before: PostPage | null = null;
  for (;;) {
    stop.throwIfAborted();
    const address = page.url();
    if (!isOurs(address)) return "moved";
    const html = await untilStopped(stop, page.content().catch((error: Error) => {
      if (/navigating|changing the content/i.test(error.message)) return null;
      throw error;
    }));
    if (!isOurs(page.url())) return "moved";
    const seen: PostPage = html !== null && page.url() === address ? readPostPage(html, address, wanted) : { state: "loading" };
    if (before?.state === "post" && seen.state === "other_account") return "moved";
    if (FINAL.has(seen.state)) {
      if (before && essence(before) === essence(seen)) return seen;
      before = seen;
    }
    if (Date.now() >= end) return FINAL.has(seen.state) ? { state: "loading" } : seen;
    await sleep(LOOK_AGAIN_MS);
  }
}

function connectionOf(targetId: string | null) {
  const target = targetId ? resolveTargetById(targetId) : undefined;
  if (target) return getBrowserConnectionById(target.connectionId);
  return getBrowserConnectionBySessionName(RTX_PUBLISH_SESSION_NAME)
    ?? ensureBrowserConnection({ sessionName: RTX_PUBLISH_SESSION_NAME, kind: "shared", source: "post-check" });
}

/**
 * Open one published X post in the browser session that Signals publishes with and read it once, without the X
 * API. Only for a check that a person or an agent asked for. It uses a tab of Signals' own, loads no
 * other page, changes nothing and never takes the session away from somebody else.
 */
export async function readPostInBrowser(
  wanted: WantedPost,
  targetId: string | null,
  /** For everything, the start of the browser included. */
  limitMs: number,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<BrowserRead> {
  const connection = connectionOf(targetId);
  const session = `the browser session "${connection?.sessionName ?? RTX_PUBLISH_SESSION_NAME}"`;
  let isOpened = false;
  const unread = (reason: string, account?: string): BrowserRead => ({ state: "unread", reason, isOpened, ...(account ? { account } : {}) });
  if (!connection || connection.status !== "active") return unread(`Signals no longer uses ${session}, which published the post.`);

  const stopper = new AbortController();
  const stop = stopper.signal;
  // Nothing more goes to RealTimeX once the time is up.
  const ask: typeof fetch = (url, init) => fetchImpl(url, { ...init, signal: stop });
  const findSession = async () => findRtxBrowserSession(await listRtxBrowserSessions(env, ask), connection.sessionName);
  const isWithPerson = async () => {
    const entry = await findSession();
    return !!entry && isPersonInControl(entry);
  };
  const taken = `A person has taken over ${session}. Check the post again when they have handed it back.`;

  let leaseId: string;
  try {
    ({ leaseId } = acquireSessionLease(connection.id, {
      holder: `${HOLDER}${nanoid()}`, intent: "browse", ttlSeconds: LEASE_SECONDS,
    }));
  } catch (error) {
    if (!(error instanceof PlatformTargetError)) throw error;
    const user = String(error.details?.holder ?? "").startsWith(HOLDER) ? "Another check" : "A publish job or another run";
    return unread(`${user} is using ${session}. Try again when it is done.`);
  }

  const couldNotRead = `Signals couldn't read the post in ${session}. Check that it opens, then try again.`;
  const read = async (): Promise<BrowserRead> => {
    let canTabStillOpen = false;
    try {
      const entry = await findSession();
      if (!entry) return unread(`Signals has no X API access for @${wanted.handle}, and RealTimeX doesn't have ${session}. Connect X in Settings.`);
      if (isPersonInControl(entry)) return unread(taken);
      const url = `https://x.com/${wanted.handle}/status/${wanted.id}`;
      const isOurs = watchTab(wanted);
      let isLeftAlone = false;
      const seen = await withPlatformBrowserPage("x", connection.sessionName, async (page) => {
        isOpened = true;
        const result = await watchPage(page, wanted, isOurs, stop).catch(() => "unreadable" as const);
        isLeftAlone = result === "moved";
        // Asked again before anything is used: a person can have taken over during the read.
        if (await isWithPerson()) {
          isLeftAlone = true;
          return "taken" as const;
        }
        return result;
      }, env, ask, { url, stop, isOurs: (address) => !isLeftAlone && isOurs(address) });
      if (seen === "taken") return unread(taken);
      if (seen === "unreadable") return unread(couldNotRead);
      if (seen === "moved") return unread("The tab showed something else before the check was done, so nothing from it was used.");
      switch (seen.state) {
        case "post":
        case "missing":
          return seen as BrowserRead;
        case "other_account":
          return unread(`The post was published by @${wanted.handle}, but @${seen.account} is signed in to X in ${session}.`, seen.account);
        case "signed_out":
          return unread(`Nobody is signed in to X in ${session}. Sign in there, then check again.`);
        case "challenge":
          return unread(`X asks for a security check in ${session}. Complete it there, then check again.`);
        case "elsewhere":
          return unread("The tab showed another page instead of the post.");
        case "error":
          return unread("X's page showed an error instead of the post.");
        default:
          return unread(`X's page didn't show the post within ${PAGE_LIMIT_MS / 1000} seconds.`);
      }
    } catch (error) {
      if (error instanceof ExternalEffectDeniedError) return unread(`This is a Signals Dev app, which may not use ${session}.`);
      canTabStillOpen = error instanceof PlatformTargetError && error.details?.canStillOpen === true;
      return unread((await isWithPerson().catch(() => false)) ? taken : couldNotRead);
    } finally {
      try {
        if (!canTabStillOpen) releaseSessionLease(leaseId);
      } catch {
        // It ran out, so it is free already.
      }
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<BrowserRead>((resolve) => {
    timer = setTimeout(() => {
      stopper.abort();
      resolve(unread(`The browser didn't answer within ${Math.round(limitMs / 1000)} seconds.`));
    }, limitMs);
  });
  return Promise.race([read(), limit]).finally(() => clearTimeout(timer));
}
