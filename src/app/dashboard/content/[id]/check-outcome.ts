import type { PostCheck } from "@/lib/publish/check-published-post";

export const FINDINGS = [
  ["live", "On X"],
  ["text", "Text"],
  ["media", "Picture or video"],
  ["links", "Links"],
] as const;

/** A check in one line. */
export function outcome(check: PostCheck): string {
  if (!check.read) return check.live.detail;
  const wrong = FINDINGS.filter(([key]) => check[key].state === "not_right").map(([, label]) => label);
  return wrong.length ? `Not right: ${wrong.join(", ")}` : "Nothing wrong found";
}

/** What to say about a result the page can't show, because it wasn't stored. */
export function unsavedMessage(check: PostCheck): string | null {
  return check.notSaved ? `Signals couldn't save this check, so it isn't shown below. Its result: ${outcome(check)}` : null;
}
