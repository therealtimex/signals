/**
 * Interactions that were only proposed (#553). A nurture run logs each proposal on the contact's
 * timeline. Nothing happened with the person, so such an entry is no touch: it moves no "last
 * interaction", adds no strength, starts no waiting time and is no answer.
 *
 * The mark is `metadata.signalsProposal: true`. An entry without it counts as before.
 */
import { sql, type SQL } from "drizzle-orm";
import { interactions } from "@/lib/db/schema";

export const PROPOSAL_METADATA_KEY = "signalsProposal";

/** For raw queries: true for every entry that is not marked as a proposal. */
export function notProposedSql(metadataColumn: string): string {
  return `CASE WHEN json_valid(${metadataColumn}) THEN json_type(${metadataColumn}, '$.${PROPOSAL_METADATA_KEY}') IS NOT 'true' ELSE 1 END`;
}

/** The same as a condition on `interactions`. */
export function isNotProposed(): SQL {
  return sql`CASE WHEN json_valid(${interactions.metadata}) THEN json_type(${interactions.metadata}, '$.signalsProposal') IS NOT 'true' ELSE 1 END`;
}

export function isProposedInteraction(metadata: string | null): boolean {
  try {
    const parsed = JSON.parse(metadata ?? "{}") as Record<string, unknown> | null;
    return parsed?.[PROPOSAL_METADATA_KEY] === true;
  } catch {
    return false;
  }
}
