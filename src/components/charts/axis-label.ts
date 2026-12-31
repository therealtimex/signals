/** The label of a value on an axis: a whole day ("2026-12-31") without its year, anything else as it is. */
export function axisLabel(value: unknown): string {
  const text = String(value ?? "");
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text.slice(5) : text;
}

const MAX_NAME_LENGTH = 20;

/** The name of a lying bar. A longer one keeps its beginning and its end, where versions differ. */
export function barName(value: unknown): string {
  const text = String(value ?? "");
  return text.length > MAX_NAME_LENGTH ? `${text.slice(0, 10)}…${text.slice(-9)}` : text;
}

/** The room that these names need on the left of the bars, in pixels. */
export function barNameWidth(values: unknown[]): number {
  return Math.max(80, ...values.map((value) => barName(value).length * 7 + 16));
}

/**
 * How to label standing bars. Days or weeks in a row may lose labels where they don't fit, names may not:
 * a few short ones fit side by side in the narrowest card, the others are slanted.
 */
export function standingBarAxis(values: unknown[]) {
  const names = values.map(barName);
  if (names.some((name) => /^\d{4}-/.test(name))) return { tickFormatter: axisLabel };
  const longest = Math.max(0, ...names.map((name) => name.length));
  return names.length <= 5 && longest <= 6
    ? { tickFormatter: barName, interval: 0, tick: { fontSize: 10 } }
    : { tickFormatter: barName, interval: 0, angle: -35, textAnchor: "end", height: longest * 4 + 24 };
}
