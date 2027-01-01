/**
 * Analytics utility functions for time range parsing and formatting.
 */

/** The days in a range string ("7d"|"30d"|"90d"|"all"), or null for all time. */
export function daysInRange(range: string | null): number | null {
  switch (range) {
    case "7d":
      return 7;
    case "90d":
      return 90;
    case "all":
      return null;
    default:
      return 30;
  }
}

/** Convert a range string to a Unix timestamp (seconds). */
export function parseSinceFromRange(range: string | null): number {
  const days = daysInRange(range);
  return days === null ? 0 : Math.floor(Date.now() / 1000) - days * 86400;
}

/** Format a USD cost amount as "$0.42". */
export function formatCost(usd: number): string {
  if (usd < 0.01 && usd > 0) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

/** Format a token count as "12.4K" or "1.2M". */
export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return count.toString();
}
