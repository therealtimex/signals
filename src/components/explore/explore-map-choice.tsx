"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, type ReactNode, type Ref } from "react";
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
export const OVER_MAP = "dark:bg-background dark:hover:bg-accent";

type ModeButtonProps = { isOn: boolean; onClick: () => void; children: string; ref?: Ref<HTMLButtonElement> };

function ModeButton({ isOn, ...props }: ModeButtonProps) {
  return (
    <Button variant={isOn ? "default" : "outline"} size="sm" className={cn(!isOn && OVER_MAP)} aria-pressed={isOn} {...props} />
  );
}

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
  const toggleRef = useRef<HTMLButtonElement>(null);
  const clear = () => {
    onChosenChange(new Map());
    // The pressed button goes away with the choice.
    toggleRef.current?.focus();
  };
  return (
    <div className="pointer-events-none absolute inset-x-4 bottom-4 z-10 flex flex-wrap items-center gap-2 *:pointer-events-auto">
      <ModeButton ref={toggleRef} isOn={isOn} onClick={() => onModeChange(isOn ? "off" : "choose")}>
        Choose people
      </ModeButton>
      {isOn ? (
        <>
          <ModeButton isOn={mode === "area"} onClick={() => onModeChange(mode === "area" ? "choose" : "area")}>
            Draw an area
          </ModeButton>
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
          <Button variant="outline" size="sm" className={OVER_MAP} onClick={clear}>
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
