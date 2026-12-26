/** What the Target Playbook says about a contact's runbook (#733), and how it shows text from web pages. */
import type { ContactRunbookUse } from "@/lib/runbook/hand-off";
import type { LiveHook, RunbookStep } from "@/lib/runbook/contract";
import type { readContactRunbook } from "@/lib/runbook/research-job";
import { RELATIONSHIP_GOAL_LABELS, type RelationshipGoal } from "@/lib/relationship-goals";

/** The answer of `GET /api/contacts/[id]/runbook`. */
export type RunbookRead = ReturnType<typeof readContactRunbook>;
export type RunbookContent = NonNullable<RunbookRead["runbook"]>;
type ResearchJob = NonNullable<RunbookRead["job"]>;

/** Why the research didn't start. `contactId` is the other contact being researched. */
export type ResearchRefusal = { message: string; contactId?: string; jobId?: string };

export const CONTACT_GONE = "This contact no longer exists.";
export const CANNOT_RESEARCH_ARCHIVED = "This contact is archived or was merged into another one, so it can't be researched.";

export const STEP_ACTION_LABELS: Record<RunbookStep["actionType"], string> = {
  read_or_subscribe: "Read or subscribe",
  reply_or_comment: "Reply or comment",
  quote_post: "Quote a post",
  share_signal: "Share something useful",
  connect_request: "Send a connection request",
  dm_or_email: "Send a message or email",
  verify_channel: "Check the channel",
};

export const SOURCE_KIND_LABELS: Record<LiveHook["kind"], string> = {
  post: "Post",
  newsletter: "Newsletter",
  podcast: "Podcast",
  article: "Article",
  repo: "Code repository",
  talk: "Talk",
  news: "News",
};

/** An open job goes by its status: one that may still correct a refused result has an `error` too. */
export function isResearchOpen(read: RunbookRead | null): boolean {
  return read?.job?.status === "queued" || read?.job?.status === "running";
}

/** Invisible characters, except tab, line break, and the joiners and selectors that Persian and emoji need. */
const HIDDEN = /(?![\t\n\u200c\u200d\ufe0e\ufe0f])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** Text from a web page, cut to length, without characters that hide text or turn its direction around. */
export function webText(value: string, max: number): string {
  const text = value.replace(HIDDEN, "").trim();
  if (text.length <= max) return text;
  // A cut inside a surrogate pair (an emoji) would leave half of it.
  return `${text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "").trimEnd()}…`;
}

/** An http(s) address with the host it really leads to, or null for anything else. */
export function webLink(value: string | null | undefined): { href: string; host: string } | null {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" || url.protocol === "http:"
      ? { href: url.href, host: url.hostname.replace(/^www\./, "") }
      : null;
  } catch {
    return null;
  }
}

export function formatDay(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export function formatClock(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

const STALE_REASONS: Record<string, string> = {
  expired: "It has expired.",
  evidence_changed: "The contact's details changed after the research.",
  new_interaction: "There is a new interaction with the contact since the research.",
};

export function staleReasons(reasons: readonly string[]): string {
  return reasons.flatMap((reason) => STALE_REASONS[reason] ?? []).join(" ");
}

/** These server sentences are written for the person. Others can hold ids or raw errors. */
const PLAIN_SERVER_CODES = new Set(["standalone", "permission_required", "terminal_dispatch_required"]);
const NO_AGENT = "RealTimeX could not start the research agent. Check that RealTimeX is running, then try again.";

export function describeResearchFailure(job: ResearchJob): string {
  switch (job.errorCode) {
    case "agent_timeout":
      return "The agent ran out of time.";
    case "synthesis_invalid":
      return "The agent's result did not pass the checks, so it was not saved.";
    case "agent_failed": {
      const said = webText(job.error ?? "", 300);
      return said ? `The agent gave up. It wrote: “${said}”` : "The agent gave up.";
    }
    case "contact_merged":
      return "The contact was merged into another one.";
    default:
      return job.error && PLAIN_SERVER_CODES.has(job.errorCode ?? "") ? job.error : NO_AGENT;
  }
}

/** From the error body of `POST /api/contacts/[id]/runbook/generate`. */
export function describeResearchRefusal(body: unknown, contactId: string): ResearchRefusal {
  const { error, details } = (body ?? {}) as {
    error?: unknown;
    details?: { reason?: string; jobId?: string; contactId?: string; goal?: RelationshipGoal };
  };
  const reason = details?.reason ?? "";
  if (reason === "runbook_research_busy") {
    if (details?.contactId === contactId) {
      const label = details.goal && Object.hasOwn(RELATIONSHIP_GOAL_LABELS, details.goal)
        ? RELATIONSHIP_GOAL_LABELS[details.goal]
        : "another";
      return { message: `Signals is already researching this contact for the ${label} goal. Try again when that ends.` };
    }
    return {
      message: "Signals researches one contact at a time, and another research is running. Try again when it ends.",
      contactId: details?.contactId,
    };
  }
  if (reason === "contact_archived" || reason === "contact_merged") return { message: CANNOT_RESEARCH_ARCHIVED };
  if (reason === "contact_not_found") return { message: CONTACT_GONE };
  if (PLAIN_SERVER_CODES.has(reason) && typeof error === "string") return { message: error, jobId: details?.jobId };
  return details?.jobId
    ? { message: NO_AGENT, jobId: details.jobId }
    : { message: "Signals could not start the research. Try again." };
}

/** Said next to the dispatch button. `read` is null when the runbook could not be loaded. */
export function dispatchForecast(read: RunbookRead | null): string {
  if (!read) return "Signals could not check the runbook. The run uses it if it is fresh.";
  if (read.freshness === "fresh") return "This run will use the runbook if it is still fresh when the run starts.";
  if (isResearchOpen(read)) return "The research is still running. A run you start now will not use its result.";
  if (read.freshness === "missing") return "This run starts without a runbook.";
  return "This run will not use the runbook, because it is out of date. Refresh it first, or dispatch without it.";
}

/** Said after a dispatch, from the `runbook` field of its answer. */
export function dispatchReport(use: ContactRunbookUse | null): string {
  if (!use) return "Dispatched without a runbook: there is none for this goal.";
  if (use.used) return "Dispatched. The run's brief includes the runbook.";
  if (use.freshness === "missing") return "Dispatched without the runbook: it was removed meanwhile.";
  return `Dispatched without the runbook. ${staleReasons(use.reasons)}`.trim();
}
