"use client";

import { useId, useState, type ReactNode } from "react";
import type { ChosenPeople, ExploreMapPerson } from "@/components/explore/explore-map-utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { formatPeopleCount } from "@/lib/launches-display";

/** Found without its accents too: "duc" finds "Đức". */
function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/gi, "d").toLowerCase();
}

type ExplorePeopleDialogProps = {
  people: ExploreMapPerson[];
  chosen: ChosenPeople;
  onChosenChange: (chosen: ChosenPeople) => void;
  /** The button that opens it. */
  children: ReactNode;
};

/** The people of the map as a list, for everyone who can't or doesn't want to hit a dot. */
export function ExplorePeopleDialog({ people, chosen, onChosenChange, children }: ExplorePeopleDialogProps) {
  const id = useId();
  const [search, setSearch] = useState("");
  const onMap = new Set(people.map((person) => person.id));
  const notOnMap = [...chosen].flatMap(([contactId, name]) =>
    onMap.has(contactId) ? [] : [{ id: contactId, name, nicheNames: ["Not on the map now"] }],
  );
  const wanted = fold(search.trim());
  const shown = [...notOnMap, ...people].filter((person) =>
    [person.name, ...person.nicheNames].some((text) => fold(text).includes(wanted)),
  );

  const toggle = (person: ExploreMapPerson) => {
    const next = new Map(chosen);
    if (!next.delete(person.id)) next.set(person.id, person.name);
    onChosenChange(next);
  };

  return (
    <Dialog>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Choose people</DialogTitle>
          <DialogDescription aria-live="polite">{formatPeopleCount(chosen.size)} chosen</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="Search by name or niche"
            placeholder="Search by name or niche"
            className="min-w-0 flex-1 basis-48"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Button
            variant="outline"
            disabled={shown.length === 0}
            onClick={() => onChosenChange(new Map([...chosen, ...shown.map(({ id, name }) => [id, name] as const)]))}
          >
            Choose all {shown.length} shown
          </Button>
        </div>
        <ul className="-mx-1 h-[45dvh] space-y-1 overflow-y-auto px-1">
          {shown.map((person) => (
            <li key={person.id} className="flex items-start gap-2 py-1 text-sm">
              <Checkbox
                id={`${id}-${person.id}`}
                className="mt-0.5"
                checked={chosen.has(person.id)}
                onCheckedChange={() => toggle(person)}
              />
              <label htmlFor={`${id}-${person.id}`} className="min-w-0 flex-1 wrap-anywhere">
                {person.name.trim() || "Contact without a name"}
                {person.nicheNames.length > 0 ? (
                  <span className="block text-xs text-muted-foreground">{person.nicheNames.join(", ")}</span>
                ) : null}
              </label>
            </li>
          ))}
          {shown.length === 0 ? <li className="py-1 text-sm text-muted-foreground">Nobody found.</li> : null}
        </ul>
        <DialogFooter>
          <DialogClose asChild>
            <Button>Done</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
