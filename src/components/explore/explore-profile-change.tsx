import { useId } from "react";
import type { ProfileDelta } from "@/lib/runbook/contract";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { PROFILE_FIELD_LABELS, showsWhole } from "@/components/explore/explore-profile-change-format";
import { formatDay, webLink, webText } from "@/components/explore/explore-runbook-format";
import { SourceLink } from "@/components/explore/explore-source-link";
import { WebText } from "@/components/explore/explore-web-text";

const OLD_VALUE_MAX = 300;

type ExploreProfileChangeProps = {
  delta: ProfileDelta;
  /** What the contact has now, when it is known. */
  currentValue: string | null | undefined;
  alreadySaved: boolean;
  /** Whether it can be chosen here. */
  offered: boolean;
  checked: boolean;
  /** While the changes are saved. The box keeps the keyboard's place. */
  locked: boolean;
  onChoose: (on: boolean) => void;
};

/** One suggested change: the old value, the whole new value, where it comes from, and the choice. */
export function ExploreProfileChange({
  delta,
  currentValue,
  alreadySaved,
  offered,
  checked,
  locked,
  onChoose,
}: ExploreProfileChangeProps) {
  const id = useId();
  const { field, crmValue, liveValue } = delta;
  const link = webLink(delta.sourceUrl);
  const newValue = webText(liveValue, Number.POSITIVE_INFINITY);
  const hidesText = !showsWhole(liveValue);
  const moved = !alreadySaved && currentValue !== undefined && currentValue !== (crmValue?.trim() || null);

  return (
    <li className="flex items-start gap-2.5 rounded-md border px-3 py-2">
      {offered ? (
        <Checkbox
          className="mt-0.5 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          checked={checked}
          aria-disabled={locked}
          onCheckedChange={(on) => onChoose(on === true)}
          aria-labelledby={`${id}-field ${id}-new`}
          aria-describedby={`${id}-old`}
        />
      ) : null}
      <div className="min-w-0 flex-1 space-y-1">
        <p className="flex flex-wrap items-center gap-2 font-medium">
          <span id={`${id}-field`}>{PROFILE_FIELD_LABELS[field]}</span>
          {alreadySaved ? <Badge variant="secondary">In the contact</Badge> : null}
        </p>
        {field === "identity" ? null : (
          <p id={`${id}-old`} className="text-muted-foreground">
            At the time of the research:{" "}
            {crmValue?.trim() ? <WebText value={crmValue} max={OLD_VALUE_MAX} /> : "nothing"}
            {crmValue && crmValue.trim().length > OLD_VALUE_MAX ? " (shortened)" : null}
          </p>
        )}
        {moved ? (
          <p className="text-foreground">
            Now: {currentValue ? <WebText value={currentValue} max={OLD_VALUE_MAX} /> : "nothing"}
            {currentValue && currentValue.length > OLD_VALUE_MAX ? " (shortened)" : null}
          </p>
        ) : null}
        <p id={`${id}-new`} className="whitespace-pre-wrap">
          New: <bdi>{newValue}</bdi>
        </p>
        <p className="text-muted-foreground">
          Source: {link ? <SourceLink link={link}>{link.host}</SourceLink> : "no safe link"} · seen{" "}
          {formatDay(delta.observedAt)}
        </p>
        {field === "identity" ? <p>Signals can&apos;t add an account from here. Add it to the contact yourself.</p> : null}
        {hidesText && field !== "identity" ? (
          <p>This text has characters that can&apos;t be shown, so Signals doesn&apos;t offer it. Type it in yourself.</p>
        ) : null}
      </div>
    </li>
  );
}
