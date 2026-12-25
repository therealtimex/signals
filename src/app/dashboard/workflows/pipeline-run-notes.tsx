/** From here on a run of all contacts gets the warning that it can take many hours. */
const MANY_CONTACTS = 400;

/** What a person should know before a Contact profile pipeline run starts (#183). */
export function PipelineRunNotes({
  contactCount,
  hasXAccount,
  isWholeBacklog,
}: {
  contactCount: number;
  hasXAccount: boolean;
  /** The person can have all contacts worked through, not only one batch. */
  isWholeBacklog: boolean;
}) {
  const isLong = isWholeBacklog && contactCount > MANY_CONTACTS;
  return (
    <div className="space-y-1 text-xs text-muted-foreground" data-testid="pipeline-run-notes">
      <p>
        Signals writes a persona for each contact that has none and has enough public data.
        {isLong ? ` All ${contactCount} contacts can take many hours.` : ""}
        {" "}Signals has to stay open until the run is done.
      </p>
      {hasXAccount ? null : (
        <p>
          No X account is connected, so Signals reads the public X pages one by one. With a
          connected X account this is faster.
        </p>
      )}
    </div>
  );
}
