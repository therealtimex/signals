"use client";

import { useEffect, useEffectEvent, useId, useRef, useState, useTransition } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/** The address with this search, from its first page unless it is the same search. */
function withSearch(current: string, text: string): string {
  const params = new URLSearchParams(current);
  if (searchIn(current).trim() !== text.trim()) params.delete("page");
  params.delete("search");
  if (text.trim()) params.append("search", text.trim());
  return params.toString();
}

const searchIn = (address: string) => new URLSearchParams(address).get("search") ?? "";

/**
 * The search box of a list whose filters are in the address, and the way to another address. The box follows the
 * address on Back, Forward and links, but not while the page still loads what was asked for here, and never over
 * something that was typed and not searched for yet (#935).
 */
export function useListSearch(path: string) {
  const router = useRouter();
  const boxId = useId();
  const shown = useSearchParams().toString();
  const [isLoading, startLoading] = useTransition();
  const [asked, setAsked] = useState(shown);
  const [{ text, isTyped }, setBox] = useState({ text: searchIn(shown), isTyped: false });
  // The next change builds on the last one, also before the page shows it. So neither undoes the other.
  const address = isLoading ? asked : shown;
  if (!isLoading && !isTyped && text.trim() !== searchIn(shown).trim()) setBox({ text: searchIn(shown), isTyped: false });

  /** Shows the address that `change` makes of the current one. What is typed is searched for along with it. */
  function go(change: (current: string) => string) {
    const next = change(isTyped ? withSearch(address, text) : address);
    setAsked(next);
    setBox({ text: searchIn(next) === text.trim() ? text : searchIn(next), isTyped: false });
    startLoading(() => router.push(`${path}?${next}`));
  }

  /** Leaves the page number alone when the address already has this search. */
  function search(wanted: string) {
    if (searchIn(address) === wanted.trim()) setBox({ text: wanted, isTyped: false });
    else go((current) => withSearch(current, wanted));
  }
  const searchTyped = useEffectEvent(() => search(text));
  useEffect(() => {
    if (!isTyped) return;
    const here = window.location.pathname;
    // Back to another page changes the address at once, long before that page is there. A search would take somebody back here.
    const timer = window.setTimeout(() => {
      if (window.location.pathname === here) searchTyped();
    }, 300);
    // For the same reason, the search comes before the click on a link or a row does its own work. After a link to this list, what is typed is searched for there.
    const searchFirst = (event: MouseEvent) => {
      const place = (event.target as Element).closest<HTMLElement>("a, tr");
      if (place && (place as HTMLAnchorElement).pathname !== here) searchTyped();
    };
    document.addEventListener("click", searchFirst, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("click", searchFirst, true);
    };
  }, [isTyped, text]);

  return { text, type: (typed: string) => setBox({ text: typed, isTyped: true }), search, go, address, boxId, focusBox: () => document.getElementById(boxId)?.focus() };
}

export function ListSearchField({ search, label, placeholder, className }: {
  search: ReturnType<typeof useListSearch>;
  label: string;
  placeholder: string;
  className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);

  return (
    <form
      role="search"
      className={className}
      onSubmit={(event) => {
        event.preventDefault();
        search.search(search.text);
      }}
    >
      <div className="relative max-w-sm">
        <Input
          ref={input}
          id={search.boxId}
          aria-label={label}
          placeholder={placeholder}
          value={search.text}
          onChange={(event) => search.type(event.target.value)}
          className={cn(search.text && "pr-9")}
        />
        {search.text ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Clear search"
            className="absolute top-1/2 right-1 size-7 -translate-y-1/2"
            onClick={() => {
              search.search("");
              input.current?.focus();
            }}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        ) : null}
      </div>
    </form>
  );
}
