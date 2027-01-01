"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { StoredNow } from "@/components/stored-now";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useUnansweredSave } from "@/hooks/use-unanswered-save";
import type { Goal } from "@/lib/db/types";
import {
  GOAL_FORM_FIELDS,
  findGoalFormError,
  formatDate,
  noteUnanswered,
  openGoalForm,
  readGoalFormChanges,
  readNewGoal,
  takeStored,
  toGoalFormText,
  type GoalFormChanges,
  type GoalFormField,
  type GoalFormValues,
  type KnownGoal,
} from "@/lib/goals/goal-form";
import { isGatewayError, isSignalsThere } from "@/lib/is-signals-there";
import { addLateNotice, settleLateNotices, startSave } from "@/lib/late-notices";
import { SAVE_UNANSWERED, saveErrorMessage } from "@/lib/save-error-message";

const GOAL_TYPES: Record<string, string> = {
  audience_growth: "Audience Growth",
  lead_generation: "Lead Generation",
  content_engagement: "Content Engagement",
  pipeline_progression: "Pipeline Progression",
};

const PLATFORMS: Record<string, string> = {
  "cross-platform": "Cross-platform",
  x: "X / Twitter",
  linkedin: "LinkedIn",
};

const UNITS = [
  "contacts",
  "followers",
  "leads",
  "engagements",
  "posts",
  "impressions",
];

const IDS: Record<GoalFormField, string> = {
  name: "goal-name",
  goalType: "goal-type",
  platform: "goal-platform",
  targetValue: "target-value",
  unit: "goal-unit",
  deadline: "deadline",
};

const CREATE_UNANSWERED =
  "Signals did not answer, so the goal may have been created or not. Look at the list of all goals before you create it again.";

/** What the route answers when it saved nothing. */
type GoalRefusal = { code?: string; details?: { stored?: GoalFormValues } };

/** A stored value as the form shows it. */
function toShownText(goal: KnownGoal, field: GoalFormField): string {
  const text = toGoalFormText(goal, field);
  if (field === "goalType") return GOAL_TYPES[text] ?? text;
  if (field === "platform") return PLATFORMS[text] ?? text;
  if (field !== "deadline" || !text) return text;
  return formatDate(goal.deadline!, "UTC");
}

interface GoalDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: (goal: Goal) => void;
  editGoal?: Goal;
}

export function GoalDialog({ open, page, ...props }: GoalDialogProps & {
  /** The goal as the server sent it last. */
  page?: Goal;
}) {
  const [saving, setSaving] = useState(false);
  /** The last save when it got no answer, also of an earlier form, while the page doesn't show what became of it. */
  const [unanswered, setUnanswered] = useUnansweredSave<GoalFormChanges>(page);
  return (
    <GoalForm
      // While a save is under way it stays the same form when it is closed and opened.
      key={open || saving ? "open" : "closed"}
      {...props}
      open={open}
      saving={saving}
      onSavingChange={setSaving}
      unanswered={unanswered}
      onUnanswered={setUnanswered}
    />
  );
}

function GoalForm({
  open,
  onOpenChange,
  onSuccess,
  editGoal,
  saving,
  onSavingChange,
  unanswered,
  onUnanswered,
}: GoalDialogProps & {
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
  unanswered: GoalFormChanges | null;
  onUnanswered: (save: GoalFormChanges | null) => void;
}) {
  const router = useRouter();
  /** The goal as this form knows it: as it was when the form opened, and the values that a refusal named since. */
  const [known, setKnown] = useState<KnownGoal | undefined>(editGoal);
  const [form, setForm] = useState(() => openGoalForm(editGoal, unanswered));
  /** Whether to say that a save of an earlier form got no answer. */
  const [hasEarlier, setHasEarlier] = useState(unanswered !== null);
  /** The fields for which a refusal named another stored value. */
  const [conflicts, setConflicts] = useState<GoalFormField[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** The answer to a save can come while the form is closed, or with its page gone. */
  const isShown = useRef(false);
  const isOnPage = useRef(false);
  useEffect(() => {
    isOnPage.current = true;
    return () => {
      isOnPage.current = false;
    };
  }, []);
  useEffect(() => {
    isShown.current = open;
    return () => {
      isShown.current = false;
    };
  }, [open]);

  const { texts } = form;
  const change = (field: GoalFormField, value: string) => setForm((before) => ({ ...before, texts: { ...before.texts, [field]: value } }));

  function refuse(status: number, body: GoalRefusal | null): string {
    if (editGoal && status === 404) return "This goal was deleted. Nothing was saved.";
    const stored = body?.details?.stored;
    if (!stored) return saveErrorMessage(body, editGoal ? "save the goal" : "create the goal");
    // The page behind the form is as old as the form.
    router.refresh();
    const fields = Object.keys(stored) as GoalFormField[];
    setKnown((before) => ({ ...before!, ...(stored as Partial<KnownGoal>) }));
    setForm((before) => takeStored(before, stored));
    setConflicts((before) => [...new Set([...before, ...fields])]);
    return `Nothing was saved. Another value is stored now for: ${fields.map((field) => GOAL_FORM_FIELDS[field]).join(", ")}.`;
  }

  async function save() {
    if (saving) return;
    const changes = known ? readGoalFormChanges(form, known) : { patch: readNewGoal(texts), openedWith: {} };
    // The browser gives no text for a date that is typed only in part, as for none.
    if ((document.getElementById(IDS.deadline) as HTMLInputElement | null)?.validity?.badInput) {
      setError("Enter the whole deadline, or none.");
      return;
    }
    if (!changes) {
      onOpenChange(false);
      return;
    }
    const mistake = findGoalFormError(changes.patch);
    if (mistake) {
      setError(mistake);
      return;
    }

    const attempt = startSave(editGoal ? `changes to goal ${editGoal.id}` : "a new goal", Object.keys(changes.patch));
    const say = (text: string, inForm = "") => {
      if (isShown.current) setError(text + inForm);
      // Another new goal says nothing about this one.
      else addLateNotice({ about: editGoal ? `Changes to ${editGoal.name}` : `New goal ${texts.name.trim()}`, text, save: editGoal ? attempt : undefined });
    };
    onSavingChange(true);
    setError(null);
    setHasEarlier(false);
    try {
      const response = await fetch(editGoal ? `/api/goals/${editGoal.id}` : "/api/goals", {
        method: editGoal ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(editGoal ? { ...changes.patch, openedWith: changes.openedWith } : changes.patch),
        // After that it counts as a save without an answer. Signals itself waits up to 10 seconds for a locked database.
        signal: AbortSignal.timeout(30_000),
      });
      if (isGatewayError(response.status)) throw new Error("No answer from Signals");
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as GoalRefusal | null;
        const text = refuse(response.status, body);
        // What the save before it did isn't known.
        say(form.unclear.size > 0 ? text.replace("Nothing was saved.", "This time nothing was saved.") : text, body?.details?.stored ? " Saving again replaces it with what is in the form." : "");
        return;
      }
      const saved = (await response.json()) as Goal;
      if (editGoal) settleLateNotices(attempt);
      onUnanswered(null);
      if (isShown.current) onOpenChange(false);
      onSuccess(saved);
    } catch {
      if (editGoal) {
        setForm((before) => noteUnanswered(before, changes));
        onUnanswered(changes);
        setConflicts([]);
      }
      say(editGoal ? SAVE_UNANSWERED : CREATE_UNANSWERED);
      // The person can be back on the page, which is another one then. And a new goal can be in the list.
      // The form doesn't wait for that, which can take as long as Signals hangs.
      if (!editGoal || !isOnPage.current) void isSignalsThere().then((isThere) => { if (isThere) router.refresh(); });
    } finally {
      onSavingChange(false);
    }
  }

  const isAsked = (field: GoalFormField) => known !== undefined && conflicts.includes(field) && texts[field] !== toGoalFormText(known, field);
  const control = (field: GoalFormField) => ({
    id: IDS[field],
    ...(isAsked(field) ? { "aria-invalid": true, "aria-describedby": `${IDS[field]}-stored` } : {}),
  });
  const choice = (field: GoalFormField, labels: [string, string][]) => (
    <Select value={texts[field]} onValueChange={(value) => change(field, value)}>
      <SelectTrigger {...control(field)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {labels.map(([value, label]) => (
          <SelectItem key={value} value={value}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
  /** A field with its label, and what is stored now when that is in question. */
  const row = (field: GoalFormField, input: ReactNode, label: string = GOAL_FORM_FIELDS[field]) => (
    <div className="space-y-2">
      <Label htmlFor={IDS[field]}>{label}</Label>
      {input}
      {isAsked(field) ? (
        <StoredNow
          id={`${IDS[field]}-stored`}
          name={GOAL_FORM_FIELDS[field]}
          text={toShownText(known!, field)}
          onUse={() => {
            if (!conflicts.some((other) => other !== field && isAsked(other))) setError(null);
            change(field, toGoalFormText(known!, field));
            document.getElementById(IDS[field])?.focus();
          }}
        />
      ) : null}
    </div>
  );
  /** An agent can store a unit that isn't in the list. A choice can't be empty. */
  const units = [...new Set([...UNITS, ...[editGoal?.unit, known?.unit, texts.unit].flatMap((unit) => unit || [])])];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{editGoal ? "Edit Goal" : "Create Goal"}</DialogTitle>
        </DialogHeader>

        {hasEarlier ? <p className="text-sm text-destructive" role="alert">{SAVE_UNANSWERED}</p> : null}
        <fieldset disabled={saving} className="min-w-0 space-y-4">
          {row("name", (
            <Input
              {...control("name")}
              placeholder="e.g. Generate 100 new leads"
              value={texts.name}
              onChange={(e) => change("name", e.target.value)}
            />
          ))}
          <div className="grid grid-cols-2 items-start gap-4">
            {row("goalType", choice("goalType", Object.entries(GOAL_TYPES)))}
            {row("platform", choice("platform", Object.entries(PLATFORMS)))}
          </div>
          <div className="grid grid-cols-2 items-start gap-4">
            {row("targetValue", (
              <Input
                {...control("targetValue")}
                type="number"
                min={1}
                placeholder="100"
                value={texts.targetValue}
                onChange={(e) => change("targetValue", e.target.value)}
              />
            ))}
            {row("unit", choice("unit", units.map((unit) => [unit, unit])))}
          </div>
          {row("deadline", (
            <Input
              {...control("deadline")}
              type="date"
              value={texts.deadline}
              onChange={(e) => change("deadline", e.target.value)}
            />
          ), "Deadline (optional)")}
        </fieldset>

        {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
        <p role="status" className="sr-only">{saving ? "Saving the goal" : null}</p>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          {/* Not disabled while it saves, which would take the focus away. */}
          <Button onClick={save} disabled={!texts.name.trim() || !texts.targetValue} aria-disabled={saving} className="aria-disabled:opacity-50">
            {saving ? "Saving..." : editGoal ? "Update" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
