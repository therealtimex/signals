/**
 * Text written outside Signals (profile fields, post excerpts, event pages) that goes into an agent
 * prompt. It sits in a tagged block the prompt calls data only. The characters that could close the
 * block, pass for a closing tag, or hide text from a reader are escaped, so the text can't end the
 * block and continue as instructions.
 */
// Angle brackets and their look-alikes, `&`, and the line separators JSON leaves as they are.
const MARKUP = /[<>&\u2028\u2029\u2039\u203a\u2329\u232a\u3008\u3009\ufe64\ufe65\uff1c\uff1e]/gu;
// Control characters, except tab and line breaks, and invisible format characters (zero-width,
// direction and tag characters), except the two joiners that emoji and several scripts need. JSON
// escapes only the control characters below U+0020.
const INVISIBLE = /(?![\t\n\r\u200c\u200d])[\p{Cc}\p{Cf}]/gu;

function escapeUnits(text: string): string {
  return Array.from({ length: text.length }, (_, index) =>
    `\\u${text.charCodeAt(index).toString(16).padStart(4, "0")}`,
  ).join("");
}

/** Pretty-printed JSON with none of those characters; it still parses back to `value`. */
export function serializeUntrustedData(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(MARKUP, escapeUnits).replace(INVISIBLE, escapeUnits);
}

/** `text` inside `<tag>`, for text people read too: `&` stays as written. */
export function wrapUntrustedText(tag: string, text: string): string {
  const escaped = text
    .replace(MARKUP, (character) => (character === "&" ? character : escapeUnits(character)))
    .replace(INVISIBLE, escapeUnits);
  return `<${tag}>\n${escaped}\n</${tag}>`;
}
