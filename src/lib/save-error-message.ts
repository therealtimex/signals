export const SIGNALS_UNREACHABLE = "Could not reach Signals. Check that it is running and try again.";

/** For a save without an answer: it can have been stored. */
export const SAVE_UNANSWERED = "Signals did not answer, so it isn't known whether the changes were saved. Check that it is running and save again.";

export const NAME_MISSING = "Enter a first or last name.";

/** For the message of a form whose rows needed `before` and need `now`: one that asks for the former is out of date, also in its row numbers. */
export const withoutOldRows = (before: string, now: string) => (shown: string | null) =>
  before && before !== now && shown?.includes(before) ? null : shown;

/** The sentence of a refusal, or the caller's own when the answer has none. */
export function refusalSentence(payload: unknown, fallback: string): string {
  const error = (payload as { error?: unknown } | null)?.error;
  return typeof error === "string" && error.trim() ? error : fallback;
}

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
