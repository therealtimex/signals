export const SIGNALS_UNREACHABLE = "Could not reach Signals. Check that it is running and try again.";

export const NAME_MISSING = "Enter a first or last name.";

/** What a form says when a route refused it. The route gives a sentence, or the list of values its schema refused. */
export function saveErrorMessage(payload: unknown, action = "save the contact"): string {
  const error =
    typeof payload === "object" && payload !== null && "error" in payload ? payload.error : null;
  const reason = Array.isArray(error)
    ? (error as { message: string; path: (string | number)[] }[])
        .map(({ message, path }) => (path.length > 0 ? `${message} (${path.join(".")})` : message))
        .join("; ")
    : error;
  return typeof reason === "string" && reason ? `Could not ${action}: ${reason}` : `Could not ${action}. Try again.`;
}
