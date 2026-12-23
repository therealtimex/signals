/**
 * The one rule for a picture address: http or https in any letter case, with a host. Returns the
 * address, only trimmed, or null when no picture can load from it.
 */
export function usableAvatarUrl(value: unknown): string | null {
  const url = typeof value === "string" ? value.trim() : "";
  // URL parsing alone would accept "https:///a.png" and take "a.png" for the host.
  return /^https?:\/\/[^/\\]/i.test(url) && URL.canParse(url) ? url : null;
}
