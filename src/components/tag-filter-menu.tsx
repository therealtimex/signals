"use client";

import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

type TagFilterMenuProps = {
  label: string;
  options: string[];
  selected: string[];
  max: number;
  onApply: (tags: string[]) => void;
};

/** A menu with a checkbox for each tag. It stays open for several, and applies them once when it closes. */
export function TagFilterMenu({ label, options, selected, max, onApply }: TagFilterMenuProps) {
  const [draft, setDraft] = useState<string[] | null>(null);
  const chosen = draft ?? selected;
  const checked = new Set(chosen);

  function handleOpenChange(open: boolean) {
    if (open) {
      setDraft(selected);
      return;
    }
    setDraft(null);
    if (chosen.length !== selected.length || selected.some((tag) => !checked.has(tag))) onApply(chosen);
  }

  return (
    <DropdownMenu open={draft !== null} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" className="font-normal">
          {selected.length > 0 ? `${label} (${selected.length})` : label}
          <ChevronDown className="h-4 w-4 opacity-50" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[min(20rem,var(--radix-dropdown-menu-content-available-height))] max-w-72">
        {[...new Set([...selected, ...options])].map((tag) => (
          <DropdownMenuCheckboxItem
            key={tag}
            checked={checked.has(tag)}
            disabled={checked.size >= max && !checked.has(tag)}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(on) => setDraft(on ? [...chosen, tag] : chosen.filter((one) => one !== tag))}
          >
            <span className="truncate">{tag}</span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
