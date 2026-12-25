/**
 * #645: the browser session a Contact Relationship Nurture run browses in.
 *
 * A nurture run reads live profiles in the operator's signed-in `signals-publish` session. Before
 * #645 nothing told the agent so: with no session named, it created its own isolated one, which
 * was not signed in, hit the platform's sign-in wall, and kept running after the run.
 *
 * Signals now checks the session once, at dispatch (`contact-nurture-browser-preflight.ts`, server
 * only), and the brief names it. This module holds only what the brief and client code share: no
 * database or browser access.
 */
import type { PlatformTargetErrorCode } from "@/lib/platforms/target-errors";
import {
  PLATFORM_TARGET_PLATFORMS,
  type PlatformTargetPlatform,
} from "@/lib/platforms/target-identity";
import { RTX_PUBLISH_SESSION_NAME } from "@/lib/publish/constants";

/** Run-config key for the session checked at dispatch. Server-owned: a caller's value is dropped. */
export const CONTACT_NURTURE_BROWSER_TARGET_CONFIG_KEY = "nurtureBrowserTarget";
export const NO_SIGNED_IN_SESSION_ERROR_CODE = "no_signed_in_session";
export const CONTACT_NURTURE_BROWSER_SETTINGS_PATH = "/dashboard/settings?tab=platforms";

/**
 * Checked when the run names neither an acting profile nor a platform. One platform only: rule 8
 * (decision-rule8-645) allows one platform-home navigation per dispatch, so there is no fallback.
 */
export const DEFAULT_NURTURE_BROWSER_PLATFORM: PlatformTargetPlatform = "linkedin";

export type ContactNurtureBrowserTarget = {
  sessionName: string;
  platform: PlatformTargetPlatform;
  targetId: string;
  verifiedHandle: string | null;
  verifiedAt: number;
};

export type ContactNurtureBrowserTargetFailure = {
  code: typeof NO_SIGNED_IN_SESSION_ERROR_CODE;
  /** The preparation's own reason, e.g. `LOGIN_REQUIRED` or `SESSION_LEASE_HELD`. */
  reason: PlatformTargetErrorCode | "SESSION_NOT_APPROVED" | "RTX_NOT_LOOPBACK" | "CHECK_FAILED";
  platform: PlatformTargetPlatform | null;
  sessionName: string;
  message: string;
};

const PLATFORM_LABELS: Record<PlatformTargetPlatform, string> = {
  linkedin: "LinkedIn",
  x: "X",
  facebook: "Facebook",
};

export function isContactNurtureBrowserPlatform(value: unknown): value is PlatformTargetPlatform {
  return typeof value === "string" && (PLATFORM_TARGET_PLATFORMS as readonly string[]).includes(value);
}

export function describeContactNurtureBrowserFailure(
  failure: Pick<ContactNurtureBrowserTargetFailure, "reason" | "platform" | "sessionName">,
): string {
  const label = PLATFORM_LABELS[failure.platform ?? DEFAULT_NURTURE_BROWSER_PLATFORM];
  const session = failure.sessionName;
  const signIn = `Open Settings → Platform connections, sign in to ${label} in ${session}, then dispatch again.`;
  switch (failure.reason) {
    case "SESSION_LEASE_HELD":
      return `No signed-in ${label} session could be checked: the ${session} browser session is in use by another workflow. Nothing needs changing in Settings; dispatch again in a minute.`;
    case "CONNECTION_UNAVAILABLE":
      return `No signed-in ${label} session could be checked: the RealTimeX Browser session ${session} could not be started. Check Settings → Platform connections, then dispatch again.`;
    case "TARGET_IDENTITY_UNREADABLE":
      return `No signed-in ${label} session could be confirmed: ${session} looks signed in, but Signals couldn't read which account it is. Check in ${session} that your own ${label} profile opens, then dispatch again.`;
    case "TARGET_PAGE_UNAVAILABLE":
      return `No signed-in ${label} session could be checked: Signals couldn't use the ${label} page in ${session}. Check that ${label} loads there, then dispatch again.`;
    case "TARGET_NOT_ACTIVE":
    case "TARGET_ACTIVATION_UNSUPPORTED":
      return `No signed-in ${label} session for the acting profile: ${session} is signed in as a different account or the account could not be read. ${signIn}`;
    case "SESSION_NOT_APPROVED":
      return `No signed-in ${label} session for this run: its acting profile is not in ${session}, the only session nurture runs browse in. Choose a ${label} profile from ${session} in Settings → Platform connections, then dispatch again.`;
    case "RTX_NOT_LOOPBACK":
      return `No signed-in ${label} session could be checked: Signals checks ${session} only through a RealTimeX on this computer, and the configured RealTimeX address is not local. Start Signals from RealTimeX on this computer, then dispatch again.`;
    case "CHECK_FAILED":
      return `No signed-in ${label} session could be checked in ${session}: the check did not finish. Check ${session} in Settings → Platform connections, then dispatch again.`;
    case "TARGET_NOT_FOUND":
    case "TARGET_FORGOTTEN":
    case "TARGET_CAPABILITY_UNSUPPORTED":
      // With no platform known (a missing profile on a run that names none), name none.
      return `No signed-in ${failure.platform ? `${label} ` : ""}session for this run: its acting profile is unavailable or cannot browse. Re-discover profiles in Settings → Platform connections, then dispatch again.`;
    default:
      return `No signed-in ${label} session is available in ${session}. ${signIn}`;
  }
}

export function contactNurtureBrowserFailure(
  reason: ContactNurtureBrowserTargetFailure["reason"],
  platform: PlatformTargetPlatform | null,
  sessionName: string = RTX_PUBLISH_SESSION_NAME,
): { ok: false; error: ContactNurtureBrowserTargetFailure } {
  const base = { code: NO_SIGNED_IN_SESSION_ERROR_CODE, reason, platform, sessionName } as const;
  return { ok: false, error: { ...base, message: describeContactNurtureBrowserFailure(base) } };
}

/**
 * The run's platform as both the dispatch check and the brief read it: `targetPlatform`, lowercased,
 * or null when absent. A value the check cannot read (for example `github`) is returned as is; the
 * brief renders it, and the check falls back to LinkedIn without refusing the run.
 */
export function readContactNurturePlatform(config: Record<string, unknown>): string | null {
  return typeof config.targetPlatform === "string" ? config.targetPlatform.toLowerCase() || null : null;
}

export function readContactNurtureBrowserTarget(
  config: Record<string, unknown>,
): ContactNurtureBrowserTarget | null {
  const value = config[CONTACT_NURTURE_BROWSER_TARGET_CONFIG_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const target = value as Record<string, unknown>;
  if (typeof target.sessionName !== "string" || !target.sessionName.trim()) return null;
  if (!isContactNurtureBrowserPlatform(target.platform) || typeof target.targetId !== "string") return null;
  return {
    sessionName: target.sessionName,
    platform: target.platform,
    targetId: target.targetId,
    verifiedHandle: typeof target.verifiedHandle === "string" ? target.verifiedHandle : null,
    verifiedAt: typeof target.verifiedAt === "number" ? target.verifiedAt : 0,
  };
}
