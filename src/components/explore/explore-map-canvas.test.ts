// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExploreMapCanvas } from "@/components/explore/explore-map-canvas";
import type { ExploreMapNode } from "@/lib/db/queries/explore-map";

type GraphProps = {
  graphData: { nodes: { label: string }[] };
  nodeLabel: string | ((node: object) => string | HTMLElement);
};

const graph = vi.hoisted(() => ({ props: null as unknown }));
vi.mock("react-force-graph-2d", () => ({
  default: (props: unknown) => {
    graph.props = props;
    return null;
  },
}));

const contact = (id: string, label: string, isOwner: boolean): ExploreMapNode => ({
  id: `contact:${id}`,
  kind: "contact",
  entityId: id,
  label,
  avatarUrl: null,
  isOwner,
  followersCount: null,
  nicheIds: [],
});
const NODES: ExploreMapNode[] = [
  contact("owner", "Olivia <b>Owner</b>", true),
  contact("a", "Alice <b>Hill</b> & Co", false),
  { id: "niche:ai", kind: "niche", entityId: "ai", label: "AI <b>agents</b>", nicheType: "interest", memberCount: 1 },
];

describe("ExploreMapCanvas", () => {
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.createElement("div"));
    act(() =>
      root.render(
        createElement(ExploreMapCanvas, { nodes: NODES, edges: [], width: 800, height: 600, onContactClick: () => {} }),
      ),
    );
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it.each([0, 1, 2])("shows the name of node %i as text in the tooltip", (index) => {
    const { graphData, nodeLabel } = graph.props as GraphProps;
    const node = graphData.nodes[index];
    const shown = typeof nodeLabel === "function" ? nodeLabel(node) : node.label;
    // The library inserts a string as HTML and an element as it is.
    const tooltip = document.createElement("div");
    if (typeof shown === "string") tooltip.innerHTML = shown;
    else tooltip.append(shown);
    expect(tooltip.textContent).toBe(NODES[index].label);
    expect(tooltip.querySelector("b")).toBeNull();
  });
});
