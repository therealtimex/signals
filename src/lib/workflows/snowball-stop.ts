/** In a run's stored result: true once the run has stopped its LinkedIn checks. */
export const SNOWBALL_CHECKS_STOPPED_RESULT_KEY = "_snowballChecksStopped";

/** The stored stop is for Signals alone. Call this on every run that a page or an API gives away. */
export function withoutStoredStop<T extends { result: string | null }>(run: T): T {
  if (!run.result?.includes(SNOWBALL_CHECKS_STOPPED_RESULT_KEY)) return run;
  try {
    const result = JSON.parse(run.result) as Record<string, unknown>;
    delete result[SNOWBALL_CHECKS_STOPPED_RESULT_KEY];
    return { ...run, result: JSON.stringify(result) };
  } catch {
    return run;
  }
}
