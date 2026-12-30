import type { SurfaceId } from "@/lib/writing/surfaces";

/**
 * A LinkedIn connection request's note (#644).
 *
 * No invitation-note surface exists, so the nurture `connect` goal drafts its note on
 * `linkedin/direct_message` (see `NURTURE_TOUCHPOINT_PLAN`). The composed intent's goal is what makes
 * that direct message a connection note. "Connect without a note" is a valid choice on LinkedIn, so
 * a connection note is the one writing artifact whose single unit may be exactly empty.
 * Mirrored in `.claude/skills/signals-writing/scripts/writing-cli.cjs`.
 */
export const CONNECTION_NOTE_SURFACE = "linkedin/direct_message" as const satisfies SurfaceId;

export function isConnectionNote(input: { surface: string; relationshipGoal?: string | null }): boolean {
  return input.surface === CONNECTION_NOTE_SURFACE && input.relationshipGoal === "connect";
}

/** What the pages call it, and what they show in place of an empty note. */
export const CONNECTION_REQUEST_LABEL = "LinkedIn connection request";
export const NO_NOTE = "No note";

type StoredWriting = { surface?: string | null; intent?: unknown; units?: { texts: string[] } } | null | undefined;

/** Whether a stored draft or approved item is a connection request, with a note or without one. */
export function isConnectionRequest(writing: StoredWriting): boolean {
  const goal = (writing?.intent as { goal?: { id?: unknown } } | null | undefined)?.goal?.id;
  return isConnectionNote({ surface: writing?.surface ?? "", relationshipGoal: typeof goal === "string" ? goal : null });
}

/** One exactly empty text. Any other blank text isn't a choice that somebody made. */
export function isRequestWithoutNote(writing: StoredWriting): boolean {
  return isConnectionRequest(writing) && writing?.units?.texts.length === 1 && writing.units.texts[0] === "";
}
