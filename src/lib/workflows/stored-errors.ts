/** Whether a run's stored list of errors has any. An empty list has none; a text that is no list counts as an error. */
export function hasStoredErrors(value: string | null): boolean {
  if (!value) return false;
  try {
    const parsed = JSON.parse(value) as unknown;
    return !Array.isArray(parsed) || parsed.length > 0;
  } catch {
    return true;
  }
}
