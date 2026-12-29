import { and, eq, inArray } from "drizzle-orm";
import { isBlockedResearchUrl } from "@/lib/contacts/web-research-page-state";
import { db } from "@/lib/db/client";
import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { getContactById } from "@/lib/db/queries/contacts";
import { contactEmailCandidates } from "@/lib/db/schema";
import {
  isWebPage,
  readContactEmailDiscovery,
  type ContactEmailDiscovery,
  type ContactEmailOutcome,
} from "@/lib/workflows/contact-email-outcome";

/** Optional field of the agent's result: the pages it opened to look for an address. */
export const EMAIL_PAGES_RESULT_KEY = "emailPagesVisited";
const MAX_PAGES = 20;

const SEARCH_HOST = /^(www\.|html\.)?(google\.[a-z.]+|duckduckgo\.com)$/;

function webPages(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isWebPage) : [];
}

/** Some sites name the page in the fragment: `#/team` or `#!/team`. Any other fragment is a place on the page. */
function pageFragment(url: URL): string {
  return /^#!?\//.test(url.hash) ? url.hash : "";
}

/** Without login data, and without a fragment that is only a place on the page. */
function cleanPage(page: string): string {
  const url = new URL(page);
  url.username = "";
  url.password = "";
  url.hash = pageFragment(url);
  return url.href;
}

/**
 * The same page, whatever stands in these: http or https, a leading `www.`, upper or lower case of
 * the host, a slash at the end of the path, login data, a fragment that is a place on the page, and
 * the country in a LinkedIn host such as `vn.linkedin.com`. Another path or query is another page.
 */
export function samePageKey(page: string): string {
  const url = new URL(page);
  const host = url.host.replace(/^www\./, "").replace(/^[a-z]{2}\.linkedin\.com$/, "linkedin.com");
  return `${host}${url.pathname.replace(/\/+$/, "")}${url.search}${pageFragment(url)}`;
}

/** Results of a search, on any site, and login pages aren't the page where somebody published an address. */
function canPublish(page: string): boolean {
  const url = new URL(page);
  const hasQuery = ["q", "p", "query"].some((name) => url.searchParams.has(name));
  const isSearch = hasQuery && (/^\/search(\/|$)/.test(url.pathname) || SEARCH_HOST.test(url.hostname));
  return !isSearch && !isBlockedResearchUrl(page);
}

/** The pages that the stored evidence of a channel names. */
function evidencePages(metadata: string | null): string[] {
  try {
    const observations: unknown = JSON.parse(metadata ?? "{}")?.contactWebResearch?.observations;
    return Array.isArray(observations)
      ? webPages(observations.map((entry) => (entry?.kind === "profile_email" ? entry.evidenceUrl : null)))
      : [];
  } catch {
    return [];
  }
}

/** The outcome from the contact's candidates at current, shared employers. */
function candidateOutcome(contactId: string): ContactEmailOutcome | null {
  const jobs = getContactById(contactId, { sharedOnly: true })?.employments.filter((job) => job.isCurrent) ?? [];
  if (jobs.length === 0) return null;
  const statuses = new Set(
    db.select({ status: contactEmailCandidates.status })
      .from(contactEmailCandidates)
      .where(and(
        eq(contactEmailCandidates.contactId, contactId),
        inArray(contactEmailCandidates.orgId, jobs.map((job) => job.orgId)),
      ))
      .all()
      .map((row) => row.status),
  );
  if (statuses.has("verified")) return "verified_candidate";
  return statuses.has("predicted") || statuses.has("uncertain") ? "candidate_only" : null;
}

function decideOutcome(
  contactId: string,
  report: Record<string, unknown>,
  earlier: Record<string, unknown>,
  emailPages: string[],
): ContactEmailOutcome {
  const profiles = webPages(report.verifiedProfileUrls);
  if (report.ambiguous === true && profiles.length === 0) return "not_attempted";

  const visited = new Set([
    ...emailPages,
    ...profiles,
    ...[report.visitedUrls, earlier.verifiedProfileUrls, earlier.visitedUrls].flatMap(webPages),
  ].map(samePageKey));
  const isPublished = listContactChannels(contactId).some((channel) =>
    channel.channelType === "email" && channel.scope === "shared" &&
    evidencePages(channel.metadata).some((page) => canPublish(page) && visited.has(samePageKey(page))));
  if (isPublished) return "verified_public";

  const fromCandidates = candidateOutcome(contactId);
  if (fromCandidates) return fromCandidates;

  const sections = Array.isArray(report.profileSectionsInspected) ? report.profileSectionsInspected : [];
  const hasLooked = emailPages.length > 0 ||
    sections.includes("linkedin_about") || sections.includes("linkedin_contact_info");
  return hasLooked ? "not_found" : "not_attempted";
}

/**
 * Signals decides the outcome from the stored rows; the agent only says which pages it opened (#385).
 * It describes the data at the end of the run, not who wrote it: another chat can write to the same
 * contact meanwhile, and an older address or candidate counts, too. Only shared entries count.
 *
 * A run can report more than once. Every report is judged again, together with the profile and visited
 * pages stored before it, the new pages of the email step, and the up to 20 saved ones. A report that
 * leaves one of the two lists out keeps the stored one. When the new report gives `not_attempted`, a
 * stored `verified_public` stays; another stored outcome follows the candidates as they are now.
 */
export function buildContactEmailDiscovery(
  contactId: string,
  report: Record<string, unknown>,
  earlier: Record<string, unknown>,
): ContactEmailDiscovery | null {
  if (!getContactById(contactId)) return null;
  const stored = readContactEmailDiscovery(earlier);
  const pages = [...new Set([...(stored?.pages ?? []), ...webPages(report[EMAIL_PAGES_RESULT_KEY])].map(cleanPage))];
  let outcome = decideOutcome(contactId, report, earlier, pages);
  if (outcome === "not_attempted" && stored && stored.outcome !== "not_attempted") {
    outcome = stored.outcome === "verified_public" ? stored.outcome : candidateOutcome(contactId) ?? "not_found";
  }
  return { outcome, pages: pages.slice(-MAX_PAGES) };
}
