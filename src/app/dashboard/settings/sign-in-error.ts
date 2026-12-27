const CANCELLED = "The sign-in was cancelled or refused, so nothing was connected.";
const NOT_PERMITTED =
  "The platform doesn't let your app ask for one of the permissions Signals needs. Check the app's products and permissions in the platform's developer portal.";
const REQUEST_REJECTED =
  "The platform didn't accept the sign-in request. Check your app's settings, such as the callback address, in the platform's developer portal.";
const PLATFORM_DOWN = "The platform can't complete sign-ins at the moment. Try again later.";

const MESSAGES = new Map([
  // Sent by the callback routes in src/app/api/platforms.
  ["missing_params", "The platform's answer was incomplete. Start the connection again."],
  [
    "invalid_state",
    "This sign-in has expired or was already used. Start the connection again and finish it within 10 minutes.",
  ],
  [
    "token_exchange_failed",
    "The platform didn't complete the sign-in. Start the connection again. If it fails again, check the client ID and client secret of your app. The platform's answer is in the Signals log.",
  ],
  [
    "profile_fetch_failed",
    "The platform accepted the sign-in, but Signals couldn't read your profile there, so nothing was connected. Try again later. The platform's answer is in the Signals log.",
  ],
  [
    "callback_failed",
    "Signals couldn't finish the sign-in. Start the connection again. The reason is in the Signals log.",
  ],
  // Sent by the platforms and passed on by those routes: the OAuth 2.0 codes (RFC 6749, 4.1.2.1)
  // and LinkedIn's own.
  ["access_denied", CANCELLED],
  ["user_cancelled_login", CANCELLED],
  ["user_cancelled_authorize", CANCELLED],
  ["invalid_scope", NOT_PERMITTED],
  ["unauthorized_scope_error", NOT_PERMITTED],
  ["invalid_request", REQUEST_REJECTED],
  ["unauthorized_client", REQUEST_REJECTED],
  ["unsupported_response_type", REQUEST_REJECTED],
  ["server_error", PLATFORM_DOWN],
  ["temporarily_unavailable", PLATFORM_DOWN],
]);

/**
 * What Settings says for an `?error=` value. The page shows sentences from this file. An unknown
 * value is added only when it looks like a code.
 */
export function signInErrorMessage(value: string): string {
  const code = /^[a-z0-9_]{1,40}$/.test(value) ? ` (code: ${value})` : "";
  return MESSAGES.get(value) ?? `The sign-in didn't work${code}. Start the connection again.`;
}
