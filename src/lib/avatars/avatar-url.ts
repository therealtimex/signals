/**
 * The one rule for a picture address: http or https in any letter case, with a host. Returns the
 * address, only trimmed, or null for any other value. It checks the form of the address, not
 * whether a picture loads from it.
 */
export function usableAvatarUrl(value: unknown): string | null {
  const url = typeof value === "string" ? value.trim() : "";
  // URL parsing alone would accept "https:///a.png" and take "a.png" for the host.
  return /^https?:\/\/[^/\\]/i.test(url) && URL.canParse(url) ? url : null;
}

/**
 * The picture address stored on an account, or null when its form rules it out, so that it doesn't
 * hide another stored picture. Wider than what is accepted for storing: imports and older versions
 * stored addresses as they came, so an uploaded picture's own address, an embedded picture and an
 * address without a scheme (`//host/…`, with a host by the rule above) count too.
 */
export function shownAvatarUrl(value: unknown): string | null {
  const url = typeof value === "string" ? value.trim() : "";
  if (/^(\/api\/media\/[^/]|data:image\/)/i.test(url)) return url;
  if (url.startsWith("//")) return usableAvatarUrl(`https:${url}`) ? url : null;
  return usableAvatarUrl(url);
}
