import type { EnvLike } from "./env";
import { trustedCalendarOrigin } from "./calendar-origin";
import { calendarFetch } from "./calendar-fetch";

let confirmed: { token: string; origin: string; producerId: string; installationRef: string } | null = null;
/** Server-only opaque identity, learned through this process's dedicated credential. */
export function calendarConnectionBinding(env: EnvLike = process.env) {
  const origin = trustedCalendarOrigin(env.REALTIMEX_CALENDAR_SUBMISSION_BASE_URL)?.origin;
  return confirmed && confirmed.token === env.REALTIMEX_CALENDAR_SUBMISSION_TOKEN && confirmed.origin === origin
    ? { producerId: confirmed.producerId, installationRef: confirmed.installationRef } : null;
}

/** Instrumentation and app routes can have separate module instances. Each
 * route learns its identity through its own authenticated host receipt. */
export async function ensureCalendarConnectionBinding(env: EnvLike = process.env, fetchImpl: typeof fetch = calendarFetch) {
  const existing = calendarConnectionBinding(env);
  if (existing) return existing;
  await connectCalendarTasks(env, fetchImpl);
  return calendarConnectionBinding(env);
}

/** Consumes the spawn-only credential in this server; never sends it to a browser. */
export async function connectCalendarTasks(env: EnvLike = process.env, fetchImpl: typeof fetch = calendarFetch): Promise<boolean> {
  const token = env.REALTIMEX_CALENDAR_SUBMISSION_TOKEN;
  const endpoint = trustedCalendarOrigin(env.REALTIMEX_CALENDAR_SUBMISSION_BASE_URL);
  if (!token || !endpoint) return false;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await fetchImpl(new URL("/api/calendar-agent-submissions/connect", endpoint), {
        method: "POST", redirect: "error", headers: { "content-type": "application/json", authorization: `RealtimeX-Local-App ${token}` },
        body: JSON.stringify({ protocolVersion: 1 }), signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        const body = typeof response.json === "function" ? await response.json().catch(() => null) : null;
        confirmed = null;
        if (typeof body?.producerId === "string" && body.producerId.length > 0 && body.producerId.length <= 200
          && typeof body?.installationRef === "string" && body.installationRef.length > 0 && body.installationRef.length <= 200) {
          confirmed = { token, origin: endpoint.origin, producerId: body.producerId, installationRef: body.installationRef };
        }
        return true;
      }
      if (response.status !== 503) return false;
      if (attempt === 0) {
        // One fixed line per connect call: no token, URL or response body (#649).
        console.warn("[calendar-connection] RealTimeX answered 503 (still starting); retrying the Calendar connect up to 2 more times, about 12 s at most.");
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } catch { /* No request object, environment, secret or exception in diagnostics. */ }
  return false;
}
