"use client";

import { useEffect, useEffectEvent, useState, type PointerEvent } from "react";

/** In pixels from the upper left corner of the map. */
export type MapArea = { left: number; top: number; right: number; bottom: number };

type Point = { x: number; y: number };

function areaBetween(from: Point, to: Point): MapArea {
  return {
    left: Math.min(from.x, to.x),
    top: Math.min(from.y, to.y),
    right: Math.max(from.x, to.x),
    bottom: Math.max(from.y, to.y),
  };
}

type ExploreMapAreaProps = { onDrawn: (area: MapArea) => void; onCancel: () => void };

/**
 * Lies over the map and takes one drag, by mouse or finger, as a rectangle. `touch-none` keeps the page
 * from scrolling with the finger. The list of people does the same without a pointer.
 */
export function ExploreMapArea({ onDrawn, onCancel }: ExploreMapAreaProps) {
  const [drag, setDrag] = useState<{ from: Point; to: Point } | null>(null);
  const area = drag && areaBetween(drag.from, drag.to);

  const cancelOnEscape = useEffectEvent((event: KeyboardEvent) => {
    // An open dialog has taken its Escape already.
    if (event.key === "Escape" && !event.defaultPrevented) onCancel();
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => cancelOnEscape(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, []);

  // The pointer stays captured outside the map; the area ends at its edge.
  const pointIn = (event: PointerEvent<HTMLDivElement>): Point => {
    const box = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(Math.max(event.clientX - box.left, 0), box.width),
      y: Math.min(Math.max(event.clientY - box.top, 0), box.height),
    };
  };

  return (
    <div
      aria-hidden
      data-testid="explore-map-area"
      className="absolute inset-0 cursor-crosshair touch-none"
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag({ from: pointIn(event), to: pointIn(event) });
      }}
      onPointerMove={(event) => {
        if (drag && event.isPrimary) setDrag({ ...drag, to: pointIn(event) });
      }}
      onPointerUp={(event) => {
        if (!drag || !event.isPrimary) return;
        setDrag(null);
        onDrawn(areaBetween(drag.from, pointIn(event)));
      }}
      onPointerCancel={() => setDrag(null)}
    >
      {area ? (
        <div
          className="pointer-events-none absolute border-2 border-foreground bg-foreground/10"
          style={{ left: area.left, top: area.top, width: area.right - area.left, height: area.bottom - area.top }}
        />
      ) : null}
    </div>
  );
}
