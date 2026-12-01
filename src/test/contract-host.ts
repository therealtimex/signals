/**
 * Where a live contract probe may read a running Signals. There is no default: the
 * live CRM listens on :3010, and a probe that fell back to it read the owner's app from any
 * `npm run contract`. A probe gets a Signals only from an explicit SIGNALS_BASE_URL, and neither it
 * nor RTX_API_BASE_URL may be on the live CRM's port.
 */
export const LIVE_CRM_PORT = "3010";

export class LiveCrmContractHostError extends Error {
  readonly code = "CONTRACT_LIVE_CRM";

  constructor(
    readonly baseUrl: string,
    readonly setting = "SIGNALS_BASE_URL",
  ) {
    super(
      `${setting}=${baseUrl} is on the live Signals CRM's port (${LIVE_CRM_PORT}). Contract probes ` +
        "never reach it: point SIGNALS_BASE_URL at a throwaway Signals, such as a Signals Dev app, " +
        "and RTX_API_BASE_URL at a RealTimeX, or set RTX_APP_ID instead.",
    );
    this.name = "LiveCrmContractHostError";
  }
}

/**
 * `env[setting]` as a probe base URL without a trailing slash, or null when unset. Only an
 * http(s) URL with no query or fragment is accepted (anything else would send the probe to a
 * wrong path, or fail inside a caught fetch and look like "unreachable"), and never one on the
 * live CRM's port.
 */
function contractHostUrl(setting: string, env: Record<string, string | undefined>): string | null {
  const value = env[setting]?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${setting}=${value} is not a URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${setting}=${value} must be an http:// or https:// URL.`);
  }
  if (url.search || url.hash || value.includes("?") || value.includes("#")) {
    throw new Error(`${setting}=${value} must not have a query or fragment.`);
  }
  if (url.port === LIVE_CRM_PORT) throw new LiveCrmContractHostError(value, setting);
  return value.replace(/\/+$/, "");
}

/** The explicit SIGNALS_BASE_URL a probe may read a running Signals from, or null. */
export function explicitSignalsBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  return contractHostUrl("SIGNALS_BASE_URL", env);
}

/** The explicit RTX_API_BASE_URL a probe may reach a RealTimeX at, or null, under the same rules. */
export function explicitRtxApiBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  return contractHostUrl("RTX_API_BASE_URL", env);
}

export const CONTRACT_HOST_SKIP_REASON =
  "No explicit host: set RTX_APP_ID, or SIGNALS_BASE_URL to a throwaway Signals (never the live " +
  `CRM on :${LIVE_CRM_PORT}), to name the app whose RealTimeX terminal sessions this probe reads.`;
