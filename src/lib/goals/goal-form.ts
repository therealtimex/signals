import type { Goal } from "@/lib/db/types";

/** The fields of the form for a goal, with the name that the form gives them. */
export const GOAL_FORM_FIELDS = {
  name: "Name",
  goalType: "Goal Type",
  platform: "Platform",
  targetValue: "Target",
  unit: "Unit",
  deadline: "Deadline",
} as const;

export type GoalFormField = keyof typeof GOAL_FORM_FIELDS;
/** What stands in each field. */
export type GoalFormTexts = Record<GoalFormField, string>;
export type GoalFormValue = string | number | null;
export type GoalFormValues = Partial<Record<GoalFormField, GoalFormValue>>;
/** For a field, each value that can be the stored one, as far as the form knows. */
export type GoalFormVersions = Partial<Record<GoalFormField, GoalFormValue[]>>;
export type GoalFormChanges = {
  patch: GoalFormValues;
  /** For the same fields. */
  openedWith: GoalFormVersions;
};
export type GoalFormState = {
  texts: GoalFormTexts;
  versions: GoalFormVersions;
  /** The fields of a save without an answer. Nobody knows whether they are stored. */
  unclear: ReadonlySet<GoalFormField>;
};
/** A goal as the form knows it. */
export type KnownGoal = Pick<Goal, GoalFormField>;

const FIELDS = Object.keys(GOAL_FORM_FIELDS) as GoalFormField[];
/** A choice needs a value for "no platform". */
const ALL_PLATFORMS = "cross-platform";
const NEW_GOAL: GoalFormTexts = { name: "", goalType: "lead_generation", platform: ALL_PLATFORMS, targetValue: "", unit: "contacts", deadline: "" };

/** The day of a deadline, which is all that the form shows of it. */
function toDay(seconds: number): string {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? String(seconds) : date.toISOString().split("T")[0]!;
}

/** A stored time as its day, or a dash when it is no date. */
export function formatDate(seconds: number, timeZone?: "UTC"): string {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? "–" : date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone });
}

function toText(value: GoalFormValue, field: GoalFormField): string {
  if (field === "deadline") return typeof value === "number" ? toDay(value) : "";
  return value === null ? ALL_PLATFORMS : String(value);
}
export const toGoalFormText = (goal: KnownGoal, field: GoalFormField) => toText(goal[field], field);

/** Whether the form shows both values as the same. */
export const isSameGoalValue = (field: GoalFormField, a: GoalFormValue, b: GoalFormValue) =>
  a === b || toText(a, field).trim() === toText(b, field).trim();

/**
 * A typed whole number, NaN for one with a fraction. The text decides, because `Number` rounds: 1.0000000000000001 would be 1.
 * Whether the number is one that can be counted exactly is left to the caller.
 */
export function readWholeNumber(text: string): number {
  const [, whole = "", fraction = "", exponent = "0"] = /^[+-]?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text.trim()) ?? [];
  /** How many of the digits are behind the point once the exponent has moved it. */
  const behind = fraction.length - Number(exponent);
  return behind > 0 && /[1-9]/.test((whole + fraction).slice(-behind)) ? NaN : Number(text);
}

function readField(text: string, field: GoalFormField): GoalFormValue {
  if (field === "name") return text.trim();
  if (field === "targetValue") return readWholeNumber(text);
  // A year of five digits would be read as another kind of date.
  if (field === "deadline") return text ? (/^\d{4}-/.test(text) ? Date.parse(text) / 1000 : NaN) : null;
  return field === "platform" && text === ALL_PLATFORMS ? null : text;
}

/** All fields of a new goal. */
export const readNewGoal = (texts: GoalFormTexts) => Object.fromEntries(FIELDS.map((field) => [field, readField(texts[field], field)])) as GoalFormValues;

/** Why these values can't be sent, or null. */
export function findGoalFormError({ targetValue, deadline }: GoalFormValues): string | null {
  if (targetValue !== undefined && !(Number.isSafeInteger(targetValue) && Number(targetValue) > 0)) return "Enter the target as a whole number from 1.";
  return Number.isNaN(deadline) ? "Enter a deadline with a year up to 9999." : null;
}

/** After a save without an answer, what it sent can be the stored value, too. */
export function noteUnanswered(form: GoalFormState, { patch }: GoalFormChanges): GoalFormState {
  const sent = Object.entries(patch) as [GoalFormField, GoalFormValue][];
  return {
    ...form,
    versions: { ...form.versions, ...Object.fromEntries(sent.map(([field, value]) => [field, [...new Set([...form.versions[field]!, value])]])) },
    // A save sends the unclear fields of the one before it again.
    unclear: new Set(sent.map(([field]) => field)),
  };
}

/**
 * The form as it opens, for a new goal without one: with what the person typed for a save that got no answer. Those fields go with
 * what that save knew, because the page can show a newer value by now that the person didn't see in the form.
 */
export function openGoalForm(goal: KnownGoal | undefined, unanswered: GoalFormChanges | null): GoalFormState {
  if (!goal) return { texts: NEW_GOAL, versions: {}, unclear: new Set() };
  const form: GoalFormState = {
    texts: Object.fromEntries(FIELDS.map((field) => [field, toGoalFormText(goal, field)])) as GoalFormTexts,
    versions: Object.fromEntries(FIELDS.map((field) => [field, [goal[field]]])),
    unclear: new Set(),
  };
  if (!unanswered) return form;
  const typed = (Object.entries(unanswered.patch) as [GoalFormField, GoalFormValue][]).map(([field, value]) => [field, toText(value, field)]);
  return noteUnanswered({ ...form, texts: { ...form.texts, ...Object.fromEntries(typed) }, versions: { ...form.versions, ...unanswered.openedWith } }, unanswered);
}

/** After a refusal: whatever a save without an answer did, this is stored now. */
export function takeStored(form: GoalFormState, stored: GoalFormValues): GoalFormState {
  return {
    ...form,
    versions: { ...form.versions, ...Object.fromEntries(Object.entries(stored).map(([field, value]) => [field, [value]])) },
    unclear: new Set([...form.unclear].filter((field) => !(field in stored))),
  };
}

/** The fields that the person changed, and those of saves that got no answer. Null when there are none. */
export function readGoalFormChanges({ texts, versions, unclear }: GoalFormState, known: KnownGoal): GoalFormChanges | null {
  const changed = FIELDS.flatMap((field) => {
    // The value as it is known, because a deadline has a time that the form doesn't show.
    const value = texts[field] === toGoalFormText(known, field) ? known[field] : readField(texts[field], field);
    return value === known[field] && !unclear.has(field) ? [] : [{ field, value, versions: versions[field]! }];
  });
  if (changed.length === 0) return null;
  return {
    patch: Object.fromEntries(changed.map(({ field, value }) => [field, value])),
    openedWith: Object.fromEntries(changed.map((one) => [one.field, one.versions])),
  };
}
