"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { findTagClash } from "@/lib/orgs/org-list-filters";
import { foldForSearch, foldSearchNeedle } from "@/lib/search-text";

/** From this many tags on, the menu has a search. */
const SEARCH_FROM = 10;

type TagFilterMenuProps = {
  label: string;
  options: string[];
  selected: string[];
  max: number;
  /** The tags of the menu that means the opposite. */
  opposite: string[];
  /** What was ticked and what was taken off. */
  onApply: (added: string[], removed: string[]) => void;
};

/** Safari says 229 for the key that ends a composed word. */
const isComposing = (event: globalThis.KeyboardEvent) => event.isComposing || event.keyCode === 229;

/** A menu with a checkbox for each tag. It stays open for several, and applies them once when it closes. */
export function TagFilterMenu({ label, options, selected, max, opposite, onApply }: TagFilterMenuProps) {
  // Only what was done in the open menu, because Back can change `selected` meanwhile.
  const [draft, setDraft] = useState<{ on: string[]; off: string[]; page: string } | null>(null);
  const [search, setSearch] = useState("");
  const menu = useRef<HTMLDivElement>(null);
  const { on, off, page } = draft ?? { on: [], off: [], page: "" };
  const known = new Set(selected);
  const takenOff = new Set(off);
  const all = [...new Set([...selected.filter((tag) => !takenOff.has(tag)), ...on])];
  const chosen = all.slice(0, max);
  const noRoom = all.slice(max);
  const checked = new Set(chosen);
  const isFull = chosen.length >= max;
  // Whatever is chosen has a checkbox, also when no company in the list has the tag any more.
  const tags = [...new Set([...selected, ...options, ...off, ...on])];
  const needle = search.trim() ? foldSearchNeedle(search) : "";
  const isWanted = (tag: string) => needle === "" || (needle !== null && foldForSearch(tag).includes(needle));
  const shown = tags.filter(isWanted);
  const clash = findTagClash(chosen, opposite);

  // Back can bring so many tags that the checkbox with the focus can't be used any more. The keys would do nothing then.
  useEffect(() => {
    if (isFull && document.activeElement?.matches("body, :disabled")) menu.current?.focus();
  }, [isFull]);

  if (!draft && options.length === 0) return null;

  function handleOpenChange(open: boolean) {
    setSearch("");
    setDraft(open ? { on: [], off: [], page: window.location.pathname } : null);
    // After Back to another page the address is that page's at once, long before it shows. A choice would take somebody back here.
    if (open || window.location.pathname !== page) return;
    const added = chosen.filter((tag) => !known.has(tag));
    const removed = selected.filter((tag) => !checked.has(tag));
    if (added.length > 0 || removed.length > 0) onApply(added, removed);
  }

  function toggle(tag: string, isOn: boolean) {
    // Without those that had no room: they aren't ticked any more.
    const ticked = on.filter((one) => one !== tag && checked.has(one));
    setDraft({ on: isOn ? [...ticked, tag] : ticked, off: isOn ? off.filter((one) => one !== tag) : [...off, tag], page });
  }

  /** The search and the checkboxes, in the order in which the arrow keys go through them. */
  const stops = () => [...menu.current!.querySelectorAll<HTMLElement>("input, [role=checkbox]:not(:disabled)")];

  /** On a touch screen, the focus in the search would open the keyboard over the tags. */
  const focusFirst = () => (matchMedia("(pointer: coarse)").matches ? menu.current! : stops()[0])?.focus();

  function handleKeys(event: KeyboardEvent) {
    // While an input method composes a word, the keys belong to it.
    if (isComposing(event.nativeEvent)) return;
    const places = stops();
    const boxes = places.filter((one) => one.tagName !== "INPUT");
    const at = places.indexOf(event.target as HTMLElement);
    const inSearch = event.target instanceof HTMLInputElement;
    let next: HTMLElement | undefined;
    if (event.key === "ArrowDown") next = at < 0 ? boxes[0] : places[at + 1];
    else if (event.key === "ArrowUp") next = at < 0 ? places[0] : places[at - 1];
    else if (!inSearch && (event.key === "Home" || event.key === "PageUp")) next = boxes[0];
    else if (!inSearch && (event.key === "End" || event.key === "PageDown")) next = boxes.at(-1);
    else return;
    event.preventDefault();
    next?.focus();
  }

  function clear() {
    setDraft({ on: [], off: [...off, ...selected, ...on], page });
    // The button goes away with the choice.
    focusFirst();
  }

  return (
    <Popover modal open={draft !== null} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" className="font-normal">
          {selected.length > 0 ? `${label} (${selected.length})` : label}
          <ChevronDown className="h-4 w-4 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        ref={menu}
        align="start"
        collisionPadding={8}
        aria-label={label}
        // In a low window all of it scrolls, because the upper part alone could fill it.
        className="flex max-h-[min(24rem,var(--radix-popover-content-available-height))] flex-col p-0 [@media(max-height:32rem)]:block [@media(max-height:32rem)]:overflow-y-auto"
        onKeyDown={handleKeys}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          focusFirst();
        }}
        onEscapeKeyDown={(event) => {
          if (isComposing(event)) event.preventDefault();
        }}
      >
        <div className="space-y-2 border-b p-2">
          {tags.length >= SEARCH_FROM || search ? (
            <Input aria-label={`Search in ${label}`} placeholder="Search tags..." value={search} onChange={(event) => setSearch(event.target.value)} />
          ) : null}
          <div className="flex min-h-8 items-center justify-between gap-2 pl-1 text-sm">
            {/* Always there, so that screen readers say each change in it. */}
            <div role="status" className="min-w-0 space-y-1 text-muted-foreground">
              <p>{isFull ? `${max} tags are the most. Take one off to choose another.` : `${chosen.length || "None"} chosen`}</p>
              {noRoom.length > 0 ? <p className="line-clamp-2 break-words">{`No room for ${noRoom.length > 1 ? `${noRoom.length} tags: ` : ""}${noRoom.join(", ")}`}</p> : null}
              {search.trim() ? <p>{shown.length > 0 ? `${shown.length} of ${tags.length} tags match` : "No tag matches."}</p> : null}
              {clash ? (
                <p className="break-words text-destructive">
                  {/* A long name is only cut for the eye. */}
                  <span className={clash.name.length > 40 ? "line-clamp-2" : undefined}>{clash.name}</span>
                  {clash.text}
                </p>
              ) : null}
            </div>
            {chosen.length > 0 ? <Button type="button" variant="ghost" size="sm" onClick={clear}>Clear</Button> : null}
          </div>
        </div>
        <div role="group" aria-label={label} className="overflow-y-auto p-1 [@media(max-height:32rem)]:overflow-visible">
          {shown.map((tag) => (
            <label key={tag} className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-sm focus-within:bg-accent hover:bg-accent has-disabled:opacity-50">
              <Checkbox
                checked={checked.has(tag)}
                disabled={isFull && !checked.has(tag)}
                onCheckedChange={(isOn) => toggle(tag, isOn === true)}
              />
              <span className="truncate">{tag}</span>
            </label>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
