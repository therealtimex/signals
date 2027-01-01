import { describe, expect, it } from "vitest";
import { findGoalFormError, openGoalForm, readGoalFormChanges, type KnownGoal } from "./goal-form";

const goal: KnownGoal = { name: "Book meetings", goalType: "lead_generation", platform: null, targetValue: 100, unit: "leads", deadline: null };

describe("a deadline in the form for a goal (#941)", () => {
  it.each([null, Date.UTC(2026, 5, 30) / 1000])("with a year of five digits, which a browser lets through, is a mistake and not the same as %s", (deadline) => {
    const form = openGoalForm({ ...goal, deadline }, null);
    const changes = readGoalFormChanges({ ...form, texts: { ...form.texts, deadline: "12026-06-30" } }, { ...goal, deadline });
    expect(findGoalFormError(changes!.patch)).toBe("Enter a deadline with a year up to 9999.");
  });

  it.each(["0001-01-01", "1970-01-01", "9999-12-31"])("can be %s, and reads the same when the form opens again", (text) => {
    const form = openGoalForm(goal, null);
    const changes = readGoalFormChanges({ ...form, texts: { ...form.texts, deadline: text } }, goal)!;
    expect([findGoalFormError(changes.patch), openGoalForm({ ...goal, deadline: changes.patch.deadline as number }, null).texts.deadline]).toEqual([null, text]);
  });
});
