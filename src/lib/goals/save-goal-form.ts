import { addToGoal, getGoalRow, updateGoal } from "@/lib/db/queries/goals";
import type { Goal } from "@/lib/db/types";
import { isSameGoalValue, type GoalFormField, type GoalFormVersions } from "@/lib/goals/goal-form";

/** Why the dashboard's change to a goal wasn't saved. Thrown inside the transaction, so nothing of it is stored. */
export class GoalNotSavedError extends Error {
  constructor(
    message: string,
    readonly code: "CHANGED_MEANWHILE" | "TOTAL_OUT_OF_RANGE",
    /** Only what is in question, as it is stored now. */
    readonly stored: Partial<Goal>,
  ) {
    super(message);
    this.name = "GoalNotSavedError";
  }
}

type GoalPatch = Parameters<typeof updateGoal>[1];

/**
 * Saves the form for a goal (#941). When another value is stored for a field than the form knew, and this save would replace it,
 * nothing is saved. Call it in a transaction.
 */
export function saveGoalForm(id: string, patch: GoalPatch, openedWith: GoalFormVersions): Goal | undefined {
  const stored = getGoalRow(id);
  if (!stored) return undefined;
  const replaced = (Object.keys(openedWith) as GoalFormField[]).filter(
    (field) => patch[field] !== undefined && !isSameGoalValue(field, patch[field], stored[field]),
  );
  const fields = replaced.filter((field) => !openedWith[field]!.some((known) => isSameGoalValue(field, known, stored[field])));
  if (fields.length > 0) {
    throw new GoalNotSavedError(
      "Another value is stored now for a field in this form. Nothing was saved.",
      "CHANGED_MEANWHILE",
      Object.fromEntries(fields.map((field) => [field, stored[field]])),
    );
  }
  // The form shows only the day of a deadline. When that is stored already, its time stays.
  const isSameDay = openedWith.deadline && !replaced.includes("deadline");
  return updateGoal(id, isSameDay ? { ...patch, deadline: undefined } : patch);
}

/** An amount for the progress of a goal. */
export type AddedProgress = {
  amount: number;
  /** Add it only to this total. Null when the caller doesn't know the total, because an earlier amount got no answer. */
  to?: number | null;
};

/** Adds an amount to the progress that is stored, or to none when `to` is another total (#941). */
export function addProgress(id: string, { amount, to }: AddedProgress): Goal | undefined {
  const goal = to === null ? undefined : addToGoal(id, amount, to);
  if (goal) return goal;
  const stored = getGoalRow(id);
  if (!stored) return undefined;
  const { currentValue } = stored;
  if (to === undefined || to === currentValue) {
    throw new GoalNotSavedError("The total would be outside the range that Signals can count. Nothing was added.", "TOTAL_OUT_OF_RANGE", { currentValue });
  }
  throw new GoalNotSavedError("Another total is stored now. Nothing was added.", "CHANGED_MEANWHILE", { currentValue });
}
