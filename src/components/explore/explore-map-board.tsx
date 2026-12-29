"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Rocket } from "lucide-react";
import type { ExploreMapEdge, ExploreMapNode } from "@/lib/db/queries/explore-map";
import { ExploreMapCanvas } from "@/components/explore/explore-map-force-graph";
import { ExploreMapToolbar } from "@/components/explore/explore-map-toolbar";
import { ExploreMapChoice, OVER_MAP, type ChoiceMode } from "@/components/explore/explore-map-choice";
import {
  addChosen,
  listExploreMapNiches,
  listExploreMapPeople,
  toggleChosen,
  type ChosenPeople,
  type ExploreMapLayers,
} from "@/components/explore/explore-map-utils";
import { Button } from "@/components/ui/button";
import { formatPeopleCount, getNewLaunchHref } from "@/lib/launches-display";
import { nichePageHref } from "@/lib/niches/niche-page";
import { cn } from "@/lib/utils";

type ExploreMapBoardProps = {
  nodes: ExploreMapNode[];
  edges: ExploreMapEdge[];
  onContactClick: (contactId: string) => void;
  chosen: ChosenPeople;
  onChosenChange: (chosen: ChosenPeople) => void;
  /** What lies on top of the map. */
  children: ReactNode;
};

/**
 * The map with its toolbar. Chips and switches change only what is drawn; nothing is loaded, and so
 * the link to a new launch isn't prefetched.
 */
export function ExploreMapBoard({
  nodes,
  edges,
  onContactClick,
  chosen,
  onChosenChange,
  children,
}: ExploreMapBoardProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [highlightedNicheId, setHighlightedNicheId] = useState<string | null>(null);
  const [layers, setLayers] = useState<ExploreMapLayers>({ follows: true, niches: true });
  // Null until choosing was on for the first time: then there is no number to announce yet.
  const [mode, setMode] = useState<ChoiceMode | null>(null);
  const isChoosing = mode === "choose" || mode === "area";
  const mapRef = useRef<HTMLDivElement>(null);
  const niches = useMemo(() => listExploreMapNiches(nodes), [nodes]);
  const people = useMemo(() => listExploreMapPeople(nodes), [nodes]);
  const highlighted = niches.find((niche) => niche.entityId === highlightedNicheId);

  const handleContactClick = (contactId: string) => {
    if (!isChoosing) return onContactClick(contactId);
    const person = people.find(({ id }) => id === contactId);
    if (person) onChosenChange(toggleChosen(chosen, person));
  };
  const addArea = (contactIds: string[]) => {
    const inArea = new Set(contactIds);
    const inside = people.filter(({ id }) => inArea.has(id));
    // With nobody in it, the next drag draws another one.
    if (inside.length === 0) return;
    onChosenChange(addChosen(chosen, inside));
    setMode("choose");
  };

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
        {/* Over the map, so that the map keeps its size when a niche is highlighted or somebody chosen. */}
        <ExploreMapChoice
          mode={mode ?? "off"}
          onModeChange={setMode}
          people={people}
          chosen={chosen}
          onChosenChange={onChosenChange}
        >
          {highlighted ? (
            <>
              <Button asChild size="sm" className="max-w-full">
                <Link href={getNewLaunchHref(highlighted.entityId)} prefetch={false}>
                  <Rocket aria-hidden />
                  <span className="truncate">New launch for {highlighted.label}</span>
                </Link>
              </Button>
              <Button asChild size="sm" variant="outline" className={cn("max-w-full", OVER_MAP)}>
                <Link href={nichePageHref(highlighted.entityId)} prefetch={false}>
                  <span className="truncate">About {highlighted.label}</span>
                </Link>
              </Button>
            </>
          ) : null}
        </ExploreMapChoice>
        <p role="status" className="sr-only">
          {isChoosing || chosen.size > 0
            ? `${formatPeopleCount(chosen.size)} chosen.`
            : highlighted
              ? `Two links after the map’s controls: the first starts a launch for ${highlighted.label}, the second opens the page of this niche.`
              : mode === "off"
                ? "0 people chosen."
                : ""}
        </p>
        <div ref={mapRef} className="absolute inset-0 overflow-hidden rounded-b-xl">
          {size.width > 0 && size.height > 0 ? (
            <ExploreMapCanvas
              nodes={nodes}
              edges={edges}
              width={size.width}
              height={size.height}
              highlightedNicheId={highlightedNicheId}
              layers={layers}
              chosen={chosen}
              onContactClick={handleContactClick}
              onAreaDrawn={mode === "area" ? addArea : null}
              onAreaCancel={() => setMode("choose")}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
