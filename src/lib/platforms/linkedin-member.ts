/**
 * Which LinkedIn member the shared browser session is signed in as (#596, #562 part A).
 *
 * The check runs only in Signals' own tab (`withPlatformBrowserPage`). It has four outcomes, each
 * with its own code: not signed in, signed in but the member can't be read, signed in as somebody
 * else, and a page that couldn't be used. Only a member that was read and is the stored one counts
 * as active.
 */
import type { Page } from "playwright";
import {
  getPlatformHomeUrl,
  probeAuthenticatedPlatformIdentity,
  type AuthenticatedPlatformIdentity,
} from "@/lib/platforms/browser-connection";
import { PlatformTargetError } from "@/lib/platforms/target-errors";

const HOME_TIMEOUT_MS = 30_000;
const MEMBER_TIMEOUT_MS = 8_000;

/** Open the home page and read the signed-in member. `page` must be a tab Signals owns. */
export async function readLinkedInMember(page: Page): Promise<AuthenticatedPlatformIdentity> {
  try {
    await page.goto(getPlatformHomeUrl("linkedin"), {
      waitUntil: "domcontentloaded",
      timeout: HOME_TIMEOUT_MS,
    });
  } catch (error) {
    return { loggedIn: false, detectedHandle: null, pageError: linkedInPageError(error) };
  }
  return probeAuthenticatedPlatformIdentity("linkedin", page, MEMBER_TIMEOUT_MS);
}

/** Playwright appends its call log to a message; only the first line says what went wrong. */
function linkedInPageError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0].trim() || "unknown error";
}

export function linkedInLoginRequiredMessage(sessionName: string): string {
  return `LinkedIn isn't signed in in the ${sessionName} browser session. Sign in to LinkedIn there, then try again.`;
}

/** Throws when the page couldn't be used or the signed-in member couldn't be read. */
export function assertLinkedInMemberReadable(
  identity: AuthenticatedPlatformIdentity,
  details: Record<string, unknown> = {},
): void {
  if (identity.pageError) {
    throw new PlatformTargetError(
      "TARGET_PAGE_UNAVAILABLE",
      `Signals couldn't use the LinkedIn page in the browser session (${identity.pageError}). Check that LinkedIn loads there, then try again.`,
      details,
    );
  }
  if (identity.loggedIn && !identity.detectedHandle) {
    throw new PlatformTargetError(
      "TARGET_IDENTITY_UNREADABLE",
      "LinkedIn looks signed in, but Signals couldn't read which member it is. Check in the browser session that your own LinkedIn profile opens, then try again.",
      details,
    );
  }
}

/** `/in/Name`, `in/name/`, a profile URL or a percent-encoded name, as one comparable key. */
function linkedInVanityKey(value: string | null | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  const vanity = raw.replace(/^(?:https?:\/\/[^/]+)?\/?(?:in\/)?/i, "").split(/[/?#]/)[0];
  let decoded = vanity;
  try {
    decoded = decodeURIComponent(vanity);
  } catch {
    // Not percent-encoded: compare it as it is.
  }
  return decoded.normalize("NFC").toLowerCase() || null;
}

export function isSameLinkedInMember(
  stored: string | null | undefined,
  detected: string | null | undefined,
): boolean {
  const key = linkedInVanityKey(stored);
  return key !== null && key === linkedInVanityKey(detected);
}
