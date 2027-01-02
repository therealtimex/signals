/** What a field of a form holds. Tags are a list. */
export type FormValue = string | string[] | null;

/** Nobody sees the difference between two line ends, or between an empty text and none. */
const toComparable = (value: string | null) => value?.replace(/\r\n?/g, "\n").trim() || null;
export const isSameText = (a: string | null, b: string | null) => toComparable(a) === toComparable(b);

export const leaveOutSame = <Value extends FormValue>(values: Value[]) => [...new Map(values.map((value) => [JSON.stringify(value), value])).values()];

const splitTags = (text: string) => text.split(",").map((tag) => tag.trim()).filter(Boolean);

/** The tags in the field. One that was stored with a comma in it is there once, whole, while its parts stand there one after the other. */
export function readTags(text: string, stored: string[]): string[] {
  const typed = splitTags(text);
  const whole = stored.flatMap((tag) => (tag.includes(",") && splitTags(tag).length > 0 ? [{ tag, parts: splitTags(tag) }] : []));
  const tags: string[] = [];
  while (typed.length > 0) {
    const at = whole.findIndex(({ parts }) => parts.length <= typed.length && parts.every((part, place) => part === typed[place]));
    const found = at < 0 ? undefined : whole.splice(at, 1)[0];
    tags.push(found?.tag ?? typed[0]!);
    typed.splice(0, found?.parts.length ?? 1);
  }
  return [...new Set(tags)];
}

/**
 * The stored tags with what the person added and took out. A tag that every version of the known list has, but not the stored one, was
 * taken out elsewhere. One that only some have was added or taken out by a save of this form that got no answer.
 */
export function applyTags(stored: string[], versions: string[][], typed: string[]): string[] {
  const now = new Set(stored);
  const wanted = new Set(typed);
  const lists = versions.map((tags) => new Set(tags));
  const left = typed.filter((tag) => now.has(tag) || !lists.every((tags) => tags.has(tag)));
  return [...left, ...stored.filter((tag) => !wanted.has(tag) && !lists.some((tags) => tags.has(tag)))];
}
