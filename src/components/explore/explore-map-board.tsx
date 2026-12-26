"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ExploreMapEdge, ExploreMapNode } from "@/lib/db/queries/explore-map";
import { ExploreMapCanvas } from "@/components/explore/explore-map-force-graph";
import { ExploreMapToolbar } from "@/components/explore/explore-map-toolbar";
import { listExploreMapNiches, type ExploreMapLayers } from "@/components/explore/explore-map-utils";

type ExploreMapBoardProps = {
  nodes: ExploreMapNode[];
  edges: ExploreMapEdge[];
  onContactClick: (contactId: string) => void;
  /** What lies on top of the map. */
  children: ReactNode;
};

/** The map with its toolbar. Chips and switches change only what is drawn; nothing is loaded. */
export function ExploreMapBoard({ nodes, edges, onContactClick, children }: ExploreMapBoardProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [highlightedNicheId, setHighlightedNicheId] = useState<string | null>(null);
  const [layers, setLayers] = useState<ExploreMapLayers>({ follows: true, niches: true });
  const mapRef = useRef<HTMLDivElement>(null);
  const niches = useMemo(() => listExploreMapNiches(nodes), [nodes]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      setSize({
        width: Math.floor(entry.contentRect.width),
        height: Math.floor(entry.contentRect.height),
      });
    });
    observer.observe(map);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="flex h-[calc(100vh-12rem)] min-h-[28rem] flex-col rounded-xl border border-border bg-card/40">
      <ExploreMapToolbar
        niches={niches}
        highlightedNicheId={highlightedNicheId}
        onHighlightNiche={setHighlightedNicheId}
        layers={layers}
        onLayersChange={setLayers}
      />
      <div className="relative min-h-0 flex-1">
        {children}
        <div ref={mapRef} className="absolute inset-0 overflow-hidden rounded-b-xl">
          {size.width > 0 && size.height > 0 ? (
            <ExploreMapCanvas
              nodes={nodes}
              edges={edges}
              width={size.width}
              height={size.height}
              highlightedNicheId={highlightedNicheId}
              layers={layers}
              onContactClick={onContactClick}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
