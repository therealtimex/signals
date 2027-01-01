/** Whether the signed-in browser that a waiting run needs is in use, so that the run goes on waiting (#948). */
import { getBrowserConnectionById, getBrowserConnectionBySessionName, resolveTargetById } from "@/lib/db/queries/platform-targets";
import { isLeasedToAnother } from "@/lib/leases/session-lease";
import { RTX_PUBLISH_SESSION_NAME } from "@/lib/publish/constants";
import { findRtxBrowserSession, listRtxBrowserSessions } from "@/lib/rtx/browser-sessions";
import { isLoopbackRtxApiBase, type EnvLike } from "@/lib/rtx/env";
import { isPersonInControl } from "@/lib/rtx/resource-teardown";
import { withCallTimeout } from "@/lib/rtx/run-thread";
import { isContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { isContactWebResearchTemplateConfig } from "@/lib/workflows/contact-web-research";
import { explicitTargetId } from "@/lib/workflows/contact-web-research-target";
import { isNetworkSnowballTemplateConfig } from "@/lib/workflows/network-snowball";

/** The kinds of runs for which Signals prepares the signed-in browser before it sends them. */
export function needsSignedInBrowser(config: Record<string, unknown>): boolean {
  return (
    isContactWebResearchTemplateConfig(config) ||
    isContactNurtureTemplateConfig(config) ||
    isNetworkSnowballTemplateConfig(config)
  );
}

/**
 * True while Signals has the browser reserved for another run, a publish job or a check, or a person
 * drives it. The run's own lease, left by a start that was interrupted, doesn't count. When RealTimeX
 * doesn't say who drives the browser, the answer is no: the start is tried, and can fail. Only a RealTimeX on
 * this computer is asked.
 */
export async function isBrowserInUse(
  runId: string,
  config: Record<string, unknown>,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  const targetId = isContactWebResearchTemplateConfig(config) ? explicitTargetId(config) : null;
  const target = targetId ? resolveTargetById(targetId) : undefined;
  const connection = target
    ? getBrowserConnectionById(target.connectionId)
    : getBrowserConnectionBySessionName(RTX_PUBLISH_SESSION_NAME);
  if (!connection) return false;
  if (isLeasedToAnother(connection.id, runId)) return true;
  if (!isLoopbackRtxApiBase(env)) return false;
  try {
    const entry = findRtxBrowserSession(await listRtxBrowserSessions(env, withCallTimeout(fetchImpl)), connection.sessionName);
    return entry ? isPersonInControl(entry) : false;
  } catch {
    return false;
  }
}
