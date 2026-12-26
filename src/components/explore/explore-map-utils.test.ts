import { describe, expect, it } from "vitest";
import {
  contactNodeVal,
  EXPLORE_MAP_AUDIENCE_NODE_VAL_MAX,
  EXPLORE_MAP_OWNER_NODE_VAL,
  highlightedNodeIds,
  isEdgeShown,
  listExploreMapNiches,
  nicheNodeVal,
  nicheTypeColor,
} from "@/components/explore/explore-map-utils";
import type { ExploreMapNode } from "@/lib/db/queries/explore-map";

const contact = (id: string, nicheIds: string[], isOwner = false): ExploreMapNode => ({
  id: `contact:${id}`,
  kind: "contact",
  entityId: id,
  label: id,
  avatarUrl: null,
  isOwner,
  followersCount: null,
  nicheIds,
});
const niche = (id: string, label: string, memberCount: number): ExploreMapNode => ({
  id: `niche:${id}`,
  kind: "niche",
  entityId: id,
  label,
  nicheType: "interest",
  memberCount,
});

describe("explore-map-utils", () => {
  it("keeps the owner larger than any audience node", () => {
    expect(contactNodeVal(null, true)).toBe(EXPLORE_MAP_OWNER_NODE_VAL);
    expect(contactNodeVal(10_000_000, false)).toBe(EXPLORE_MAP_AUDIENCE_NODE_VAL_MAX);
    expect(contactNodeVal(null, true)).toBeGreaterThan(contactNodeVal(10_000_000, false));
  });

  it("maps niche types to chart tokens", () => {
    expect(nicheTypeColor("interest")).toContain("chart");
    expect(nicheNodeVal(10)).toBeGreaterThan(0);
  });

  it("lists the largest niche first and equal ones by name", () => {
    const nodes = [niche("1", "Robotics", 2), contact("a", []), niche("2", "Fintech", 2), niche("3", "AI", 5)];
    expect(listExploreMapNiches(nodes).map((node) => node.label)).toEqual(["AI", "Fintech", "Robotics"]);
  });

  it("highlights a niche, its members and the owner", () => {
    const nodes = [contact("owner", [], true), contact("in", ["2", "1"]), contact("out", ["2"]), niche("1", "AI", 1), niche("2", "Fintech", 2)];
    expect(highlightedNodeIds(nodes, null)).toBeNull();
    expect([...highlightedNodeIds(nodes, "1")!]).toEqual(["contact:owner", "contact:in", "niche:1"]);
  });

  it("puts follows and connections in one layer and niche lines in the other", () => {
    const kinds = ["follows", "connected_to", "belongs_to_niche"] as const;
    expect(kinds.map((kind) => isEdgeShown(kind, { follows: true, niches: false }))).toEqual([true, true, false]);
    expect(kinds.map((kind) => isEdgeShown(kind, { follows: false, niches: true }))).toEqual([false, false, true]);
  });
});
