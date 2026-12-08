/**
 * #660: a refusal that names ids lists at most this many of them and counts the rest, so a large
 * cohort does not turn one error into a megabyte of ids.
 */
export const REFUSAL_ID_SAMPLE_SIZE = 20;

export interface IdListSample {
  /** The first `REFUSAL_ID_SAMPLE_SIZE` ids, in the order given. */
  ids: string[];
  /** How many ids there are in all. */
  count: number;
  /** Whether `ids` leaves some out. */
  truncated: boolean;
  /** `ids` joined with ", ", followed by how many more there are when some are left out. */
  text: string;
}

export function sampleIdList(ids: readonly string[]): IdListSample {
  const sample = ids.slice(0, REFUSAL_ID_SAMPLE_SIZE);
  const truncated = ids.length > sample.length;
  const more = ids.length - sample.length;
  return {
    ids: sample,
    count: ids.length,
    truncated,
    text: truncated
      ? `${sample.join(", ")} and ${more} more (${ids.length} in all)`
      : sample.join(", "),
  };
}
