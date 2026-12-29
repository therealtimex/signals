import { eq } from "drizzle-orm";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createGoal } from "@/lib/db/queries/goals";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createOrg } from "@/lib/db/queries/orgs";
import { graphEdges, orgs } from "@/lib/db/schema";

/** What the tests of a goal's members (#628) share. */

export type Ref = { type: "org" | "contact"; id: string };
type Member = Ref & { name: string; role: string | null; status: string | null; scope: string; links: Record<string, unknown>[] };
type Listing = { total: number; members: Member[]; counts: Record<string, unknown>; note?: string };

export const org = (name: string): Ref => ({ type: "org", id: createOrg({ name }).id });
export const person = (name: string): Ref => ({ type: "contact", id: createContact({ name }).id });
export const makePrivate = ({ id }: Ref) => db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, id)).run();
export const edgesTo = ({ id }: Ref) => db.select().from(graphEdges).where(eq(graphEdges.dstId, id)).all();
export const tender = () =>
  createGoal({ name: "Win the tender", goalType: "pipeline_progression", targetValue: 3, currentValue: 0, unit: "confirmed partners" }).id;

export const listMembers = (goalId: string, input: Record<string, unknown> = {}) =>
  invokeAgentTool("query_goal_members", { goalId, ...input }) as Promise<Listing>;

type LinkFields = { edgeType?: string; scope?: "shared" | "local_only"; propertiesPrivate?: Record<string, unknown> };
/** A link as an agent writes it with upsert_edge, with a type of its own. */
export function linkMember(goalId: string, { type, id }: Ref, properties: Record<string, unknown> = {}, fields: LinkFields = {}) {
  const { edgeType = "tender_partner_candidate", scope, propertiesPrivate } = fields;
  return upsertGraphEdge({
    srcType: "goal", srcId: goalId, dstType: type, dstId: id, edgeType, scope, properties: JSON.stringify(properties),
    propertiesPrivate: propertiesPrivate && JSON.stringify(propertiesPrivate),
  });
}
