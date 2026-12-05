/** Only an explicit loopback origin may receive the spawn-only Calendar credential. */
export function trustedCalendarOrigin(value: string | undefined): URL | null {
  // Check the spelling before URL normalizes backslashes, encoded hosts, numeric
  // IPv4 aliases, paths or whitespace into an apparently local endpoint.
  if (typeof value !== "string" || value.trim() !== value) return null;
  const match = /^(https?):\/\/(localhost|127\.0\.0\.1|\[::1\])(?::([0-9]+))?\/?$/i.exec(value);
  if (!match || (match[3] !== undefined && (Number(match[3]) < 1 || Number(match[3]) > 65535))) return null;
  try {
    const origin = new URL(value);
    // Pin localhost to the loopback address rather than relying on name resolution.
    if (origin.hostname === "localhost" && origin.protocol === "http:") origin.hostname = "127.0.0.1";
    return origin;
  } catch {
    return null;
  }
}
