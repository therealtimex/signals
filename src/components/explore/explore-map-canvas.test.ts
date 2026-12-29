// @vitest-environment happy-dom

import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExploreMapCanvas } from "@/components/explore/explore-map-canvas";
import type { ExploreMapEdge, ExploreMapNode } from "@/lib/db/queries/explore-map";

type Drawn = { id: string; label: string; color: string; dimmedColor: string };
type Line = { kind: string; color: string };
type GraphProps = {
  graphData: { nodes: Drawn[]; links: Line[] };
  nodeLabel: string | ((node: object) => string | HTMLElement);
  warmupTicks?: number;
  nodeColor: (node: Drawn) => string;
  linkColor: (link: Line) => string;
  linkVisibility: (link: Line) => boolean;
  onNodeClick: (node: object) => void;
  nodeCanvasObject?: (node: object, ctx: CanvasRenderingContext2D, scale: number) => void;
  onRenderFramePost?: (ctx: CanvasRenderingContext2D, scale: number) => void;
};

const graph = vi.hoisted(() => ({
  props: null as unknown,
  box: { x: [0, 0], y: [0, 0] },
  zoom: vi.fn(),
  centerAt: vi.fn(),
}));
vi.mock("react-force-graph-2d", async () => {
  const { useImperativeHandle } = await import("react");
  function ForceGraph({ ref, ...props }: { ref: React.Ref<unknown> }) {
    graph.props = props;
    useImperativeHandle(ref, () => ({
      getGraphBbox: () => graph.box,
      zoom: graph.zoom,
      centerAt: graph.centerAt,
      zoomToFit: () => {},
      graph2ScreenCoords: (x: number, y: number) => ({ x: x / 2 + 100, y: y / 2 + 100 }),
    }));
    return null;
  }
  return { default: ForceGraph };
});

const contact = (id: string, label: string, nicheIds: string[], isOwner = false): ExploreMapNode => ({
  id: `contact:${id}`,
  kind: "contact",
  entityId: id,
  label,
  avatarUrl: null,
  isOwner,
  followersCount: 100,
  nicheIds,
});
const niche = (id: string, label: string): ExploreMapNode => ({
  id: `niche:${id}`,
  kind: "niche",
  entityId: id,
  label,
  nicheType: "interest",
  memberCount: 1,
});
const edge = (source: string, target: string, kind: ExploreMapEdge["kind"]): ExploreMapEdge => ({
  id: `${source}-${target}`,
  source,
  target,
  kind,
  mutual: null,
  weight: null,
});
const NODES = [
  contact("owner", "Olivia Owner", [], true),
  contact("a", "Alice Hill", ["ai"]),
  contact("b", "Bruno Berg", ["climate"]),
  niche("ai", "AI agents"),
  niche("climate", "Climate tech"),
];
const EDGES = [
  edge("contact:a", "contact:owner", "follows"),
  edge("contact:b", "contact:owner", "connected_to"),
  edge("contact:a", "niche:ai", "belongs_to_niche"),
  edge("contact:b", "niche:climate", "belongs_to_niche"),
];

const LAYERS = { follows: true, niches: true };
const NOBODY = new Map<string, string>();

const props = () => graph.props as GraphProps;

type Outline = { color: unknown; width: number; at: number[] };
type Label = { text: string; color: unknown; font: string; align: unknown; at: number[]; outline?: Outline };

/** The labels that one frame draws, whichever of the library's hooks draws them. */
function labelsAt(scale: number, distance = 200): Label[] {
  const labels: Label[] = [];
  const outlines = new Map<string, Outline>();
  let saved = 0;
  const ctx = {
    font: "10px sans-serif",
    save: () => saved++,
    restore: () => saved--,
    // A letter is half as wide as the font is high.
    measureText: (text: string) => ({ width: (text.length * parseFloat(ctx.font)) / 2 }),
    strokeText: (text: string, ...at: number[]) =>
      outlines.set(text, { color: ctx.strokeStyle, width: ctx.lineWidth, at }),
    fillText: (text: string, ...at: number[]) =>
      labels.push({ text, color: ctx.fillStyle, font: ctx.font, align: ctx.textAlign, at, outline: outlines.get(text) }),
  } as unknown as CanvasRenderingContext2D;
  props().graphData.nodes.forEach((node, index) => Object.assign(node, { x: index * distance, y: 0 }));
  for (const node of props().graphData.nodes) props().nodeCanvasObject?.(node, ctx, scale);
  props().onRenderFramePost?.(ctx, scale);
  expect(saved).toBe(0);
  return labels.sort((a, b) => a.text.localeCompare(b.text));
}
const textsAt = (scale: number) => labelsAt(scale).map(({ text }) => text);

/** Lets the map move to its first view. */
function open() {
  act(() => vi.advanceTimersByTime(300));
  labelsAt(2.4);
}

describe("ExploreMapCanvas", () => {
  let root: Root;
  let container: HTMLElement;
  const onContactClick = vi.fn();

  async function render(changed: Partial<ComponentProps<typeof ExploreMapCanvas>> = {}) {
    await act(async () => {
      root.render(
        createElement(ExploreMapCanvas, {
          nodes: NODES,
          edges: EDGES,
          width: 800,
          height: 600,
          highlightedNicheId: null,
          layers: LAYERS,
          chosen: NOBODY,
          onContactClick,
          onAreaDrawn: null,
          onAreaCancel: () => {},
          ...changed,
        }),
      );
    });
  }

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    vi.clearAllMocks();
    for (const [name, value] of [["primary", "#3366cc"], ["foreground", "#111111"], ["background", "#ffffff"], ["muted-foreground", "#666666"], ["chart-1", "#22aa88"]]) {
      document.documentElement.style.setProperty(`--${name}`, value);
    }
    container = document.createElement("div");
    root = createRoot(container);
    await render();
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("names only the owner and the niches until the map is zoomed in", () => {
    open();
    for (const scale of [1.6, 0.5, 2.4]) {
      expect(textsAt(scale)).toEqual(["AI agents", "Climate tech", "Olivia Owner"]);
    }
    expect(textsAt(3)).toEqual(["AI agents", "Alice Hill", "Bruno Berg", "Climate tech", "Olivia Owner"]);
  });

  it("names no contact before the first view is reached, however close the library opens the map", () => {
    const first = ["AI agents", "Climate tech", "Olivia Owner"];
    for (const scale of [1, 4]) expect(textsAt(scale)).toEqual(first);
    act(() => vi.advanceTimersByTime(300));
    for (const scale of [4, 2.6, 2.4]) expect(textsAt(scale)).toEqual(first);
    expect(textsAt(2.5)).toContain("Alice Hill");
  });

  it("draws every label with an outline in the color of the background", () => {
    const labels = labelsAt(1);
    expect(labels).toHaveLength(3);
    for (const { color, outline } of labels) expect([color, outline?.color]).toEqual(["#111111", "#ffffff"]);
  });

  it("keeps the size of the labels on the screen at every zoom, centered on their dots", () => {
    // The library scales the canvas, so a size on the screen is the size on the canvas times the zoom.
    for (const scale of [0.5, 1, 2]) {
      const labels = labelsAt(scale);
      expect(labels).toHaveLength(3);
      for (const { font, align, at, outline } of labels) {
        expect([parseFloat(font) * scale, outline!.width * scale, align]).toEqual([12, 4, "center"]);
        expect(outline!.at).toEqual(at);
      }
      expect(labels.map(({ at }) => at[0])).toEqual([600, 800, 0]);
    }
  });

  it("names contacts that are close together once their names have room on the screen", () => {
    open();
    // 40 apart at a zoom of 3 are 120 on the screen, and the names are 60 wide there.
    expect(labelsAt(3, 40).map(({ text }) => text)).toEqual(expect.arrayContaining(["Alice Hill", "Bruno Berg"]));
  });

  it("runs the first steps of the layout before the first frame", () => {
    expect(props().warmupTicks).toBe(100);
  });

  it("gives the library the same functions after a render that changes nothing", async () => {
    const before = props();
    await render();
    expect(props()).not.toBe(before);
    for (const key of ["graphData", "nodeColor", "linkColor", "linkVisibility", "nodeLabel"] as const) {
      expect(props()[key]).toBe(before[key]);
    }
  });

  it.each([
    contact("owner", "Olivia <b>Owner</b>", [], true),
    contact("a", "Alice <b>Hill</b> & Co", []),
    niche("ai", "AI <b>agents</b>"),
  ])("shows the name of $id as text in the tooltip", (node) => {
    const { nodeLabel } = props();
    const shown = typeof nodeLabel === "function" ? nodeLabel(node) : node.label;
    // The library inserts a string as HTML and an element as it is.
    const tooltip = document.createElement("div");
    if (typeof shown === "string") tooltip.innerHTML = shown;
    else tooltip.append(shown);
    expect(tooltip.textContent).toBe(node.label);
    expect(tooltip.querySelector("b")).toBeNull();
  });

  it.each(["", "  "])("shows no tooltip for the name %j", (name) => {
    const { nodeLabel } = props();
    const node = contact("z", name, []);
    expect(typeof nodeLabel === "function" ? nodeLabel(node) : node.label).toBe("");
  });

  it("starts below the zoom that names contacts, however much room there is", () => {
    graph.box = { x: [-10, 30], y: [-20, 20] };
    act(() => vi.advanceTimersByTime(300));
    expect(graph.centerAt).toHaveBeenCalledWith(10, 0, 400);
    expect(graph.zoom).toHaveBeenCalledWith(2.4, 400);
  });

  it("shows the whole map when it is large", () => {
    graph.box = { x: [-500, 500], y: [-100, 100] };
    act(() => vi.advanceTimersByTime(300));
    expect(graph.zoom).toHaveBeenCalledWith(0.688, 400);
  });

  it("dims what is outside the highlighted niche and keeps the layout", async () => {
    open();
    const before = props().graphData;
    await render({ highlightedNicheId: "ai" });
    const { graphData, nodeColor, linkColor } = props();
    expect(graphData).toBe(before);
    const bright = graphData.nodes.filter((node) => nodeColor(node) === node.color);
    expect(bright.map((node) => node.label)).toEqual(["Olivia Owner", "Alice Hill", "AI agents"]);
    for (const node of graphData.nodes) expect(node.dimmedColor).not.toBe(node.color);
    expect(graphData.links.map((link) => linkColor(link) === link.color)).toEqual([true, false, true, false]);
    const labels = labelsAt(3);
    expect(labels.map(({ text }) => text)).toEqual(["AI agents", "Alice Hill", "Climate tech", "Olivia Owner"]);
    const brightLabels = labels.filter(({ color }) => color === "#111111").map(({ text }) => text);
    expect(brightLabels).toEqual(["AI agents", "Alice Hill", "Olivia Owner"]);

    await render();
    expect(props().graphData.nodes.every((node) => props().nodeColor(node) === node.color)).toBe(true);
  });

  it("hides the lines of a layer that is off and keeps the layout", async () => {
    const before = props().graphData;
    const shown = () => props().graphData.links.filter(props().linkVisibility).map((link) => link.kind);
    await render({ layers: { follows: false, niches: true } });
    expect(shown()).toEqual(["belongs_to_niche", "belongs_to_niche"]);
    await render({ layers: { follows: true, niches: false } });
    expect(shown()).toEqual(["follows", "connected_to"]);
    expect(props().graphData).toBe(before);
  });

  it("draws a ring around each chosen contact, keeps it bright and draws the frame again", async () => {
    const before = props();
    await render({ highlightedNicheId: "ai", chosen: new Map([["b", "Bruno Berg"]]) });
    const { graphData, nodeColor, onRenderFramePost } = props();
    expect(graphData).toBe(before.graphData);
    expect(nodeColor).not.toBe(before.nodeColor);
    graphData.nodes.forEach((node, index) => Object.assign(node, { x: index * 200, y: 0 }));
    const bruno = graphData.nodes.find((node) => node.label === "Bruno Berg")!;
    expect(nodeColor(bruno)).toBe(bruno.color);
    const arc = vi.fn();
    const ctx = new Proxy({ arc, measureText: () => ({ width: 10 }) }, { get: (own, key) => Reflect.get(own, key) ?? (() => {}) });
    onRenderFramePost!(ctx as unknown as CanvasRenderingContext2D, 1);
    expect(arc.mock.calls.map(([x, y]) => [x, y])).toEqual([[400, 0]]);
  });

  it("takes the contacts inside a drawn area of the map, from any corner, and Escape cancels it", async () => {
    const onAreaDrawn = vi.fn();
    const onAreaCancel = vi.fn();
    await render({ onAreaDrawn, onAreaCancel });
    // On the screen: owner 100, Alice 200, Bruno 300, the niches 400 and 500, all at a height of 100.
    props().graphData.nodes.forEach((node, index) => Object.assign(node, { x: index * 200, y: 0 }));
    const area = container.querySelector<HTMLElement>('[data-testid="explore-map-area"]')!;
    // Else the page scrolls with the finger.
    expect(area.classList).toContain("touch-none");
    area.setPointerCapture = () => {};
    // The map ends between Alice and Bruno.
    area.getBoundingClientRect = () => new DOMRect(0, 0, 250, 600);
    const point = (type: string, clientX: number, clientY: number, isPrimary = true) =>
      act(async () => {
        area.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, clientX, clientY, isPrimary }));
      });
    await point("pointerdown", 420, 150);
    await point("pointerdown", 0, 0, false);
    await point("pointermove", 200, 60);
    await point("pointerup", 150, 50);
    await point("pointerdown", 0, 0);
    await point("pointerup", 250, 60);
    await point("pointerdown", 0, 120);
    await point("pointerup", 250, 200);
    expect(onAreaDrawn.mock.calls).toEqual([[["a"]], [[]], [[]]]);

    // Else the browser takes a fast drag for a flick, which swallows the next tap.
    const move = new Event("touchmove", { cancelable: true });
    area.dispatchEvent(move);
    expect(move.defaultPrevented).toBe(true);

    const takenByDialog = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    takenByDialog.preventDefault();
    document.dispatchEvent(takenByDialog);
    expect(onAreaCancel).not.toHaveBeenCalled();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onAreaCancel).toHaveBeenCalledOnce();
  });

  it("opens a contact on a click, not a niche", () => {
    props().onNodeClick(NODES[3]);
    expect(onContactClick).not.toHaveBeenCalled();
    props().onNodeClick(NODES[1]);
    expect(onContactClick).toHaveBeenCalledWith("a");
  });
});
