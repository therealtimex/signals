"use client";

import { useEffect, useId, useRef } from "react";
import { Loader2 } from "lucide-react";
import type { ProfileDelta } from "@/lib/runbook/contract";
import { Button } from "@/components/ui/button";
import { ExploreProfileChange } from "@/components/explore/explore-profile-change";
import { PROFILE_FIELDS } from "@/components/explore/explore-profile-change-format";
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
export function ExploreProfileChanges({ contactId, runbookId, deltas, archived, revision, onSettled }: ExploreProfileChangesProps) {
  const headingId = useId();
  const resultRef = useRef<HTMLParagraphElement>(null);
  const changes = useProfileChanges({ contactId, runbookId, deltas, revision, onSettled });
  const { chosen, chosenDeltas, newCompany, newTitle, keptTitle, endingJobs, result, saving } = changes;
  const ordered = PROFILE_FIELDS.flatMap((field) => deltas.filter((delta) => delta.field === field));
  const choosable = deltas.flatMap((delta) => (delta.field === "identity" ? [] : [delta.field]));
  const hasTwoForOneField = new Set(choosable).size < choosable.length;
  const count = chosenDeltas.length;

  // The saved choices go away, and the button with them, so the keyboard goes on from the result.
  useEffect(() => {
    if (result?.saved) resultRef.current?.focus();
  }, [result]);

  return (
    <div role="group" aria-labelledby={headingId} className="space-y-2">
      <h4 id={headingId} className="font-medium">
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
            key={JSON.stringify([delta.field, delta.liveValue, delta.sourceUrl])}
            delta={delta}
            currentValue={changes.currentValue(delta.field)}
            alreadySaved={changes.hasValue(delta)}
            canChange={!archived}
            checked={chosen[delta.field] === delta}
            onChoose={(on) => changes.choose(delta, on)}
          />
        ))}
      </ul>
      {newCompany && (!newTitle || endingJobs > 1) ? (
        <p>
          {newTitle
            ? null
            : keptTitle
              ? "The contact keeps its new job title. "
              : "The contact gets the new company without a job title. "}
          {endingJobs > 1
            ? `This ends the contact's ${endingJobs} current jobs. They stay in its history.`
            : "The old job stays in its history."}
        </p>
      ) : null}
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
