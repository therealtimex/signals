/**
 * Where a live contract probe may read a running Signals (audit 8). There is no default: the
 * live CRM listens on :3010, and a probe that fell back to it read the owner's app from any
 * `npm run contract`. A probe gets a Signals only from an explicit SIGNALS_BASE_URL, and never
 * one on the live CRM's port.
 */
export const LIVE_CRM_PORT = "3010";

export class LiveCrmContractHostError extends Error {
  readonly code = "CONTRACT_LIVE_CRM";

  constructor(readonly baseUrl: string) {
    super(
      `SIGNALS_BASE_URL=${baseUrl} is the live Signals CRM (port ${LIVE_CRM_PORT}). Contract probes ` +
        "never read it: point SIGNALS_BASE_URL at a throwaway Signals, such as a Signals Dev app, " +
        "or set RTX_APP_ID instead.",
    );
    this.name = "LiveCrmContractHostError";
  }
}

/** The explicit SIGNALS_BASE_URL without a trailing slash, or null when none is set. */
export function explicitSignalsBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const value = env.SIGNALS_BASE_URL?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`SIGNALS_BASE_URL=${value} is not a URL.`);
  }
  if (url.port === LIVE_CRM_PORT) throw new LiveCrmContractHostError(value);
  return value.replace(/\/+$/, "");
}

export const CONTRACT_HOST_SKIP_REASON =
  "No explicit host: set RTX_APP_ID, or SIGNALS_BASE_URL to a throwaway Signals (never the live " +
  `CRM on :${LIVE_CRM_PORT}), to name the app whose RealTimeX terminal sessions this probe reads.`;
