/** The label of a value on an axis: a whole day ("2026-12-31") without its year, anything else as it is. */
export function axisLabel(value: unknown): string {
  const text = String(value ?? "");
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text.slice(5) : text;
}
