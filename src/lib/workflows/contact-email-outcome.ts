/**
 * What a run of Contact Web Research says about the contact's business email (#385). No database: the
 * run page reads it in the browser. `contact-email-outcome-record.ts` works it out.
 */
export const CONTACT_EMAIL_OUTCOMES = [
  "verified_public",
  "verified_candidate",
  "candidate_only",
  "not_found",
  "not_attempted",
] as const;

export type ContactEmailOutcome = (typeof CONTACT_EMAIL_OUTCOMES)[number];

export type ContactEmailDiscovery = {
  outcome: ContactEmailOutcome;
  /** Pages the agent reported for this step: the last 20 of the combined list. */
  pages: string[];
};

/** Key in a run's `result`. Signals writes it; a value sent by an agent is dropped. */
export const CONTACT_EMAIL_DISCOVERY_RESULT_KEY = "emailDiscovery";

/**
 * Each sentence says what the shared details of the contact held when the run ended; `not_found` begins
 * with what Signals counted, and `not_attempted` speaks about the agent's report. It has to be true for
 * the operator, who sees every entry, and mentions no private ones.
 */
export const CONTACT_EMAIL_OUTCOME_TEXT: Record<ContactEmailOutcome, string> = {
  verified_public:
    "When this run ended, the shared details of this contact held an address whose source is a page that this run reported. That says where the agent found the address, not that its mailbox works.",
  verified_candidate:
    "When this run ended, the shared details of this contact held a predicted address at a current employer that was marked as verified.",
  candidate_only:
    "When this run ended, the shared details of this contact held a predicted address at a current employer, and no predicted one there that was verified.",
  not_found:
    "When this run last reported, Signals counted no published address for it, and the shared details of this contact held no predicted one at a current employer, apart from any found invalid. An address whose source is a search result or a login page doesn't count.",
  not_attempted:
    "This run's report names no page on which it looked for an email address of a confirmed person.",
};

export function isWebPage(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return /^https?:$/.test(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** Null for a run that ended before Signals recorded this, or that isn't contact research. */
export function readContactEmailDiscovery(result: Record<string, unknown>): ContactEmailDiscovery | null {
  const stored = result[CONTACT_EMAIL_DISCOVERY_RESULT_KEY];
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const { outcome, pages } = stored as Record<string, unknown>;
  const known = CONTACT_EMAIL_OUTCOMES.find((candidate) => candidate === outcome);
  return known ? { outcome: known, pages: Array.isArray(pages) ? pages.filter(isWebPage) : [] } : null;
}
