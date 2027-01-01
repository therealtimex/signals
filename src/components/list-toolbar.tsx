"use client";

import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { SlidersHorizontal, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { countListFilters, type ListChip } from "@/lib/list-chips";
import { cn } from "@/lib/utils";

/** The browser leaves the focus where it is when an element can't be seen. */
function focusFirstOf(elements: Iterable<HTMLElement | null | undefined>) {
  for (const element of elements) {
    element?.focus();
    if (element && document.activeElement === element) return;
  }
}

type ListToolbarProps<Chip> = {
  search: ReactNode;
  add: ReactNode;
  chips: Chip[];
  onRemove: (chip: Chip) => void;
  /** The menus. On a narrow screen they are behind a button that says how many filters are set. */
  children: ReactNode;
};

/** What stands above a list, of contacts or companies: the search, the menus, and a chip for each filter that no menu shows. */
export function ListToolbar<Chip extends ListChip>({ search, add, chips, onRemove, children }: ListToolbarProps<Chip>) {
  const [isOpen, setIsOpen] = useState(false);
  const menusId = useId();
  const toolbar = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menus = useRef<HTMLDivElement>(null);
  /** The chip that was taken off, and the others in the order in which they get the focus. */
  const removed = useRef<{ id: string; next: string[] } | null>(null);
  const count = countListFilters(chips);
  const shown = isOpen ? chips.filter((chip) => !chip.isInMenu) : chips;

  function remove(chip: Chip) {
    const at = shown.indexOf(chip);
    removed.current = { id: chip.id, next: [...shown.slice(at + 1), ...shown.slice(0, at).reverse()].map(({ id }) => id) };
    onRemove(chip);
  }

  function toggle() {
    setIsOpen(!isOpen);
    // Safari doesn't do it on a click.
    button.current?.focus();
  }

  // The chip goes when the page has answered, and the focus with it.
  useEffect(() => {
    if (!removed.current || chips.some(({ id }) => id === removed.current?.id)) return;
    const { next } = removed.current;
    removed.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const left = new Map([...toolbar.current!.querySelectorAll<HTMLElement>("[data-chip]")].map((one) => [one.dataset.chip, one]));
    focusFirstOf([...next.map((id) => left.get(id)), button.current, menus.current!.querySelector("button")]);
  }, [chips]);

  /** What has the focus here. It stays when that gets hidden, because a browser can take the focus away before the resize is told. */
  const focused = useRef<HTMLElement | null>(null);

  // "Clear filters" goes with the last filter, and the focus with it.
  useEffect(() => {
    if (removed.current || focused.current?.isConnected !== false) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    focusFirstOf([button.current, menus.current!.querySelector("button")]);
  }, [chips]);

  /** Turning a tablet hides the menus or the button. The one with the focus, or with an open menu, must not get lost. */
  const keepFocus = useEffectEvent(() => {
    const openMenu = menus.current!.querySelector<HTMLElement>('[data-state="open"]');
    const inUse = openMenu ?? focused.current;
    if (!inUse?.isConnected || inUse.getClientRects().length > 0) return;
    const active = document.activeElement;
    if (!openMenu && active && active !== document.body && active !== inUse) return;
    if (!menus.current!.contains(inUse)) return focusFirstOf([menus.current!.querySelector("button")]);
    flushSync(() => setIsOpen(true));
    if (!openMenu) inUse.focus();
  });
  useEffect(() => {
    const onResize = () => keepFocus();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return (
    <div
      ref={toolbar}
      className="flex flex-col gap-3"
      onFocus={(event) => {
        // A menu's list is elsewhere on the page.
        focused.current = event.currentTarget.contains(event.target) ? event.target : null;
      }}
      onBlur={({ target }) => {
        if (target.getClientRects().length > 0) focused.current = null;
      }}
    >
      <div className="flex flex-wrap items-center gap-3">
        {search}
        <Button ref={button} type="button" variant="outline" className="gap-1.5 lg:hidden" aria-expanded={isOpen} aria-controls={menusId} onClick={toggle}>
          <SlidersHorizontal className="h-4 w-4" />
          {count > 0 ? `Filters (${count})` : "Filters"}
        </Button>
        {add}
        <div ref={menus} id={menusId} className={cn("w-full flex-wrap items-center gap-3 lg:contents", isOpen ? "flex" : "hidden")}>
          {children}
        </div>
      </div>
      {shown.length > 0 ? (
        <div className={cn("flex flex-wrap items-center gap-2", shown.every((chip) => chip.isInMenu) && "lg:hidden")}>
          {shown.map((chip) => (
            <Badge key={chip.id} variant="secondary" className={cn("max-w-full gap-1 pr-1 font-normal", chip.isInMenu && "lg:hidden")}>
              <span className="truncate">{chip.label}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-5 w-5 shrink-0 hover:bg-transparent"
                data-chip={chip.id}
                aria-label={`Remove ${chip.label}`}
                onClick={() => remove(chip)}
              >
                <X className="h-3 w-3" />
              </Button>
            </Badge>
          ))}
        </div>
      ) : null}
    </div>
  );
}
