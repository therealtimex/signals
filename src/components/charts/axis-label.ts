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
