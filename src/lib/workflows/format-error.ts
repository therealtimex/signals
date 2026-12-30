/**
 * Transforms raw workflow error strings into user-friendly messages.
 * Raw errors are preserved for debugging via `title` hover tooltips.
 *
 * Pattern ordering matters: prefix-anchored patterns (^Failed, ^Sync) come
 * before unanchored content patterns (Rate limited, No credentials) so that
 * composite messages like "Failed to enrich @user: Rate limited..." match
 * the outer wrapper first, with the inner message formatted recursively.
 */

import { parseNavigationDenial } from "@/lib/browser/navigation-blocked";
import { PRIVATE_SEARCH_ERROR, PRIVATE_SEARCH_TEXT } from "@/lib/privacy/private-search-text";

export interface FormattedError {
  title: string;
  detail?: string;
  category: string;
  /** Present for a website the browser connection isn't allowed to open (#547). */
  recovery?: { kind: "allow_origin"; origin: string };
}

/**
 * What the server resolved about the run's browser session, for a `navigation_blocked` error.
 * RealTimeX's plain denial text doesn't name the session, so the caller supplies it.
 */
export type FormatErrorContext = {
  navigation?: { sessionName: string | null; managed: boolean };
};

/** What a message inside another one says, whole: its remedy often stands in the detail (#816). */
function describeInner(raw: string, context?: FormatErrorContext): string {
  const { title, detail } = formatWorkflowError(raw, context);
  return detail ? `${title}. ${detail}` : title;
}

function formatRetryDuration(seconds: number): string {
  if (seconds >= 3600) {
    const hours = Math.floor(seconds / 3600);
    const mins = Math.round((seconds % 3600) / 60);
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  if (seconds >= 60) {
    const mins = Math.round(seconds / 60);
    return `${mins} minute${mins === 1 ? "" : "s"}`;
  }
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

type PatternMatcher = {
  pattern: RegExp;
  category: string;
  format: (match: RegExpMatchArray, raw: string, context?: FormatErrorContext) => FormattedError;
};

function formatNavigationBlocked(raw: string, context?: FormatErrorContext): FormattedError {
  const denial = parseNavigationDenial(raw);
  if (!denial) {
    return { title: "Website not allowed", category: "navigation_blocked" };
  }
  const sessionName = context?.navigation?.sessionName ?? denial.sessionName;
  const opener = sessionName ? sessionName : "This browser session";
  const unmanaged =
    context?.navigation?.managed === false
      ? " This browser session isn't managed in Signals settings."
      : "";
  return {
    title: "Website not allowed",
    detail: `${opener} can't open ${denial.deniedOrigin}.${unmanaged}`,
    category: "navigation_blocked",
    recovery: { kind: "allow_origin", origin: denial.deniedOrigin },
  };
}

const BARE_NETWORK_ERROR = /^\s*(?:\w*Error:\s*)?(?:fetch failed|ECONNREFUSED|ETIMEDOUT|timeout)\.?\s*$/i;

const PATTERNS: PatternMatcher[] = [
  // ── Prefix-anchored patterns (composite messages) ─────────────────

  {
    pattern: /^BROWSER_ENRICHMENT_UNAVAILABLE:/,
    category: "browser_enrichment",
    format: () => ({
      title: "Profile enrichment moved to RealTimeX Browser",
      detail: "Use agent-browser + /api/agent-tools (see docs/rtx-agent-browser-enrichment.md).",
      category: "browser_enrichment",
    }),
  },

  {
    pattern: /^AGENT_ORCHESTRATION_UNAVAILABLE:/,
    category: "agent_orchestration",
    format: () => ({
      title: "Agent orchestration moved to RealTimeX",
      detail: "Run agents via terminal agents and /api/agent-tools (see docs/rtx-agent-orchestration.md).",
      category: "agent_orchestration",
    }),
  },

  // A contact's own number or address in a search that the agent reported (#743).
  {
    pattern: new RegExp(`^${PRIVATE_SEARCH_ERROR}$`),
    category: "private_search",
    format: () => ({
      title: PRIVATE_SEARCH_TEXT,
      detail: "Signals saw it in an address that the agent reported, and took it out of there. What the run stored about the contact stays.",
      category: "private_search",
    }),
  },

  // 1. Batch limit (enrichment) — "Batch limit reached after 15 profiles..."
  {
    pattern: /^Batch limit reached after (\d+)/,
    category: "batch_limit",
    format: (m) => ({
      title: `Batch limit reached (${m[1]} profiles processed)`,
      category: "batch_limit",
    }),
  },

  // 2. Batch limit (scraper) — "Batch limit of 15 profiles reached..."
  {
    pattern: /^Batch limit of (\d+) profiles reached/,
    category: "batch_limit",
    format: (m) => ({
      title: `Batch limit reached (${m[1]} profile max)`,
      category: "batch_limit",
    }),
  },

  // 3. Per-item @handle — "Failed to process @user: ..." or "Failed to enrich @user: ..."
  {
    pattern: /^Failed to (?:process|enrich) @(\S+): ([\s\S]+)/,
    category: "item_error",
    format: (m, _raw, context) => ({
      title: `Failed to process @${m[1]}`,
      detail: describeInner(m[2], context),
      category: "item_error",
    }),
  },

  // 4. Per-item with email context — "Failed to sync metadata for Name (email): ..."
  {
    pattern: /^Failed to sync metadata for ([^(]+)\([^)]+\): ([\s\S]+)/,
    category: "item_error",
    format: (m, _raw, context) => ({
      title: `Failed to sync metadata for ${m[1].trim()}`,
      detail: describeInner(m[2], context),
      category: "item_error",
    }),
  },

  // 5. Per-item tweet/mention — "Failed to process tweet 123: ..." (before generic name)
  {
    pattern: /^Failed to process (tweet|mention) (\S+): ([\s\S]+)/,
    category: "item_error",
    format: (m, _raw, context) => ({
      title: `Failed to process ${m[1]}`,
      detail: describeInner(m[3], context),
      category: "item_error",
    }),
  },

  // 6. Per-item name — "Failed to process Name: ..." (catch-all for Failed to process)
  {
    pattern: /^Failed to process ([^:]+): ([\s\S]+)/,
    category: "item_error",
    format: (m, _raw, context) => ({
      title: `Failed to process ${m[1].trim()}`,
      detail: describeInner(m[2], context),
      category: "item_error",
    }),
  },

  // 7. Sync wrapper — "Tweet sync failed: ..." / "Mention sync failed: ..." / etc.
  {
    pattern: /^(Tweet sync|Mention sync|Sync|Metadata sync|Profile enrichment) failed: ([\s\S]+)/,
    category: "sync_error",
    format: (m, _raw, context) => ({
      title: `${m[1]} encountered an error`,
      detail: describeInner(m[2], context),
      category: "sync_error",
    }),
  },

  // ── Unanchored content patterns (standalone or inner messages) ────

  // 8. Rate limit — "Rate limited on /users/:id/tweets?... Retry after 899s"
  {
    pattern: /Rate limited on .+\. Retry after (\d+)s/,
    category: "rate_limit",
    format: (m) => ({
      title: `Rate limited — try again in ${formatRetryDuration(parseInt(m[1], 10))}`,
      category: "rate_limit",
    }),
  },

  // 9. X API tier restriction
  {
    pattern: /requires a higher X API tier/,
    category: "tier",
    format: () => ({
      title: "X API tier too low for this feature",
      category: "tier",
    }),
  },

  // 10. Challenge/CAPTCHA detection
  {
    pattern: /Challenge\/CAPTCHA|challenge detection/i,
    category: "challenge",
    format: () => ({
      title: "CAPTCHA or verification detected",
      category: "challenge",
    }),
  },

  // 11. Browser session expired
  {
    pattern: /browser session is invalid or expired/,
    category: "session",
    format: () => ({
      title: "Browser session expired — re-authenticate in Settings",
      category: "session",
    }),
  },

  // 12a. RTX Browser website not allowed (#547): the session's allowed websites don't include it.
  // Its own title and the denied origin; the run page offers to allow it.
  {
    pattern: /RTX_NAVIGATION_BLOCKED:|RealTimeX Browser session does not allow/,
    category: "navigation_blocked",
    format: (_match, raw, context) => formatNavigationBlocked(raw, context),
  },

  // 12b. RTX Browser session origin lock (anchored sessions)
  {
    pattern: /RealTimeX Browser session (?:is locked to|blocks|only allows)/,
    category: "session",
    format: () => ({
      title: "RealTimeX Browser session is origin-locked",
      detail: "Reconnect the platform in Settings → Platform Connections to clear the lock.",
      category: "session",
    }),
  },

  // 13. No credentials
  {
    pattern: /No credentials found/,
    category: "credentials",
    format: () => ({
      title: "Account not connected",
      category: "credentials",
    }),
  },

  // 14. No terminal agent took the job (NO_TERMINAL_AGENT_MESSAGE, #127), or none is chosen for a
  // persona or a runbook (#816): what to do goes below the short line.
  {
    pattern: /^(No terminal agent took this job|No default terminal agent for the Signals workspace)\. ([\s\S]+)/,
    category: "terminal_agent",
    format: (m) => ({ title: m[1], detail: m[2], category: "terminal_agent" }),
  },

  // 15. Network errors. A message that says more than that keeps its text below the short line: such a
  // word may stand in the middle of it, and what to do at its end (#816).
  {
    pattern: /fetch failed|ECONNREFUSED|ETIMEDOUT|timeout/i,
    category: "network",
    format: (_match, raw) => ({
      title: "Network error — check your connection",
      ...(BARE_NETWORK_ERROR.test(raw) ? {} : { detail: raw }),
      category: "network",
    }),
  },
];

/**
 * Converts a raw error string into a user-friendly message.
 * First matching pattern wins. An unknown error stays whole (#816): what to do about it often
 * stands at its end, and a phone shows no hover text.
 */
export function formatWorkflowError(raw: string, context?: FormatErrorContext): FormattedError {
  for (const { pattern, format } of PATTERNS) {
    const match = raw.match(pattern);
    if (match) return format(match, raw, context);
  }

  return { title: raw, category: "unknown" };
}
