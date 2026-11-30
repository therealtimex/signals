import { sql } from "drizzle-orm";
import { graphEdges } from "@/lib/db/schema";

/**
 * 1 for a `works_at` edge to a current employer, else 0. Past employments keep their edge with
 * `is_current: false` (#584). An edge without the flag predates employment history, when every
 * edge was a current one (past edges were deleted), so it reads as current.
 */
export const worksAtIsCurrentSql = sql<number>`coalesce(json_extract(${graphEdges.properties}, '$.is_current'), 1)`;

/**
 * A contact is "linked" to an org only through a current `works_at` edge: org people counts and
 * filters, org dedupe, simulation populations by org. A former employee stays readable as history
 * (`get_contact` employments, `list_org_contacts { employment: "former" }`) but isn't linked.
 */
export const worksAtLinkedSql = sql`${worksAtIsCurrentSql} = 1`;
