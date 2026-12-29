import type { ExploreMapEdge, ExploreMapNicheNode, ExploreMapNode } from "@/lib/db/queries/explore-map";

const CHART_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
  "var(--chart-7)",
  "var(--chart-8)",
] as const;

const NICHE_TYPE_COLOR: Record<string, string> = {
  interest: CHART_COLORS[0],
  firmographic: CHART_COLORS[1],
  behavioral: CHART_COLORS[2],
  custom: CHART_COLORS[3],
};

export const EXPLORE_MAP_OWNER_NODE_VAL = 14;
export const EXPLORE_MAP_AUDIENCE_NODE_VAL_MAX = 10;

export function nicheTypeColor(nicheType: string): string {
  return NICHE_TYPE_COLOR[nicheType] ?? CHART_COLORS[4];
}

export function contactNodeVal(
  followersCount: number | null,
  isOwner: boolean,
): number {
  if (isOwner) return EXPLORE_MAP_OWNER_NODE_VAL;
  const base = Math.log10((followersCount ?? 0) + 1);
  return Math.min(Math.max(base * 2.5, 3), EXPLORE_MAP_AUDIENCE_NODE_VAL_MAX);
}

export function nicheNodeVal(memberCount: number): number {
  return Math.min(Math.max(Math.log10(memberCount + 1) * 2, 4), 10);
}

export function formatExploreMapBadge(meta: {
  totalContacts: number;
  shownContacts: number;
  truncated: boolean;
  nodes: { kind: string }[];
}): string {
  const nicheCount = meta.nodes.filter((node) => node.kind === "niche").length;
  const peopleLabel = meta.truncated
    ? `Showing ${meta.shownContacts} of ${meta.totalContacts} people`
    : `${meta.totalContacts} people`;
  return `${peopleLabel} · ${nicheCount} niches`;
}

/** The radius the graph library draws a node with, in map units (its default nodeRelSize is 4). */
export function exploreMapNodeRadius(val: number): number {
  return Math.sqrt(val) * 4;
}

/** The largest niche first. */
export function listExploreMapNiches(nodes: ExploreMapNode[]): ExploreMapNicheNode[] {
  return nodes
    .filter((node) => node.kind === "niche")
    .sort((a, b) => b.memberCount - a.memberCount || a.label.localeCompare(b.label));
}

/** Chosen contacts by ID, with their names: one can be missing on the map after it was loaded again. */
export type ChosenPeople = ReadonlyMap<string, string>;

export type ExploreMapPerson = { id: string; name: string; nicheNames: string[] };

/** Adds a person to the choice, or takes them back. */
export function toggleChosen(chosen: ChosenPeople, { id, name }: ExploreMapPerson): ChosenPeople {
  const next = new Map(chosen);
  if (!next.delete(id)) next.set(id, name);
  return next;
}

export function addChosen(chosen: ChosenPeople, people: ExploreMapPerson[]): ChosenPeople {
  return new Map([...chosen, ...people.map(({ id, name }) => [id, name] as const)]);
}

/** Who can be chosen on the map, by name: everyone but the owner. */
export function listExploreMapPeople(nodes: ExploreMapNode[]): ExploreMapPerson[] {
  const nicheNames = new Map(listExploreMapNiches(nodes).map((niche) => [niche.entityId, niche.label]));
  return nodes
    .flatMap((node) =>
      node.kind === "contact" && !node.isOwner
        ? [{ id: node.entityId, name: node.label, nicheNames: node.nicheIds.flatMap((id) => nicheNames.get(id) ?? []) }]
        : [],
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The nodes that stay bright while a niche is highlighted: the niche, its members and the owner. */
export function highlightedNodeIds(
  nodes: ExploreMapNode[],
  nicheId: string | null,
): ReadonlySet<string> | null {
  if (nicheId === null) return null;
  const highlighted = nodes.filter((node) =>
    node.kind === "niche" ? node.entityId === nicheId : node.isOwner || node.nicheIds.includes(nicheId),
  );
  return new Set(highlighted.map((node) => node.id));
}

export type ExploreMapLayers = { follows: boolean; niches: boolean };

export function isEdgeShown(kind: ExploreMapEdge["kind"], layers: ExploreMapLayers): boolean {
  return kind === "belongs_to_niche" ? layers.niches : layers.follows;
}
