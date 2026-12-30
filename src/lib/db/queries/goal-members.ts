import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { isContactArchived } from "@/lib/db/contact-archive";
import { GOAL_NICHE_EDGE_TYPE } from "@/lib/db/queries/goals";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { fillPrivateEntry, listPrivateIds } from "@/lib/db/queries/private-entries";
import { contacts, graphEdges, orgs } from "@/lib/db/schema";
import type { GraphEdge } from "@/lib/db/types";

/**
 * The members of a goal (#628): the companies and people it works with, such as the shortlist of
 * partner firms for a tender. A member is a goal → org or goal → contact edge of any type except
 * `targets`, so edges that an agent wrote with `upsert_edge` count, too. New ones get `has_member`.
 *
 * `targets` stays apart on purpose: those are the people that the goal is about, and a goal with
 * exactly one of them is achieved when that person connects (`achieveSinglePersonGoals`). A member
 * never moves a goal.
 */
export const GOAL_MEMBER_EDGE_TYPE = "has_member";

export type GoalMemberType = "contact" | "org";
export type GoalMemberKey = { type: GoalMemberType; id: string };
export type GoalMemberLink = Pick<GraphEdge, "edgeType" | "scope" | "properties" | "propertiesPrivate">;
export type GoalMember = GoalMemberKey & {
  name: string;
  /** As stored on a link: `role`, or else `proposedRole`. */
  role: string | null;
  status: string | null;
  /** `local_only` when one of the links or the company is private. */
  scope: GraphEdge["scope"];
  links: GoalMemberLink[];
};

/** An edge that makes a company or a person a member of a goal. */
export function isGoalMemberEdge(edge: { edgeType: string; srcType: string; dstType: string }): boolean {
  return edge.srcType === "goal" && (edge.dstType === "org" || edge.dstType === "contact") && edge.edgeType !== GOAL_NICHE_EDGE_TYPE;
}

/** Edges that are private with the niche, company or launch at one of their ends. */
const EDGES_PRIVATE_WITH_AN_END = new Set([
  "belongs_to_niche", "works_at", "targets", "contributes_to", "organized", "sponsored", "distinct_from",
]);

/** These, and any type between a goal and a member (#628), also one that leads to the goal. */
export function followsItsEnds(edge: { edgeType: string; srcType: string; dstType: string }): boolean {
  return EDGES_PRIVATE_WITH_AN_END.has(edge.edgeType) || isGoalMemberEdge(edge)
    || isGoalMemberEdge({ ...edge, srcType: edge.dstType, dstType: edge.srcType });
}

type ReadOptions = { includeLocalOnly?: boolean };

function parseProperties(raw: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Stored text that is no object, as in a row changed by hand: it is left as it is. */
function isUnreadable(raw: string): boolean {
  if (!raw.trim()) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return !parsed || typeof parsed !== "object" || Array.isArray(parsed);
  } catch {
    return true;
  }
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readRole(edge: Pick<GraphEdge, "properties">): string | null {
  const properties = parseProperties(edge.properties);
  return readText(properties.role) ?? readText(properties.proposedRole);
}

function readStatus(edge: Pick<GraphEdge, "properties">): string | null {
  return readText(parseProperties(edge.properties).status);
}

function firstOf<T, V>(items: T[], read: (item: T) => V | null): V | null {
  for (const item of items) {
    const value = read(item);
    if (value !== null) return value;
  }
  return null;
}

/** All member edges of a goal, or those to one member. The first one is the one that is written to. */
function readMemberEdges(goalId: string, member?: GoalMemberKey): GraphEdge[] {
  return db
    .select()
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.srcType, "goal"),
        eq(graphEdges.srcId, goalId),
        ne(graphEdges.edgeType, GOAL_NICHE_EDGE_TYPE),
        member
          ? and(eq(graphEdges.dstType, member.type), eq(graphEdges.dstId, member.id))
          : inArray(graphEdges.dstType, ["contact", "org"]),
      ),
    )
    .orderBy(sql`${graphEdges.edgeType} <> ${GOAL_MEMBER_EDGE_TYPE}`, graphEdges.createdAt, sql`rowid`)
    .all();
}

function readNodes(table: typeof contacts | typeof orgs, ids: string[]) {
  // One parameter however many members there are.
  return db
    .select({ id: table.id, name: table.name, metadata: table.metadata })
    .from(table)
    .where(sql`${table.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`)
    .all()
    // Archived contacts and merged companies: what an edge written by hand still points at.
    .filter((row) => !isContactArchived(row.metadata));
}

function isPrivateOrg({ type, id }: GoalMemberKey): boolean {
  return type === "org" && listPrivateIds("org", [id]).size > 0;
}

/**
 * Every member once, whatever number of edges it has, by name. Without `includeLocalOnly`, private
 * edges and private companies are left out, and so they are in `countGoalMembers` of this list.
 */
export function listGoalMembers(goalId: string, { includeLocalOnly }: ReadOptions = {}): GoalMember[] {
  const edgesOf = { org: new Map<string, GraphEdge[]>(), contact: new Map<string, GraphEdge[]>() };
  for (const edge of readMemberEdges(goalId)) {
    if (!includeLocalOnly && edge.scope === "local_only") continue;
    const byId = edgesOf[edge.dstType as GoalMemberType];
    byId.set(edge.dstId, [...(byId.get(edge.dstId) ?? []), edge]);
  }
  const privateOrgs = listPrivateIds("org", [...edgesOf.org.keys()]);
  const members: GoalMember[] = [];
  for (const [type, table] of [["org", orgs], ["contact", contacts]] as const) {
    for (const { id, name } of readNodes(table, [...edgesOf[type].keys()])) {
      const isPrivateCompany = type === "org" && privateOrgs.has(id);
      if (isPrivateCompany && !includeLocalOnly) continue;
      const edges = edgesOf[type].get(id)!;
      members.push({
        type,
        id,
        name,
        role: firstOf(edges, readRole),
        status: firstOf(edges, readStatus),
        scope: isPrivateCompany || edges.some((edge) => edge.scope === "local_only") ? "local_only" : "shared",
        links: edges.map(({ edgeType, scope, properties, propertiesPrivate }) => ({ edgeType, scope, properties, propertiesPrivate })),
      });
    }
  }
  return members.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export type GoalMemberCounts = {
  members: number;
  orgs: number;
  contacts: number;
  /** Largest group first; null counts the members without one. */
  byRole: { role: string | null; count: number }[];
  byStatus: { status: string | null; count: number }[];
};

export function countGoalMembers(members: GoalMember[]): GoalMemberCounts {
  const group = (values: (string | null)[]) => {
    const counts = new Map<string | null, number>();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    return [...counts].sort(([a, x], [b, y]) => y - x || Number(a === null) - Number(b === null) || (a ?? "").localeCompare(b ?? ""));
  };
  return {
    members: members.length,
    orgs: members.filter((member) => member.type === "org").length,
    contacts: members.filter((member) => member.type === "contact").length,
    byRole: group(members.map((member) => member.role)).map(([role, count]) => ({ role, count })),
    byStatus: group(members.map((member) => member.status)).map(([status, count]) => ({ status, count })),
  };
}

/** The people that a goal is about (`targets`), by name, private links included: for the person at the screen. */
export function listGoalTargetContacts(goalId: string): { id: string; name: string; scope: GraphEdge["scope"] }[] {
  const edges = db
    .select({ id: graphEdges.dstId, scope: graphEdges.scope })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.srcType, "goal"),
        eq(graphEdges.srcId, goalId),
        eq(graphEdges.edgeType, GOAL_NICHE_EDGE_TYPE),
        eq(graphEdges.dstType, "contact"),
      ),
    )
    .all();
  const scopes = new Map(edges.map((edge) => [edge.id, edge.scope]));
  return readNodes(contacts, [...scopes.keys()])
    .map(({ id, name }) => ({ id, name, scope: scopes.get(id)! }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

// --- Writes -----------------------------------------------------------------------------------

export type GoalMemberInput = GoalMemberKey & {
  /** Left out: the stored value stays. Null: it is removed. */
  role?: string | null;
  status?: string | null;
  scope?: GraphEdge["scope"];
};
export type GoalMemberWrite = GoalMemberKey & {
  created: boolean;
  /** Sent values that were left as they were: the link or the company is private, or the stored text can't be read. */
  kept?: string[];
};

function withValues(raw: string | null, { role, status }: Pick<GoalMemberInput, "role" | "status">): string {
  if (raw && isUnreadable(raw)) return raw;
  const properties = parseProperties(raw);
  if (role === null) delete properties.proposedRole;
  for (const [key, value] of Object.entries({ role, status })) {
    if (value === null) delete properties[key];
    else if (value !== undefined) properties[key] = value;
  }
  return JSON.stringify(properties);
}

function updateEdge(id: string, fields: Partial<Pick<GraphEdge, "properties" | "propertiesPrivate" | "scope">>): void {
  const now = Math.floor(Date.now() / 1000);
  db.update(graphEdges).set({ ...fields, lastSeenAt: now, updatedAt: now }).where(eq(graphEdges.id, id)).run();
}

/** The edges to a member that this caller may read. A private company hides them all. */
function visibleEdges(edges: GraphEdge[], member: GoalMemberKey, { includeLocalOnly }: ReadOptions): GraphEdge[] {
  if (includeLocalOnly) return edges;
  if (isPrivateOrg(member)) return [];
  return edges.filter((edge) => edge.scope === "shared");
}

/**
 * Add a member, or change its role, status or scope. A member that is there under any edge type keeps
 * that edge and its other properties. The caller checks that goal and member exist.
 */
export function setGoalMember(goalId: string, input: GoalMemberInput, opts: ReadOptions = {}): GoalMemberWrite {
  const { type, id, role, status } = input;
  const edges = readMemberEdges(goalId, input);
  // The link to a private company is private with it, so that it stays so if the company moves.
  const scope = isPrivateOrg(input) ? "local_only" : input.scope;
  const kept = scope !== input.scope && input.scope !== undefined ? ["scope"] : [];
  const keepValues = () => kept.push(...(["role", "status"] as const).filter((field) => input[field] !== undefined));
  const answer = (created: boolean) => ({ type, id, created, ...(kept.length > 0 ? { kept } : {}) });

  if (edges.length === 0) {
    upsertGraphEdge({
      srcType: "goal", srcId: goalId, dstType: type, dstId: id, edgeType: GOAL_MEMBER_EDGE_TYPE,
      properties: withValues(null, { role, status }), scope, source: "agent",
    });
    return answer(true);
  }

  const visible = visibleEdges(edges, input, opts);
  if (visible.length === 0) {
    // Like upsert_edge: a caller who isn't shown a private link only fills it when it is empty. With
    // several, one that has values decides, so that a new value never covers a hidden one.
    const hidden = edges.find(({ properties: raw }) => isUnreadable(raw ?? "") || Object.keys(parseProperties(raw)).length > 0) ?? edges[0]!;
    const sent = role === undefined && status === undefined ? undefined : withValues(null, { role, status });
    const { fields, kept: full } = fillPrivateEntry<GraphEdge>(hidden, { properties: sent });
    if (fields.properties) updateEdge(hidden.id, { properties: fields.properties });
    if (full.length > 0) keepValues();
    if (input.scope === "local_only") {
      for (const edge of edges) if (edge.scope === "shared") updateEdge(edge.id, { scope: "local_only" });
    }
    if (input.scope === "shared" && !kept.includes("scope")) kept.push("scope");
    return answer(false);
  }

  if (isUnreadable(visible[0]!.properties ?? "")) keepValues();
  visible.forEach((edge, index) => {
    // A new value goes to the first link, which is read first. A removed one must be gone from all.
    const values = index === 0 ? { role, status } : { role: role === null ? null : undefined, status: status === null ? null : undefined };
    const changes = Object.values(values).some((value) => value !== undefined);
    if (changes || scope !== undefined) {
      updateEdge(edge.id, { ...(changes ? { properties: withValues(edge.properties, values) } : {}), ...(scope ? { scope } : {}) });
    }
  });
  return answer(false);
}

/** All that upsert_edge needs to write a removed link again. */
export type RemovedGoalLink = GoalMemberLink & Pick<GraphEdge, "weight" | "source">;

/** Take a member off the goal. Returns the links that were removed; none if this caller sees none. */
export function removeGoalMember(goalId: string, member: GoalMemberKey, opts: ReadOptions = {}): RemovedGoalLink[] {
  const edges = visibleEdges(readMemberEdges(goalId, member), member, opts);
  for (const edge of edges) db.delete(graphEdges).where(eq(graphEdges.id, edge.id)).run();
  return edges.map(({ edgeType, scope, weight, source, properties, propertiesPrivate }) => ({
    edgeType, scope, weight, source, properties, propertiesPrivate,
  }));
}

/** The stored values, and those of `others` that aren't there or are empty. */
function fillValues(stored: string | null, others: Record<string, unknown>): string {
  if (stored && isUnreadable(stored)) return stored;
  const values = parseProperties(stored);
  for (const [key, value] of Object.entries(others)) {
    if (values[key] == null || values[key] === "") values[key] = value;
  }
  return JSON.stringify(values);
}

/** A note there is no list of values: then the stored one stays whole. */
function fillPrivateValues(stored: string | null, other: string | null): string | null {
  if (!stored || !other) return stored || other;
  return isUnreadable(other) ? stored : fillValues(stored, parseProperties(other));
}

/**
 * Two duplicates were linked to the same goal by the same edge type, and `dropped` goes. The link
 * left is private if either was, and its values stay; what it lacks normally comes from the other one.
 */
export function foldGoalLink(keptId: string, dropped: Pick<GraphEdge, "scope" | "weight" | "properties" | "propertiesPrivate">): void {
  const kept = db.select().from(graphEdges).where(eq(graphEdges.id, keptId)).get();
  if (!kept) return;
  const theirs = parseProperties(dropped.properties);
  // The survivor's role can be a proposedRole, which the other one's role would hide.
  if (readRole(kept)) delete theirs.role;
  db.update(graphEdges)
    .set({
      weight: kept.weight ?? dropped.weight,
      properties: fillValues(kept.properties, theirs),
      propertiesPrivate: fillPrivateValues(kept.propertiesPrivate, dropped.propertiesPrivate),
      scope: dropped.scope === "local_only" ? "local_only" : kept.scope,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(eq(graphEdges.id, keptId))
    .run();
}
