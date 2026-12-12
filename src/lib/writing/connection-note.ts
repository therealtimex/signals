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

/** True for a connection note that carries no note: one unit, exactly empty. */
export function isEmptyConnectionNote(input: {
  surface: string;
  relationshipGoal?: string | null;
  texts: readonly string[];
}): boolean {
  return isConnectionNote(input) && input.texts.length === 1 && input.texts[0] === "";
}

/**
 * Index of the first blank unit (empty or whitespace only) that is not allowed, or -1.
 *
 * Every unit must carry text, except the single exact empty unit of a connection note. Whitespace
 * is never "no note".
 */
export function disallowedBlankUnitIndex(input: {
  surface: string;
  relationshipGoal?: string | null;
  texts: readonly string[];
}): number {
  if (isEmptyConnectionNote(input)) return -1;
  return input.texts.findIndex((text) => text.trim() === "");
}
