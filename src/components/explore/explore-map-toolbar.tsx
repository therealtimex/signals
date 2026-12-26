"use client";

import { useId } from "react";
import type { ExploreMapNicheNode } from "@/lib/db/queries/explore-map";
import type { ExploreMapLayers } from "@/components/explore/explore-map-utils";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

type ExploreMapToolbarProps = {
  niches: ExploreMapNicheNode[];
  highlightedNicheId: string | null;
  onHighlightNiche: (nicheId: string | null) => void;
  layers: ExploreMapLayers;
  onLayersChange: (layers: ExploreMapLayers) => void;
};

export function ExploreMapToolbar({
  niches,
  highlightedNicheId,
  onHighlightNiche,
  layers,
  onLayersChange,
}: ExploreMapToolbarProps) {
  const id = useId();

  return (
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 border-b border-border px-4 py-3">
      {niches.length > 0 ? (
        <div
          role="group"
          aria-label="Highlight a niche"
          className="-m-1 flex max-h-24 min-w-0 flex-1 basis-64 flex-wrap gap-1.5 overflow-y-auto p-1"
        >
          {niches.map((niche) => {
            const pressed = niche.entityId === highlightedNicheId;
            return (
              <Button
                key={niche.id}
                variant={pressed ? "default" : "outline"}
                size="xs"
                // The same border on every chip: a pressed one keeps its width, and the rows stay.
                className={cn("max-w-full rounded-full px-2.5", pressed && "border border-primary")}
                aria-pressed={pressed}
                onClick={() => onHighlightNiche(pressed ? null : niche.entityId)}
              >
                <span className="truncate">{niche.label}</span>
                <span className="tabular-nums opacity-80">
                  {niche.memberCount}
                  <span className="sr-only">{niche.memberCount === 1 ? " member" : " members"}</span>
                </span>
              </Button>
            );
          })}
        </div>
      ) : null}
      <div role="group" aria-label="Lines on the map" className="flex items-center gap-4 py-0.5">
        <div className="flex items-center gap-2">
          <Switch
            id={`${id}-follows`}
            size="sm"
            checked={layers.follows}
            onCheckedChange={(follows) => onLayersChange({ ...layers, follows })}
          />
          <Label htmlFor={`${id}-follows`} className="text-xs">
            Follows and connections
          </Label>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            id={`${id}-niches`}
            size="sm"
            checked={layers.niches}
            onCheckedChange={(shown) => onLayersChange({ ...layers, niches: shown })}
          />
          <Label htmlFor={`${id}-niches`} className="text-xs">
            Niches
          </Label>
        </div>
      </div>
    </div>
  );
}
