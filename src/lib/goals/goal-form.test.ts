import { describe, expect, it } from "vitest";
import { findGoalFormError, openGoalForm, readGoalFormChanges, readWholeNumber, type KnownGoal } from "./goal-form";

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

describe("a typed whole number (#941)", () => {
  it.each([
    ["10", 10], ["+5", 5], ["-10", -10], [" 7 ", 7], ["007", 7], ["", 0], [" ", 0], ["0", 0], ["0.000", 0], ["0e-400", 0],
    ["1.0", 1], ["5.", 5], ["-3.00", -3], ["1e3", 1000], ["1E+3", 1000], ["0.5e1", 5], [".5e1", 5], ["10.50e1", 105], ["1000e-3", 1], ["-120.0e-1", -12],
    ["9007199254740991", Number.MAX_SAFE_INTEGER], ["9007199254740991.0", Number.MAX_SAFE_INTEGER], ["90071992547409910e-1", Number.MAX_SAFE_INTEGER],
    // Too large to be counted exactly, which the forms refuse.
    ["9007199254740993", 2 ** 53], ["1e400", Infinity], ["-1e400", -Infinity],
  ])("%j is %d", (text, number) => {
    // Adding 0 makes no difference between 0 and -0.
    expect(readWholeNumber(text) + 0).toBe(number);
  });

  it.each([
    "2.5", "0.5", ".5", "-0.5", "1e-3", "1001e-3", "10.55e1", "15e-1",
    // `Number` makes a whole number of each of these.
    "1.0000000000000001", "-1.0000000000000001", "4503599627370496.5", "999999999999999.99", "0.99999999999999999", "10000000000000001e-16", "1.00000000000000001e1", "1.00000000000000001E1", " 1.0000000000000001 ", "1e-400", "1e-99999999999999999999",
    "five", "1.2.3", "1e", ".", "-", "e3", "1 000", "1,5",
  ])("%j is none", (text) => {
    expect(readWholeNumber(text)).toBeNaN();
  });

  it("reads a very long text at once", () => {
    const zeros = "0".repeat(200_000);
    expect([readWholeNumber(`1.${zeros}`), readWholeNumber(`1.${zeros}1`), readWholeNumber(`${zeros}x`)]).toEqual([1, NaN, NaN]);
  });

  it("a target that only rounding makes the stored one is a mistake, and not no change", () => {
    const form = openGoalForm(goal, null);
    const changes = readGoalFormChanges({ ...form, texts: { ...form.texts, targetValue: "100.00000000000000001" } }, goal);
    expect(findGoalFormError(changes!.patch)).toBe("Enter the target as a whole number from 1.");
  });
});
