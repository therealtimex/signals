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
import { urlMatchesPlatformHost, withPlatformBrowserPage } from "@/lib/platforms/browser-connection";
import { PlatformTargetError } from "@/lib/platforms/target-errors";
import { readPostPage, type PostPage, type ShownPost, type WantedPost } from "@/lib/platforms/x/post-page";
import { RTX_PUBLISH_SESSION_NAME } from "@/lib/publish/constants";
import { findRtxBrowserSession, listRtxBrowserSessions } from "@/lib/rtx/browser-sessions";
import type { EnvLike } from "@/lib/rtx/env";
import { isPersonInControl } from "@/lib/rtx/resource-teardown";

/** For the page alone, once its tab is there. */
const PAGE_LIMIT_MS = 20_000;
const LOOK_AGAIN_MS = 500;
/** Longer than a read can use the tab. It ends by itself when Signals stops during a read. */
const LEASE_SECONDS = 60;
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

/** Look until the page says the same twice. The second look also proves that nobody moved the tab meanwhile. */
async function watchPage(page: ReadablePage, wanted: WantedPost, stop: AbortSignal): Promise<PostPage | "moved"> {
  const end = Date.now() + PAGE_LIMIT_MS;
  let before: PostPage | null = null;
  // A browser that hangs never answers. The read ends all the same, so that the tab can be left blank.
  const stopped = new Promise<never>((_, reject) => stop.addEventListener("abort", () => reject(stop.reason)));
  stopped.catch(() => undefined);
  for (;;) {
    stop.throwIfAborted();
    const address = page.url();
    // X never leads to another site, so a person has opened that one.
    if (/^https?:/.test(address) && !urlMatchesPlatformHost(address, "x.com")) return "moved";
    const html = await Promise.race([stopped, page.content().catch((error: Error) => {
      if (/navigating|changing the content/i.test(error.message)) return null;
      throw error;
    })]);
    const seen: PostPage = html !== null && page.url() === address ? readPostPage(html, address, wanted) : { state: "loading" };
    if (before?.state === "post" && !["post", "loading"].includes(seen.state)) return "moved";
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
 * Open one published X post in the browser session that published it and read it once, without the X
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
  let isMoved = false;
  const unread = (reason: string, account?: string): BrowserRead => ({ state: "unread", reason, isOpened, ...(account ? { account } : {}) });
  if (!connection || connection.status !== "active") return unread(`Signals no longer uses ${session}, which published the post.`);

  const stopper = new AbortController();
  const stop = stopper.signal;
  // Nothing more goes to RealTimeX once the time is up.
  const ask: typeof fetch = (url, init) => fetchImpl(url, { ...init, signal: stop });
  const findSession = async () => findRtxBrowserSession(await listRtxBrowserSessions(env, ask), connection.sessionName);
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

  const read = async (): Promise<BrowserRead> => {
    try {
      const entry = await findSession();
      if (!entry) return unread(`Signals has no X API access for @${wanted.handle}, and RealTimeX doesn't have ${session}. Connect X in Settings.`);
      if (isPersonInControl(entry)) return unread(taken);
      const url = `https://x.com/${wanted.handle}/status/${wanted.id}`;
      const seen = await withPlatformBrowserPage("x", connection.sessionName, async (page) => {
        isOpened = true;
        const result = await watchPage(page, wanted, stop);
        isMoved = result === "moved";
        return result;
      }, env, ask, { url, stop, isTaken: () => isMoved });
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
      const isTaken = await findSession().then((entry) => !!entry && isPersonInControl(entry), () => false);
      return unread(isTaken ? taken : `Signals couldn't read the post in ${session}. Check that it opens, then try again.`);
    } finally {
      try {
        releaseSessionLease(leaseId);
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
