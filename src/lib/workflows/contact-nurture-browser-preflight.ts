/**
 * #645: the dispatch-time check that a Contact Relationship Nurture run's browser session is signed
 * in. Server only.
 *
 * It runs once per dispatch, before any brief is written or hand-off sent, using the same
 * preparation Contact Web Research uses. The lease that preparation takes is released as soon as
 * the identity is read: a nurture run waits for operator approval in its thread, and holding the
 * shared session through that wait would block publishing and research.
 */
import { getPlatformTargetById, resolveTargetById } from "@/lib/db/queries/platform-targets";
import {
  prepareCurrentPlatformTarget,
  preparePlatformTarget,
  releasePreparedPlatformTarget,
} from "@/lib/platforms/platform-target-service";
import { PlatformTargetError } from "@/lib/platforms/target-errors";
import { RTX_PUBLISH_SESSION_NAME } from "@/lib/publish/constants";
import type { EnvLike } from "@/lib/rtx/env";
import {
  UNRESOLVED_PLATFORM_ORDER,
  contactNurtureBrowserFailure,
  isContactNurtureBrowserPlatform,
  type ContactNurtureBrowserTarget,
  type ContactNurtureBrowserTargetFailure,
} from "@/lib/workflows/contact-nurture-browser-target";

function releaseAtOnce(leaseId: string): void {
  try {
    releasePreparedPlatformTarget(leaseId);
  } catch (error) {
    // An expired or stolen lease is already released from this holder's point of view.
    if (!(error instanceof PlatformTargetError)) throw error;
  }
}

/**
 * Check, once, that the session this nurture run will browse in is signed in, then release the
 * lease. A configured acting profile (`targetId`) is checked through its own connection; otherwise
 * the identity signed in to `signals-publish` on the run's platform is read.
 *
 * Errors other than a platform-target refusal propagate: the caller fails the run before dispatch.
 */
export async function verifyContactNurtureBrowserTarget(
  input: { config: Record<string, unknown>; workflowRunId: string },
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<
  { ok: true; target: ContactNurtureBrowserTarget } | { ok: false; error: ContactNurtureBrowserTargetFailure }
> {
  const holder = `contact-nurture:${input.workflowRunId}`;
  const targetId = typeof input.config.targetId === "string" ? input.config.targetId.trim() : "";

  if (targetId) {
    const raw = getPlatformTargetById(targetId);
    const resolved = resolveTargetById(targetId);
    const platform = isContactNurtureBrowserPlatform(resolved?.platform) ? resolved.platform : isContactNurtureBrowserPlatform(raw?.platform) ? raw.platform : null;
    try {
      const prepared = await preparePlatformTarget({ targetId, intent: "browse", holder }, env, fetchImpl);
      releaseAtOnce(prepared.lease.leaseId);
      return {
        ok: true,
        target: {
          sessionName: prepared.sessionName,
          platform: isContactNurtureBrowserPlatform(prepared.platform) ? prepared.platform : (platform ?? "linkedin"),
          targetId: prepared.targetId,
          verifiedHandle: prepared.verifiedHandle ?? null,
          verifiedAt: Math.floor(Date.now() / 1000),
        },
      };
    } catch (error) {
      if (!(error instanceof PlatformTargetError)) throw error;
      const sessionName =
        typeof error.details?.sessionName === "string" ? error.details.sessionName : RTX_PUBLISH_SESSION_NAME;
      return contactNurtureBrowserFailure(error.code, platform, sessionName);
    }
  }

  const configured = isContactNurtureBrowserPlatform(input.config.targetPlatform) ? input.config.targetPlatform : null;
  const platforms = configured ? [configured] : UNRESOLVED_PLATFORM_ORDER;
  for (const platform of platforms) {
    try {
      const prepared = await prepareCurrentPlatformTarget({ platform, intent: "browse", holder }, env, fetchImpl);
      releaseAtOnce(prepared.lease.leaseId);
      return {
        ok: true,
        target: {
          sessionName: prepared.sessionName,
          platform,
          targetId: prepared.targetId,
          verifiedHandle: prepared.verifiedHandle ?? null,
          verifiedAt: Math.floor(Date.now() / 1000),
        },
      };
    } catch (error) {
      if (!(error instanceof PlatformTargetError)) throw error;
      // With no platform named, a signed-out platform means "try the next one".
      if (!configured && error.code === "LOGIN_REQUIRED") continue;
      return contactNurtureBrowserFailure(error.code, platform);
    }
  }
  return contactNurtureBrowserFailure(configured ? "LOGIN_REQUIRED" : "NO_PLATFORM_SIGNED_IN", configured);
}
