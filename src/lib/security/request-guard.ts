/**
 * Signals has no login: anything that reaches its port is trusted. A web page the user visits can
 * reach it too, in two ways, and this guard refuses both:
 *
 * - **DNS rebinding.** The page's own hostname is re-pointed at 127.0.0.1, so the browser treats
 *   Signals as that page's origin and lets it read replies. The `Host` header still names the
 *   page's hostname, so only known hosts are served.
 * - **Cross-site requests.** The page posts straight to `http://localhost:<port>`. It can't read the
 *   reply, but the write happens. Browsers always name the sending page in `Origin`, so a write is
 *   served only when that is Signals itself.
 *
 * Callers that aren't browsers (agents, the CLI, RealTimeX) send neither `Origin` nor
 * `Sec-Fetch-Site` and use a loopback host, so they are unaffected. This is not authentication: it
 * doesn't stop a program that can open a connection to the port and choose its own headers.
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type RequestGuardEnv = Record<string, string | undefined>;

export type RequestGuardInput = {
  method: string;
  pathname: string;
  headers: Pick<Headers, "get">;
};

export type RequestRefusal = {
  code: "HOST_NOT_ALLOWED" | "CROSS_SITE_REQUEST";
  error: string;
};

/** Lowercased hostname of a `Host` value, without its port; null when it isn't a plain host. */
function hostnameOf(host: string): string | null {
  if (!host || /[\s/\\?#@,]/.test(host)) return null;
  try {
    return new URL(`http://${host}`).hostname.replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

/**
 * True when a `Host` value names this computer itself: `localhost`, `127.0.0.1`, `[::1]`, or a name
 * under `.localhost` (reserved for loopback by RFC 6761). Hosts from `SIGNALS_ALLOWED_HOSTS` are not.
 */
export function isLoopbackHost(host: string): boolean {
  const hostname = hostnameOf(host);
  if (!hostname) return false;
  return LOOPBACK_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost");
}

/** Extra hostnames from `SIGNALS_ALLOWED_HOSTS` (comma-separated; a port is ignored). */
function configuredHostnames(env: RequestGuardEnv): Set<string> {
  const names = (env.SIGNALS_ALLOWED_HOSTS ?? "").split(",").map((entry) => hostnameOf(entry.trim()));
  return new Set(names.filter((name): name is string => name !== null));
}

function isAllowedHost(host: string, env: RequestGuardEnv): boolean {
  const hostname = hostnameOf(host);
  if (!hostname) return false;
  return isLoopbackHost(host) || configuredHostnames(env).has(hostname);
}

/**
 * Routes that check a secret themselves keep serving other hosts: agent tools ask any non-localhost
 * caller for a bearer token, and the inbound trigger checks an HMAC signature once a secret is set.
 */
function authenticatesOtherHosts(pathname: string, env: RequestGuardEnv): boolean {
  if (pathname === "/api/agent-tools" || pathname.startsWith("/api/agent-tools/")) return true;
  return (
    pathname === "/api/webhooks/trigger" &&
    Boolean(env.SIGNALS_WEBHOOK_SECRET ?? env.REALTIMEX_WEBHOOK_SECRET)
  );
}

function isOwnOrigin(origin: string, headers: Pick<Headers, "get">): boolean {
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false; // "null" (sandboxed frames, file: pages) and malformed values
  }
  if (!originHost) return false;
  // A reverse proxy may rewrite Host and keep the browser's in X-Forwarded-Host. Another site can't
  // add that header: a custom header needs a CORS preflight, which Signals never grants.
  const forwardedHost = headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  return [headers.get("host"), forwardedHost].some((host) => host?.toLowerCase() === originHost);
}

/** Why this request must be refused, or null when it may proceed. */
export function checkRequest(
  { method, pathname, headers }: RequestGuardInput,
  env: RequestGuardEnv = process.env,
): RequestRefusal | null {
  if (!isAllowedHost(headers.get("host") ?? "", env) && !authenticatesOtherHosts(pathname, env)) {
    return {
      code: "HOST_NOT_ALLOWED",
      error:
        "Signals only answers on localhost. To open it under another hostname, add that hostname " +
        "to SIGNALS_ALLOWED_HOSTS and restart Signals.",
    };
  }

  if (SAFE_METHODS.has(method.toUpperCase())) return null;

  const origin = headers.get("origin");
  const fetchSite = headers.get("sec-fetch-site");
  // The browser's own verdict counts even when the hosts match: it also compares the scheme, so an
  // http:// page isn't taken for an https:// Signals on the same hostname.
  const crossSite =
    fetchSite === "cross-site" ||
    fetchSite === "same-site" ||
    (origin !== null && !isOwnOrigin(origin, headers));
  if (!crossSite) return null;

  return {
    code: "CROSS_SITE_REQUEST",
    error: "Signals refused a change requested by another website.",
  };
}
