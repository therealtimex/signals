/**
 * #645: the dispatch-time check that a Contact Relationship Nurture run's browser session is signed
 * in. Server only.
 *
 * It runs once per dispatch, before any brief is written or hand-off sent, using the same
 * read-only preparation Contact Web Research uses (`prepareCurrentPlatformTarget`): one platform,
 * always the `signals-publish` session, no account switching. The lease that preparation takes is
 * released as soon as the identity is read: a nurture run waits for operator approval in its
 * thread, and holding the shared session through that wait would block publishing and research.
 *
 * Every way the check can fail — signed out, wrong account, a busy or unstartable session, a
 * RealTimeX that is not on loopback, or any other error — fails the run with
 * `no_signed_in_session` before anything is sent to the agent.
 */
import {
  getBrowserConnectionById,
  resolveTargetById,
  toPlatformTargetView,
} from "@/lib/db/queries/platform-targets";
import {
  prepareCurrentPlatformTarget,
  releasePreparedPlatformTarget,
} from "@/lib/platforms/platform-target-service";
import { isSameLinkedInMember } from "@/lib/platforms/linkedin-member";
import { PlatformTargetError } from "@/lib/platforms/target-errors";
import { normalizePlatformTargetIdentity, type PlatformTargetPlatform } from "@/lib/platforms/target-identity";
import { RTX_PUBLISH_SESSION_NAME } from "@/lib/publish/constants";
import { isLoopbackRtxApiBase, type EnvLike } from "@/lib/rtx/env";
import {
  DEFAULT_NURTURE_BROWSER_PLATFORM,
  contactNurtureBrowserFailure,
  isContactNurtureBrowserPlatform,
  readContactNurturePlatform,
  type ContactNurtureBrowserTarget,
  type ContactNurtureBrowserTargetFailure,
} from "@/lib/workflows/contact-nurture-browser-target";

type PreflightResult =
  | { ok: true; target: ContactNurtureBrowserTarget }
  | { ok: false; error: ContactNurtureBrowserTargetFailure };

function releaseAtOnce(leaseId: string): void {
  try {
    releasePreparedPlatformTarget(leaseId);
  } catch (error) {
    // An expired or stolen lease is already released from this holder's point of view.
    if (!(error instanceof PlatformTargetError)) throw error;
  }
}

function sameIdentity(
  platform: PlatformTargetPlatform,
  expected: { id: string; handle: string | null },
  prepared: { targetId: string; verifiedHandle: string | null },
): boolean {
  if (prepared.targetId === expected.id) return true;
  if (platform === "linkedin") return isSameLinkedInMember(expected.handle, prepared.verifiedHandle);
  const want = normalizePlatformTargetIdentity(platform, expected.handle).handleNormalized;
  const got = normalizePlatformTargetIdentity(platform, prepared.verifiedHandle).handleNormalized;
  return want !== null && want === got;
}

/**
 * Check, once, that `signals-publish` is signed in on the run's one platform, then release the
 * lease. A configured acting profile (`targetId`) must belong to `signals-publish` and be the
 * account signed in there; it is compared, never switched to. With neither a profile nor a platform
 * named, LinkedIn is checked.
 */
export async function verifyContactNurtureBrowserTarget(
  input: { config: Record<string, unknown>; workflowRunId: string },
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<PreflightResult> {
  const holder = `contact-nurture:${input.workflowRunId}`;
  const targetId = typeof input.config.targetId === "string" ? input.config.targetId.trim() : "";
  const runPlatform = readContactNurturePlatform(input.config);
  const configuredPlatform = isContactNurtureBrowserPlatform(runPlatform) ? runPlatform : null;

  let expected: { id: string; handle: string | null } | null = null;
  let platform: PlatformTargetPlatform = configuredPlatform ?? DEFAULT_NURTURE_BROWSER_PLATFORM;

  try {
    if (targetId) {
      const target = resolveTargetById(targetId);
      const targetPlatform = isContactNurtureBrowserPlatform(target?.platform) ? target.platform : configuredPlatform;
      if (!target || target.status !== "active" || !isContactNurtureBrowserPlatform(target.platform)) {
        return contactNurtureBrowserFailure("TARGET_NOT_FOUND", targetPlatform);
      }
      platform = target.platform;
      if (!toPlatformTargetView(target).capabilities.includes("browse")) {
        // As Contact Web Research does: a profile that cannot browse never reaches the browser.
        return contactNurtureBrowserFailure("TARGET_CAPABILITY_UNSUPPORTED", platform);
      }
      const connection = getBrowserConnectionById(target.connectionId);
      if (connection?.sessionName !== RTX_PUBLISH_SESSION_NAME) {
        // Only the operator's signed-in shared session is approved for nurture browsing.
        return contactNurtureBrowserFailure("SESSION_NOT_APPROVED", platform);
      }
      expected = { id: target.id, handle: target.handle };
    }

    if (!isLoopbackRtxApiBase(env)) {
      return contactNurtureBrowserFailure("RTX_NOT_LOOPBACK", platform);
    }

    const prepared = await prepareCurrentPlatformTarget({ platform, intent: "browse", holder }, env, fetchImpl);
    releaseAtOnce(prepared.lease.leaseId);
    const verifiedHandle = prepared.verifiedHandle ?? null;
    if (expected && !sameIdentity(platform, expected, { targetId: prepared.targetId, verifiedHandle })) {
      return contactNurtureBrowserFailure("TARGET_NOT_ACTIVE", platform);
    }
    return {
      ok: true,
      target: {
        sessionName: prepared.sessionName,
        platform,
        targetId: expected?.id ?? prepared.targetId,
        verifiedHandle,
        verifiedAt: Math.floor(Date.now() / 1000),
      },
    };
  } catch (error) {
    // Fail closed: a check that cannot finish is a session Signals could not confirm.
    return contactNurtureBrowserFailure(
      error instanceof PlatformTargetError ? error.code : "CHECK_FAILED",
      platform,
    );
  }
}
