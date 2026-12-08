/**
 * #660: a refusal that names ids lists at most this many of them and counts the rest, so a large
 * cohort does not turn one error into a megabyte of ids.
 */
export const REFUSAL_ID_SAMPLE_SIZE = 20;
/** Includes JSON quotes/escapes and any ellipsis; real 21-character nanoids fit unchanged. */
export const REFUSAL_ID_MAX_JSON_BYTES = 64;

/** Inspect only a bounded prefix, even when an invalid input id is enormous. */
function shortenId(id: string): string {
  const prefix: string[] = [];
  let jsonBytes = 2; // The JSON string's quotes.
  const ellipsisBytes = Buffer.byteLength("…", "utf8");
  for (const character of id) {
    const characterBytes = Buffer.byteLength(JSON.stringify(character), "utf8") - 2;
    if (jsonBytes + characterBytes > REFUSAL_ID_MAX_JSON_BYTES) {
      while (jsonBytes + ellipsisBytes > REFUSAL_ID_MAX_JSON_BYTES) {
        jsonBytes -= Buffer.byteLength(JSON.stringify(prefix.pop()!), "utf8") - 2;
      }
      return `${prefix.join("")}…`;
    }
    prefix.push(character);
    jsonBytes += characterBytes;
  }
  return id;
}

export interface IdListSample {
  /** The first `REFUSAL_ID_SAMPLE_SIZE` ids in input order, shortened for display when needed. */
  ids: string[];
  /** How many ids there are in all. */
  count: number;
  /** Whether `ids` leaves some ids out, independently of shortening an individual id. */
  truncated: boolean;
  /** `ids` joined with ", ", followed by how many more there are when some are left out. */
  text: string;
}

export function sampleIdList(ids: readonly string[]): IdListSample {
  const sample = ids.slice(0, REFUSAL_ID_SAMPLE_SIZE).map(shortenId);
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
