const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function formatMonth(value: number | null): string | null {
  if (!value) return null;
  const date = new Date(value * 1_000);
  return `${MONTH_NAMES[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** "28 Dec 2026", in the time zone of the person who reads it. */
export function formatDay(value: number): string {
  const date = new Date(value * 1_000);
  return `${date.getDate()} ${MONTH_NAMES[date.getMonth()]} ${date.getFullYear()}`;
}

type Period = { startedAt: number | null; endedAt: number | null; isCurrent: boolean };

export function formatEmploymentPeriod({ startedAt, endedAt, isCurrent }: Period): string {
  const start = formatMonth(startedAt);
  const end = isCurrent ? "Present" : formatMonth(endedAt);
  if (!start && !end) return "Dates not recorded";
  return `${start ?? "Start unknown"} – ${end ?? "End unknown"}`;
}
