/**
 * A persona interest or conversion trigger drawn from a seen post ends with its citation, e.g.
 * "Agent tooling (seen post sp1)" or "(seen posts sp1 and sp2)" (#593). The citation is provenance
 * for whoever reads the persona; it never belongs in text derived from it: niche names, outbound
 * drafts, tactic copy.
 */
const SEEN_POST_CITATION = /\s*\(seen posts? sp\d+(?:\s*(?:,\s*and|,|and|&)\s*sp\d+)*\)/gi;

export function stripSeenPostCitations(text: string): string {
  return text.replace(SEEN_POST_CITATION, "").trim();
}
