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

/** Tried in this order when the run names neither a target nor a platform. */
export const UNRESOLVED_PLATFORM_ORDER: readonly PlatformTargetPlatform[] = ["linkedin", "x"];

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
  reason: PlatformTargetErrorCode | "NO_PLATFORM_SIGNED_IN";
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
  const label = failure.platform ? PLATFORM_LABELS[failure.platform] : "LinkedIn or X";
  const session = failure.sessionName;
  const signIn = `Open Settings → Platform connections, sign in to ${label} in ${session}, then dispatch again.`;
  switch (failure.reason) {
    case "SESSION_LEASE_HELD":
      return `No signed-in ${label} session could be checked: the ${session} browser session is in use by another workflow. Dispatch again in a minute.`;
    case "CONNECTION_UNAVAILABLE":
      return `No signed-in ${label} session could be checked: the RealTimeX Browser session ${session} could not be started. Check Settings → Platform connections, then dispatch again.`;
    case "TARGET_NOT_ACTIVE":
    case "TARGET_ACTIVATION_UNSUPPORTED":
      return `No signed-in ${label} session for the acting profile: ${session} is signed in as a different account or the account could not be read. ${signIn}`;
    case "TARGET_NOT_FOUND":
    case "TARGET_FORGOTTEN":
    case "TARGET_CAPABILITY_UNSUPPORTED":
      return `No signed-in ${label} session for this run: its acting profile is unavailable or cannot browse. Re-discover profiles in Settings → Platform connections, then dispatch again.`;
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
