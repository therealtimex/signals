"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, type ReactNode } from "react";
import { Rocket } from "lucide-react";
import { LaunchDialog } from "@/app/dashboard/launches/launch-dialog";
import { getLaunchDetailHref } from "@/app/dashboard/launches/launches-list-utils";
import { ExplorePeopleDialog } from "@/components/explore/explore-people-dialog";
import type { ChosenPeople, ExploreMapPerson } from "@/components/explore/explore-map-utils";
import { Button } from "@/components/ui/button";
import { formatPeopleCount } from "@/lib/launches-display";
import { cn } from "@/lib/utils";

/** What a click on the map does: open a contact, choose one, or draw an area. */
export type ChoiceMode = "off" | "choose" | "area";

/** Over the drawn map, a see-through button can't be read. */
const OVER_MAP = "dark:bg-background dark:hover:bg-accent";

function NewLaunchButton({ contactIds }: { contactIds: string[] }) {
  const router = useRouter();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [isOpen, setIsOpen] = useState(false);

  return (
    <>
      <Button ref={buttonRef} size="sm" onClick={() => setIsOpen(true)}>
        <Rocket aria-hidden />
        New launch for {formatPeopleCount(contactIds.length)}
      </Button>
      <LaunchDialog
        open={isOpen}
        onOpenChange={setIsOpen}
        audience={{ contactIds }}
        returnFocusTo={buttonRef}
        onSuccess={(launchId) => router.push(getLaunchDetailHref(launchId))}
      />
    </>
  );
}

type ExploreMapChoiceProps = {
  mode: ChoiceMode;
  onModeChange: (mode: ChoiceMode) => void;
  people: ExploreMapPerson[];
  chosen: ChosenPeople;
  onChosenChange: (chosen: ChosenPeople) => void;
  /** Stands here while nobody is chosen. */
  children: ReactNode;
};

/** Over the lower edge of the map: how to choose people, how many are chosen, and the way to a launch. */
export function ExploreMapChoice({
  mode,
  onModeChange,
  people,
  chosen,
  onChosenChange,
  children,
}: ExploreMapChoiceProps) {
  const isOn = mode !== "off";
  return (
    <div className="pointer-events-none absolute inset-x-4 bottom-4 z-10 flex flex-wrap items-center gap-2 *:pointer-events-auto">
      <Button
        variant={isOn ? "default" : "outline"}
        size="sm"
        className={cn(!isOn && OVER_MAP)}
        aria-pressed={isOn}
        onClick={() => onModeChange(isOn ? "off" : "choose")}
      >
        Choose people
      </Button>
      {isOn ? (
        <>
          <Button
            variant={mode === "area" ? "default" : "outline"}
            size="sm"
            className={cn(mode !== "area" && OVER_MAP)}
            aria-pressed={mode === "area"}
            onClick={() => onModeChange(mode === "area" ? "choose" : "area")}
          >
            Draw an area
          </Button>
          <ExplorePeopleDialog people={people} chosen={chosen} onChosenChange={onChosenChange}>
            <Button variant="outline" size="sm" className={OVER_MAP}>
              List
            </Button>
          </ExplorePeopleDialog>
        </>
      ) : null}
      {isOn || chosen.size > 0 ? (
        <span className="rounded-md border border-border bg-background px-2 py-1 text-sm tabular-nums">
          {formatPeopleCount(chosen.size)} chosen
        </span>
      ) : null}
      {chosen.size > 0 ? (
        <>
          <Button variant="outline" size="sm" className={OVER_MAP} onClick={() => onChosenChange(new Map())}>
            Clear
          </Button>
          <NewLaunchButton contactIds={[...chosen.keys()]} />
        </>
      ) : (
        children
      )}
    </div>
  );
}
