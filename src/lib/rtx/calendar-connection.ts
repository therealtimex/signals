import type { EnvLike } from "./env";

/** Consumes the spawn-only credential in this server; never sends it to a browser. */
export async function connectCalendarTasks(env: EnvLike = process.env, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const token = env.REALTIMEX_CALENDAR_SUBMISSION_TOKEN;
  const base = env.REALTIMEX_CALENDAR_SUBMISSION_BASE_URL;
  if (!token || !base) return false;
  try {
    const endpoint = new URL(base);
    if (!["http:", "https:"].includes(endpoint.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname) || endpoint.username || endpoint.password) return false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await fetchImpl(new URL("/api/calendar-agent-submissions/connect", endpoint), {
        method: "POST", headers: { "content-type": "application/json", authorization: `RealtimeX-Local-App ${token}` },
        body: JSON.stringify({ protocolVersion: 1 }), signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return true;
      if (response.status !== 503) return false;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } catch { /* No request object, environment, secret or exception in diagnostics. */ }
  return false;
}
