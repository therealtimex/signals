/**
 * Whether Signals answers now. Ask it before `router.refresh` after a request without an answer: a refresh that can't load the
 * page leaves it for the browser's own error page.
 */
export function isSignalsThere(): Promise<boolean> {
  return fetch("/api/health").then((res) => res.ok, () => false);
}

/** Something in front of Signals answered instead. The request can have been carried out all the same, as after no answer. */
export const isGatewayError = (status: number) => status >= 502 && status <= 504;
