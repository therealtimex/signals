"use client";

import { useEffect, useEffectEvent, useState, type PointerEvent } from "react";

/** In pixels from the upper left corner of the map. */
export type MapArea = { left: number; top: number; right: number; bottom: number };

type Drag = { fromX: number; fromY: number; toX: number; toY: number };

function toArea({ fromX, fromY, toX, toY }: Drag): MapArea {
  return {
    left: Math.min(fromX, toX),
    top: Math.min(fromY, toY),
    right: Math.max(fromX, toX),
    bottom: Math.max(fromY, toY),
  };
}

type ExploreMapAreaProps = { onDrawn: (area: MapArea) => void; onCancel: () => void };

/**
 * Lies over the map and takes one drag, by mouse or finger, as a rectangle. `touch-none` keeps the page
 * from scrolling with the finger. The list of people does the same without a pointer.
 */
export function ExploreMapArea({ onDrawn, onCancel }: ExploreMapAreaProps) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const area = drag && toArea(drag);

  const cancelOnEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key === "Escape") onCancel();
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => cancelOnEscape(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, []);

  const pointIn = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };

  return (
    <div
      aria-hidden
      data-testid="explore-map-area"
      className="absolute inset-0 cursor-crosshair touch-none"
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const { x, y } = pointIn(event);
        setDrag({ fromX: x, fromY: y, toX: x, toY: y });
      }}
      onPointerMove={(event) => {
        if (!drag || !event.isPrimary) return;
        const { x, y } = pointIn(event);
        setDrag({ ...drag, toX: x, toY: y });
      }}
      onPointerUp={(event) => {
        if (!drag || !event.isPrimary) return;
        const { x, y } = pointIn(event);
        setDrag(null);
        onDrawn(toArea({ ...drag, toX: x, toY: y }));
      }}
      onPointerCancel={() => setDrag(null)}
    >
      {area ? (
        <div
          className="pointer-events-none absolute border-2 border-foreground bg-foreground/10"
          style={{
            left: area.left,
            top: area.top,
            width: area.right - area.left,
            height: area.bottom - area.top,
          }}
        />
      ) : null}
    </div>
  );
}
