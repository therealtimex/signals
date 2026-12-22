import { backfillOrgs, backfillOrgsAtBoot } from "@/lib/db/backfills/orgs";
import { backfillWorksAt, backfillWorksAtAtBoot } from "@/lib/db/backfills/works-at";
import { backfillInteractions, backfillInteractionsAtBoot } from "@/lib/db/backfills/interactions";
import { backfillEngagedWithEdges, backfillEngagedWithEdgesAtBoot } from "@/lib/db/backfills/engaged-with";
import { backfillNichesFromInterests, backfillNichesFromInterestsAtBoot } from "@/lib/db/backfills/niches-from-interests";
import { backfillInteractionReadParity, backfillInteractionReadParityAtBoot } from "@/lib/db/backfills/interaction-read-parity";

export type GraphBackfillResult = {
  orgs: { inserted: number };
  worksAt: { upserted: number; skipped: number };
  interactions: { inserted: number; skipped: number };
  engagedWith: { upserted: number };
  niches: { nichesCreated: number; edgesUpserted: number };
  interactionParity: { updated: number };
};

/** Run Phase 1+2 graph backfills in dependency order (idempotent). */
export function runGraphBackfills(): GraphBackfillResult {
  const orgs = backfillOrgs();
  const worksAt = backfillWorksAt();
  const interactionResult = backfillInteractions();
  const engagedWith = backfillEngagedWithEdges();
  const nicheResult = backfillNichesFromInterests();
  const interactionParity = backfillInteractionReadParity();

  return {
    orgs,
    worksAt,
    interactions: interactionResult,
    engagedWith,
    niches: nicheResult,
    interactionParity,
  };
}

/**
 * The same backfills in bounded pages that yield between commits. Unlike `runGraphBackfills`, it
 * does not migrate legacy `contacts.company` values: run `backfillEmploymentsAtBoot` first, as
 * boot maintenance does.
 */
export async function runGraphBackfillsAtBoot(): Promise<GraphBackfillResult> {
  // react-doctor-disable-next-line react-doctor/async-parallel -- later steps read rows that earlier ones add
  const orgs = await backfillOrgsAtBoot();
  // react-doctor-disable-next-line react-doctor/server-sequential-independent-await -- one SQLite connection: in parallel these would only compete with requests
  const worksAt = await backfillWorksAtAtBoot();
  const interactions = await backfillInteractionsAtBoot();
  // react-doctor-disable-next-line react-doctor/server-sequential-independent-await -- reads the interactions added just above
  const engagedWith = await backfillEngagedWithEdgesAtBoot();
  const niches = await backfillNichesFromInterestsAtBoot();
  // react-doctor-disable-next-line react-doctor/server-sequential-independent-await -- one SQLite connection: in parallel these would only compete with requests
  const interactionParity = await backfillInteractionReadParityAtBoot();
  return { orgs, worksAt, interactions, engagedWith, niches, interactionParity };
}
