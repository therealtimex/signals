/**
 * The browser tab of a Contact Web Research run (#947).
 *
 * Signals takes a tab of its own for the run, leaves it blank for the agent and blanks it again itself
 * when the run ends, whatever page it shows by then. So a run needs no page that is open already, and
 * nothing depends on the agent's last step. The tab keeps its CDP target ID through every navigation.
 */
import { chromium, type Page } from "playwright";
import { db } from "@/lib/db/client";
import { getBrowserConnectionBySessionName } from "@/lib/db/queries/platform-targets";
import { getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { getSessionLease, isLeasedToAnother } from "@/lib/leases/session-lease";
import { LINKEDIN_CHECK_TAB_URL, untilStopped, withPlatformBrowserPage } from "@/lib/platforms/browser-connection";
import { findRtxBrowserSession, listRtxBrowserSessions, resolveRtxDebugPort } from "@/lib/rtx/browser-sessions";
import type { EnvLike } from "@/lib/rtx/env";
import { isPersonInControl } from "@/lib/rtx/resource-teardown";
import { parseWorkflowRunConfig } from "@/lib/rtx/workflow-terminal-lifecycle";
import { CONTACT_WEB_RESEARCH_LEASE_HOLDER_PREFIX, researchTabAddress } from "@/lib/workflows/contact-web-research";
import type { ContactWebResearchTargetPlatform } from "@/lib/workflows/contact-web-research-target";

const RESERVE_LIMIT_MS = 30_000;
/** So long the end of a run waits for its tab to be blank. Signals goes on trying after it. */
const GIVE_BACK_WAIT_MS = 5_000;
const GIVE_BACK_LIMIT_MS = 60_000;

async function readTabId(page: Page): Promise<string> {
  const cdp = await page.context().newCDPSession(page);
  try {
    return (await cdp.send("Target.getTargetInfo")).targetInfo.targetId;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** Call it while the run holds the lease of the session. Without a tab the brief names another way. */
export async function reserveResearchTab(
  input: { platform: ContactWebResearchTargetPlatform; sessionName: string; workflowRunId: string },
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  let isReserved = false;
  const stop = AbortSignal.timeout(RESERVE_LIMIT_MS);
  try {
    return await untilStopped(stop, withPlatformBrowserPage(
      input.platform,
      input.sessionName,
      async (page) => {
        // Left by a start that was interrupted, or by a run that ended before its agent opened a page. A run
        // that is still running keeps its tab, even when its lease has run out: its agent may begin yet.
        for (const left of page.context().pages()) {
          if (!left.url().startsWith(researchTabAddress(""))) continue;
          const leftBy = left.url().slice(researchTabAddress("").length);
          if (leftBy !== input.workflowRunId && getWorkflowRun(leftBy)?.status === "running") continue;
          takeTabFromRun(leftBy);
          await left.goto(LINKEDIN_CHECK_TAB_URL, { timeout: 5_000 }).catch(() => undefined);
        }
        await page.goto(researchTabAddress(input.workflowRunId), { timeout: 5_000 });
        const tabId = await readTabId(page);
        isReserved = true;
        return tabId;
      },
      env,
      fetchImpl,
      { stop, isOurs: () => !isReserved },
    ));
  } catch (error) {
    console.warn(`[contact-web-research] No tab of its own for run ${input.workflowRunId}:`, error);
    return undefined;
  }
}

/** The run's tab, once: a late second report must not blank a tab that the next run has by then. */
function takeTabFromRun(runId: string): { sessionName: string; tabId: string } | null {
  return db.transaction(() => {
    const config = parseWorkflowRunConfig(getWorkflowRun(runId)?.config);
    const { tabId, ...target } = parseWorkflowRunConfig(config.researchTarget);
    if (typeof tabId !== "string" || typeof target.sessionName !== "string") return null;
    updateWorkflowRun(runId, { config: JSON.stringify({ ...config, researchTarget: target }) });
    return { sessionName: target.sessionName, tabId };
  }, { behavior: "immediate" });
}

/**
 * True when somebody else can be at work in the tab of a run that has ended, because RealTimeX took its time:
 * a publish job, say, or the next research run if it has this tab, or has none: then it uses any open page,
 * or Signals is still checking the sign-in for it in one.
 */
function isInOtherHands(tabId: string, sessionName: string, runId: string): boolean {
  const connection = getBrowserConnectionBySessionName(sessionName);
  if (!connection || !isLeasedToAnother(connection.id, runId)) return false;
  const holder = getSessionLease(connection.id)?.holder ?? "";
  if (!holder.startsWith(CONTACT_WEB_RESEARCH_LEASE_HOLDER_PREFIX)) return true;
  const nextRunId = holder.slice(CONTACT_WEB_RESEARCH_LEASE_HOLDER_PREFIX.length);
  const { researchTarget } = parseWorkflowRunConfig(getWorkflowRun(nextRunId)?.config);
  return !researchTarget || (parseWorkflowRunConfig(researchTarget).tabId ?? tabId) === tabId;
}

async function blankTab(
  runId: string,
  { sessionName, tabId }: { sessionName: string; tabId: string },
  stop: AbortSignal,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<void> {
  const sessions = await listRtxBrowserSessions(env, (url, init) => fetchImpl(url, { ...init, signal: stop }));
  const entry = findRtxBrowserSession(sessions, sessionName);
  const port = resolveRtxDebugPort(entry);
  const isRunning = entry?.running || entry?.runtime?.status === "running";
  if (!entry || !isRunning || !port || isPersonInControl(entry)) return;
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: GIVE_BACK_LIMIT_MS });
  try {
    const pages = browser.contexts().flatMap((context) => context.pages());
    const ids = await Promise.all(pages.map((page) => readTabId(page).catch(() => null)));
    const tab = pages[ids.indexOf(tabId)];
    if (tab && !stop.aborted && !isInOtherHands(tabId, sessionName, runId)) await tab.goto(LINKEDIN_CHECK_TAB_URL, { timeout: GIVE_BACK_LIMIT_MS });
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** Blanks the tab of a run that has ended. Call it before its lease is released. It never fails and never waits long. */
export async function giveBackResearchTab(
  runId: string,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  try {
    const tab = takeTabFromRun(runId);
    if (!tab) return;
    const blanked = blankTab(runId, tab, AbortSignal.timeout(GIVE_BACK_LIMIT_MS), env, fetchImpl);
    await untilStopped(AbortSignal.timeout(GIVE_BACK_WAIT_MS), blanked);
  } catch (error) {
    console.warn(`[contact-web-research] Could not blank the tab of run ${runId}:`, error);
  }
}
