"use client";

import { useCallback, useEffect, useEffectEvent, useMemo, useRef } from "react";
import ForceGraph2D, {
  type ForceGraphMethods,
  type NodeObject,
} from "react-force-graph-2d";
import type { ExploreMapEdge, ExploreMapNode } from "@/lib/db/queries/explore-map";
import {
  buildExploreMapLinkColor,
  nicheTypeResolvedColor,
  withAlpha,
  type ExploreMapThemeColors,
} from "@/components/explore/explore-map-colors";
import {
  CONTACT_NAME_SCALE,
  FIRST_VIEW_MAX_SCALE,
  LABEL_FONT_PX,
  placeExploreMapLabels,
} from "@/components/explore/explore-map-labels";
import { ExploreMapArea, type MapArea } from "@/components/explore/explore-map-area";
import {
  contactNodeVal,
  exploreMapNodeRadius,
  highlightedNodeIds,
  isEdgeShown,
  nicheNodeVal,
  type ExploreMapLayers,
} from "@/components/explore/explore-map-utils";
import { useExploreMapThemeColors } from "@/components/explore/use-explore-map-theme-colors";

type GraphNode = ExploreMapNode & {
  val: number;
  color: string;
  dimmedColor: string;
};

type GraphLink = {
  source: string;
  target: string;
  /** The ids of both ends: the library puts the nodes themselves into source and target. */
  ends: [string, string];
  kind: ExploreMapEdge["kind"];
  color: string;
  lineWidth: number;
  lineDash: number[] | null;
};

type ExploreMapCanvasProps = {
  nodes: ExploreMapNode[];
  edges: ExploreMapEdge[];
  width: number;
  height: number;
  highlightedNicheId: string | null;
  layers: ExploreMapLayers;
  /** Contacts with a ring. */
  chosen: ReadonlyMap<string, string>;
  onContactClick: (contactId: string) => void;
  /** While it is set, the next drag draws an area instead of moving the map. */
  onAreaDrawn: ((contactIds: string[]) => void) | null;
  onAreaCancel: () => void;
};

const FIT_PADDING_PX = 56;
/** Steps of the layout before the first frame. Without them the map outgrows the first view. */
const WARMUP_TICKS = 100;

export function buildExploreMapGraphData(
  nodes: ExploreMapNode[],
  edges: ExploreMapEdge[],
  theme: ExploreMapThemeColors,
): { nodes: GraphNode[]; links: GraphLink[] } {
  // A map has a handful of colors, and withAlpha asks the browser for each one.
  const dimmed = new Map<string, string>();
  const dim = (color: string) => {
    if (!dimmed.has(color)) dimmed.set(color, withAlpha(color, 0.15));
    return dimmed.get(color)!;
  };

  const graphNodes: GraphNode[] = nodes.map((node) => {
    const color =
      node.kind === "niche"
        ? nicheTypeResolvedColor(node.nicheType, theme)
        : node.isOwner
          ? theme.primary
          : theme.mutedForeground;
    const val =
      node.kind === "niche"
        ? nicheNodeVal(node.memberCount)
        : contactNodeVal(node.followersCount, node.isOwner);
    return { ...node, val, color, dimmedColor: dim(color) };
  });

  const graphLinks: GraphLink[] = edges.map((edge) => ({
    source: edge.source,
    target: edge.target,
    ends: [edge.source, edge.target],
    kind: edge.kind,
    color: buildExploreMapLinkColor(edge.kind, edge.mutual, theme),
    lineWidth: edge.kind === "belongs_to_niche" ? 1 : edge.mutual ? 2 : 1,
    lineDash: edge.kind === "belongs_to_niche" ? [4, 4] : null,
  }));

  return { nodes: graphNodes, links: graphLinks };
}

/** An element, so that the tooltip shows a name as text. The library's types name only strings. */
function nameTooltip(node: NodeObject<GraphNode>): string {
  // The library shows no box for an empty string.
  if (!node.label.trim()) return "";
  const name = document.createElement("span");
  name.textContent = node.label;
  return name as unknown as string;
}

export function ExploreMapCanvas({
  nodes,
  edges,
  width,
  height,
  highlightedNicheId,
  layers,
  chosen,
  onContactClick,
  onAreaDrawn,
  onAreaCancel,
}: ExploreMapCanvasProps) {
  const theme = useExploreMapThemeColors();
  const graphRef = useRef<ForceGraphMethods<NodeObject<GraphNode>, GraphLink> | undefined>(
    undefined,
  );
  // The library opens a map with few dots closer than our first view, close enough for names.
  const firstView = useRef<"waiting" | "moving" | "reached">("waiting");

  // New graph data starts the layout again, so it depends on neither the niche nor the layers:
  // those only change the functions below, and each change of one draws a single frame.
  const graphData = useMemo(
    () => buildExploreMapGraphData(nodes, edges, theme),
    [nodes, edges, theme],
  );
  const highlighted = useMemo(
    () => highlightedNodeIds(nodes, highlightedNicheId),
    [nodes, highlightedNicheId],
  );
  const dimmedInk = useMemo(
    () => ({ line: withAlpha(theme.foreground, 0.06), text: withAlpha(theme.foreground, 0.4) }),
    [theme],
  );

  const isChosen = useCallback(
    (node: GraphNode) => node.kind === "contact" && chosen.has(node.entityId),
    [chosen],
  );
  // The library draws a frame for another function here, but not for another `onRenderFramePost`.
  const nodeColor = useCallback(
    (node: NodeObject<GraphNode>) =>
      highlighted === null || highlighted.has(node.id) || isChosen(node) ? node.color : node.dimmedColor,
    [highlighted, isChosen],
  );
  const linkColor = useCallback(
    (link: GraphLink) =>
      highlighted === null || link.ends.every((id) => highlighted.has(id))
        ? link.color
        : dimmedInk.line,
    [highlighted, dimmedInk],
  );
  const linkVisibility = useCallback((link: GraphLink) => isEdgeShown(link.kind, layers), [layers]);

  const drawRings = (ctx: CanvasRenderingContext2D, scale: number) => {
    ctx.save();
    ctx.lineWidth = 2.5 / scale;
    ctx.strokeStyle = theme.foreground;
    for (const node of graphData.nodes as NodeObject<GraphNode>[]) {
      if (node.x === undefined || node.y === undefined || !isChosen(node)) continue;
      ctx.beginPath();
      ctx.arc(node.x, node.y, exploreMapNodeRadius(node.val) + 3 / scale, 0, 2 * Math.PI);
      ctx.stroke();
    }
    ctx.restore();
  };

  const takeArea = ({ left, top, right, bottom }: MapArea) => {
    const graph = graphRef.current;
    if (!graph) return;
    const inside = (graphData.nodes as NodeObject<GraphNode>[]).filter((node) => {
      if (node.kind !== "contact" || node.x === undefined || node.y === undefined) return false;
      const { x, y } = graph.graph2ScreenCoords(node.x, node.y);
      return x >= left && x <= right && y >= top && y <= bottom;
    });
    onAreaDrawn?.(inside.map((node) => node.entityId));
  };

  /** After the dots, so that none of them covers a label. */
  const drawLabels = (ctx: CanvasRenderingContext2D, scale: number) => {
    ctx.save();
    ctx.font = `${LABEL_FONT_PX / scale}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    ctx.lineWidth = 4 / scale;
    ctx.strokeStyle = theme.background;
    if (firstView.current === "moving" && scale < CONTACT_NAME_SCALE) firstView.current = "reached";
    const labels = placeExploreMapLabels(
      graphData.nodes,
      scale,
      highlighted,
      firstView.current === "reached" && scale >= CONTACT_NAME_SCALE,
      (text) => ctx.measureText(text).width,
    );
    for (const { node, text, x, y } of labels) {
      ctx.strokeText(text, x, y);
      ctx.fillStyle =
        highlighted === null || highlighted.has(node.id) ? theme.foreground : dimmedInk.text;
      ctx.fillText(text, x, y);
    }
    ctx.restore();
  };

  const showWholeMap = useEffectEvent(() => {
    const graph = graphRef.current;
    const box = graph?.getGraphBbox();
    if (!graph || !box) return;
    const [left, right] = box.x;
    const [top, bottom] = box.y;
    const fit = Math.min(
      (width - 2 * FIT_PADDING_PX) / (right - left),
      (height - 2 * FIT_PADDING_PX) / (bottom - top),
    );
    graph.centerAt((left + right) / 2, (top + bottom) / 2, 400);
    graph.zoom(Math.min(fit, FIRST_VIEW_MAX_SCALE), 400);
    if (firstView.current === "waiting") firstView.current = "moving";
  });

  useEffect(() => {
    if (graphData.nodes.length === 0) return;
    const timer = window.setTimeout(() => showWholeMap(), 250);
    return () => window.clearTimeout(timer);
  }, [graphData]);

  return (
    <>
      <ForceGraph2D
        ref={graphRef}
        width={width}
        height={height}
        graphData={graphData}
        warmupTicks={WARMUP_TICKS}
        nodeId="id"
        nodeLabel={nameTooltip}
        nodeVal="val"
        nodeColor={nodeColor}
        linkColor={linkColor}
        linkVisibility={linkVisibility}
        linkWidth="lineWidth"
        linkLineDash="lineDash"
        onNodeClick={(node) => {
          const graphNode = node as GraphNode;
          if (graphNode.kind === "contact") {
            onContactClick(graphNode.entityId);
          }
        }}
        onRenderFramePost={(ctx, scale) => {
          drawRings(ctx, scale);
          drawLabels(ctx, scale);
        }}
      />
      {onAreaDrawn ? <ExploreMapArea onDrawn={takeArea} onCancel={onAreaCancel} /> : null}
    </>
  );
}
