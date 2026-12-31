/** The label of a value on an axis: a whole day ("2026-12-31") without its year, anything else as it is. */
export function axisLabel(value: unknown): string {
  const text = String(value ?? "");
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text.slice(5) : text;
}

const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

/** A count on an axis. From 1,000 on it is short ("12.5K"), because the axis has no room for five digits. */
export function axisCount(value: number): string {
  return Math.abs(value) < 1_000 ? String(value) : COMPACT.format(value);
}

/** About how wide a text is on an axis, in pixels. Capital letters and other scripts are wider. */
function textWidth(letters: string[]): number {
  return letters.reduce((sum, letter) => sum + (/[a-z0-9 .:_/…-]/.test(letter) ? 7 : 12), 0);
}

/** A name of at most 140 pixels: a longer one keeps its beginning and its end. */
function shorten(name: string): string {
  const letters = Array.from(name);
  if (textWidth(letters) <= 140) return name;
  let head = 0;
  while (textWidth(letters.slice(0, head + 1)) <= 70) head += 1;
  let tail = letters.length;
  while (textWidth(letters.slice(tail - 1)) <= 63) tail -= 1;
  return `${letters.slice(0, head).join("")}…${letters.slice(tail).join("")}`;
}

/**
 * How to name the bars of these values. A model that is too long loses its provider and its date
 * ("anthropic:claude-opus-4-20250514") unless another bar would then have the same name.
 */
export function barNames(values: unknown[]): (value: unknown) => string {
  const all = [...new Set(values.map((value) => String(value ?? "")))];
  const plain = (text: string) =>
    shorten(shorten(text) === text ? text : text.replace(/^[a-z]+:/, "").replace(/-\d{4}-?\d{2}-?\d{2}$/, ""));
  const uses = new Map<string, number>();
  for (const text of all) uses.set(plain(text), (uses.get(plain(text)) ?? 0) + 1);
  return (value) => {
    const text = String(value ?? "");
    return uses.get(plain(text)) === 1 ? plain(text) : shorten(text);
  };
}

/** The room that the names of lying bars need on their left, in pixels. */
export function barNameWidth(names: string[]): number {
  return Math.max(80, ...names.map((name) => textWidth(Array.from(name)) + 16));
}

/**
 * How to label standing bars. Days or weeks in a row may lose labels where they don't fit, names may not.
 * They are slanted, because a narrow card has less room for a bar than for its name, and more so when
 * they are many or long.
 */
export function standingBarAxis(values: unknown[]) {
  if (values.some((value) => /^\d{4}-/.test(String(value)))) return { tickFormatter: axisLabel };
  const name = barNames(values);
  const longest = Math.max(0, ...values.map((value) => textWidth(Array.from(name(value)))));
  const angle = values.length <= 5 && longest <= 42 ? -35 : -60;
  return {
    tickFormatter: name, interval: 0, tick: { fontSize: 10 }, angle, textAnchor: "end" as const,
    height: Math.round(longest * 0.75) + 20,
  };
}
