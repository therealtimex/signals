import { backfillEmploymentsAtBoot } from "@/lib/db/backfills/employments";
import { backfillInteractionsAtBoot } from "@/lib/db/backfills/interactions";
import { backfillNichesFromInterestsAtBoot } from "@/lib/db/backfills/niches-from-interests";
import { backfillWorksAtAtBoot } from "@/lib/db/backfills/works-at";
import { backfillEngagedWithEdgesAtBoot } from "@/lib/db/backfills/engaged-with";
import { backfillCreationProvenanceAtBoot } from "@/lib/db/backfills/creation-provenance";
import { runGraphIntegrityJobAtBoot } from "@/lib/db/graph-integrity";

const steps: Record<string, () => Promise<unknown>> = {
  "legacy employments": backfillEmploymentsAtBoot,
  "copied engagements": backfillInteractionsAtBoot,
  "niche edges": backfillNichesFromInterestsAtBoot,
  "employment edges": backfillWorksAtAtBoot,
  "engagement edges": backfillEngagedWithEdgesAtBoot,
  "creation provenance": backfillCreationProvenanceAtBoot,
  "graph integrity": runGraphIntegrityJobAtBoot,
};

const step = steps[process.argv[2] ?? ""];
const killAtYield = Number(process.argv[3]);
if (!step || !(killAtYield > 0)) throw new Error("Missing boot step or yield number");

// Each step yields with setImmediate after it commits a page. End the process there, uncleanly.
const realSetImmediate = globalThis.setImmediate;
let yields = 0;
globalThis.setImmediate = ((...args: Parameters<typeof realSetImmediate>) => {
  if (++yields === killAtYield) process.kill(process.pid, "SIGKILL");
  return realSetImmediate(...args);
}) as typeof realSetImmediate;

await step();
process.stdout.write("FINISHED\n");
