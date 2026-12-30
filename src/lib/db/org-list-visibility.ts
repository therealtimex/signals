import { sql, type SQL } from "drizzle-orm";
import { orgs } from "@/lib/db/schema";

/** The companies that a list shows. Archived ones only when asked for, and a merged one never (ADR-445-3). */
export const isListedOrg = (includeArchived = false): SQL => includeArchived
  ? sql`(json_extract(${orgs.metadata}, '$.archived') IS NOT 1 OR json_extract(${orgs.metadata}, '$.mergedIntoOrgId') IS NULL)`
  : sql`json_extract(${orgs.metadata}, '$.archived') IS NOT 1`;
