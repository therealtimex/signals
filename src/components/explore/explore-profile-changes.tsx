"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { ProfileDelta } from "@/lib/runbook/contract";
import { Button } from "@/components/ui/button";
import { ExploreProfileChange } from "@/components/explore/explore-profile-change";
import { describeTitleThere, PROFILE_FIELDS } from "@/components/explore/explore-profile-change-format";
import { useProfileChanges } from "@/components/explore/use-profile-changes";

type ExploreProfileChangesProps = {
  contactId: string;
  runbookId: string;
  deltas: ProfileDelta[];
  archived: boolean;
  revision: unknown;
  onSettled: () => void;
};

/**
 * Where a live page contradicts the contact. Nothing is chosen for the person, and nothing is saved
 * before their one confirmation. Give it the runbook's id as its key.
 */
export function ExploreProfileChanges({ archived, ...input }: ExploreProfileChangesProps) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const resultRef = useRef<HTMLParagraphElement>(null);
  const changes = useProfileChanges({ archived, ...input });
  const { deltas, chosenDeltas, newCompany, newTitle, keptTitle, endingJobs, valuesFailed, result, saving } = changes;
  const ordered = PROFILE_FIELDS.flatMap((field) => deltas.filter((delta) => delta.field === field));
  const choosable = deltas.flatMap((delta) => (delta.field === "identity" ? [] : [delta.field]));
  const hasTwoForOneField = new Set(choosable).size < choosable.length;
  const count = chosenDeltas.length;

  // The saved choices go away, and the button with them, so the keyboard goes on from the result.
  useEffect(() => {
    if (result?.saved) resultRef.current?.focus();
  }, [result]);

  // "Load it again" goes away after a load that works, and would take the keyboard's place along.
  // Only the load that the person asked for moves it: after a failed one they may be somewhere else.
  const [loadedAgain, setLoadedAgain] = useState(0);
  useEffect(() => {
    const active = document.activeElement;
    if (loadedAgain > 0 && (!active || active === document.body)) headingRef.current?.focus();
  }, [loadedAgain]);

  async function loadAgain() {
    if (await changes.loadValues()) setLoadedAgain((times) => times + 1);
  }

  const titleNote = newTitle ? "" : keptTitle ? "The contact keeps its new job title. " : describeTitleThere(changes.titlesThere);
  const oldJobNote = endingJobs === 1 && !newTitle ? "The old job stays in its history." : "";
  const companyNote =
    titleNote +
    (endingJobs > 1 ? `This ends the contact's ${endingJobs} current jobs. They stay in its history.` : oldJobNote);

  return (
    <div role="group" aria-labelledby={headingId} className="space-y-2">
      <h4 id={headingId} ref={headingRef} tabIndex={-1} className="font-medium outline-none">
        Suggested profile changes
      </h4>
      <p className="text-muted-foreground">
        {archived
          ? "This contact is archived or was merged into another one, so its profile can't be changed here."
          : `The research found pages that differ from the contact. Choose what to save.${
              hasTwoForOneField ? " Where there are two suggestions for one field, only one can be chosen." : ""
            }`}
      </p>
      <ul className="space-y-2">
        {ordered.map((delta) => (
          <ExploreProfileChange
            key={JSON.stringify([delta.field, delta.liveValue, delta.sourceUrl, delta.crmValue])}
            delta={delta}
            currentValue={changes.currentValue(delta.field)}
            alreadySaved={changes.hasValue(delta)}
            offered={changes.isOffered(delta)}
            checked={changes.isChosen(delta)}
            locked={saving}
            onChoose={(on) => changes.choose(delta, on)}
          />
        ))}
      </ul>
      {valuesFailed ? (
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <p>Signals could not load what the contact has now, so nothing can be applied.</p>
          <Button size="xs" variant="outline" onClick={() => void loadAgain()}>
            Load it again
          </Button>
        </div>
      ) : null}
      {newCompany && companyNote ? <p>{companyNote}</p> : null}
      {count > 0 || saving ? (
        <Button size="sm" className="text-xs" aria-disabled={saving} onClick={() => void changes.apply()}>
          {saving ? <Loader2 className="animate-spin" aria-hidden /> : null}
          {`Apply ${count} ${count === 1 ? "change" : "changes"}`}
        </Button>
      ) : null}
      {result ? (
        <p
          ref={resultRef}
          tabIndex={-1}
          role={result.saved ? "status" : "alert"}
          className={`outline-none ${result.saved ? "text-foreground" : "text-destructive"}`}
        >
          {result.message}
        </p>
      ) : null}
    </div>
  );
}
