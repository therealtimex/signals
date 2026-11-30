/**
 * The string form of `update_contact.tags` (#583). Main accepted any string and stored it as
 * given, so none may be rejected now (API backward compatibility); each is stored as the JSON
 * string array tag filters read:
 * - a JSON array: its string entries, trimmed, empty ones and duplicates dropped ("[]" clears);
 *   entries that aren't strings are dropped with a warning;
 * - "" or whitespace: clears the tags, with a warning;
 * - anything else (invalid JSON, or a JSON value that isn't an array): one tag, trimmed, with a
 *   warning.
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
    return { tags: [trimmed], warning: "tags was a plain string, stored as one tag; send an array to set several." };
  }
  const strings = parsed.filter((entry): entry is string => typeof entry === "string");
  const tags = [...new Set(strings.map((tag) => tag.trim()).filter((tag) => tag !== ""))];
  const dropped = parsed.length - strings.length;
  return dropped > 0
    ? { tags, warning: `tags dropped ${dropped} ${dropped === 1 ? "entry that wasn't a string" : "entries that weren't strings"}.` }
    : { tags };
}
