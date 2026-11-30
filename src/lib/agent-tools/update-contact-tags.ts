import { parseStoredContactTags } from "@/lib/agents/tools/enrich-contact";

/**
 * The string form of `update_contact.tags` (#583). Main accepted any string and stored it as
 * given, so none may be rejected now (API backward compatibility); each is stored as the JSON
 * string array tag filters read:
 * - a JSON array: its string entries, trimmed, empty ones and duplicates dropped ("[]" clears);
 *   entries that aren't strings are dropped with a warning;
 * - "" or whitespace: clears the tags, with a warning;
 * - anything else (invalid JSON, or a JSON value that isn't an array): read as main's legacy
 *   reader `parseStoredContactTags` reads it (a JSON-encoded string unwrapped, then split on
 *   commas, trimmed and deduped), with a warning. A tag containing a comma needs the array form.
 * No length or count limit beyond main's (none); the array form's limits are its own.
 */
export function readTagsString(value: string): { tags: string[]; warning?: string } {
  const trimmed = value.trim();
  if (trimmed === "") {
    return { tags: [], warning: "tags was an empty string, so the contact's tags were cleared; send [] to clear." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    parsed = undefined;
  }
  if (!Array.isArray(parsed)) {
    // Read it as main's legacy reader does (enrich_contact): a JSON-encoded string is unwrapped
    // and a plain string is comma-separated, so "gtm, ops" is two tags and "\"gtm\"" is gtm.
    const tags = parseStoredContactTags(trimmed);
    const read = tags.length === 1 ? "one tag" : `${tags.length} comma-separated tags`;
    return { tags, warning: `tags was a plain string, read as ${read}; send an array to set tags exactly.` };
  }
  const kept = new Set<string>();
  let dropped = 0;
  for (const entry of parsed) {
    if (typeof entry !== "string") {
      dropped++;
      continue;
    }
    const tag = entry.trim();
    if (tag !== "") kept.add(tag);
  }
  const tags = [...kept];
  return dropped > 0
    ? { tags, warning: `tags dropped ${dropped} ${dropped === 1 ? "entry that wasn't a string" : "entries that weren't strings"}.` }
    : { tags };
}
