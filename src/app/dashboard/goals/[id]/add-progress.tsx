"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Goal } from "@/lib/db/types";
import { readWholeNumber } from "@/lib/goals/goal-form";
import { isGatewayError, isSignalsThere } from "@/lib/is-signals-there";
import { addLateNotice } from "@/lib/late-notices";
import { saveErrorMessage } from "@/lib/save-error-message";

/** What the route answers when it added nothing. */
type Refusal = { code?: string; details?: { stored?: { currentValue: number } } };

/** An amount that wasn't added, or that got no answer. */
type OpenAmount = {
  amount: number;
  /** The total that the page showed then. */
  before: number;
  /** Without an answer it can be in the stored total. */
  isLost: boolean;
  /** Whether Signals has named the stored total since. */
  isAsked: boolean;
};

const describe = ({ amount, before, isLost }: OpenAmount, total: number) =>
  isLost
    ? `Nothing was added this time. The total stored now is ${total.toLocaleString()}, and the page showed ${before.toLocaleString()} when you added ${amount.toLocaleString()}. Check whether that ${amount.toLocaleString()} is in it already.`
    : `${amount.toLocaleString()} was not added. The total stored now is ${total.toLocaleString()}, and the page showed ${before.toLocaleString()}.`;

/**
 * The field that adds an amount to the progress of a goal (#941). Each amount names the total that the page shows and counts only
 * when that is the stored one, so that an amount that is sent twice, or arrives late, normally counts once.
 */
export function AddProgress({ goal, onTotal }: { goal: Goal; onTotal: (total: number) => void }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<OpenAmount | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  /** The answer can come when the page is gone. */
  const isOnPage = useRef(false);
  useEffect(() => {
    isOnPage.current = true;
    return () => {
      isOnPage.current = false;
    };
  }, []);

  const total = goal.currentValue;
  // With the total that the page shows, also when it was read again since.
  const question = open?.isAsked ? `${describe(open, total)} Clicking Add Progress again adds the amount in the field to ${total.toLocaleString()}.` : null;
  // Both, because the person has to see the question before the next amount.
  const alerts = adding ? [] : [error, question].filter((one) => one !== null);

  async function add() {
    if (adding) return;
    const amount = readWholeNumber(text);
    setAdded(null);
    if (!Number.isSafeInteger(amount) || amount === 0) {
      setError("Enter a whole number other than 0 with at most 15 digits, for example 10 or -10.");
      return;
    }
    const say = (message: string) => {
      if (isOnPage.current) setError(message);
      else addLateNotice({ about: `Progress of ${goal.name}`, text: message });
    };
    /** After an amount without an answer, Signals names the stored total first and adds nothing. */
    const isQuestion = open !== null && !open.isAsked;
    setAdding(true);
    setError(null);
    try {
      const response = await fetch(`/api/goals/${goal.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ addProgress: { amount, to: isQuestion ? null : total } }),
        // After that it counts as no answer. Signals itself waits up to 10 seconds for a locked database.
        signal: AbortSignal.timeout(30_000),
      });
      if (isGatewayError(response.status)) throw new Error("No answer from Signals");
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as Refusal | null;
        const stored = body?.code === "CHANGED_MEANWHILE" ? body.details?.stored?.currentValue : undefined;
        if (stored !== undefined) {
          const asked = { ...(open?.isLost ? open : { amount, before: total, isLost: false }), isAsked: true };
          setOpen(asked);
          onTotal(stored);
          if (!isOnPage.current) say(describe(asked, stored));
        } else if (response.status === 404) {
          setOpen(null);
          say("This goal was deleted. Nothing was added.");
        } else if (body?.code === "TOTAL_OUT_OF_RANGE") say("The total would be outside the range that Signals can count. Nothing was added.");
        else say(saveErrorMessage(body, "add the progress"));
        return;
      }
      const saved = (await response.json()) as Goal;
      if (saved.currentValue !== total + amount) {
        // After a rollback, a Signals that doesn't know the amount leaves it out.
        say("Nothing was added, because this page is from another version of Signals. Load the page again.");
        return;
      }
      const [what, now] = [`${amount.toLocaleString()} was added.`, saved.currentValue.toLocaleString()];
      setText("");
      setOpen(null);
      setAdded(`${what} The total is ${now}.`);
      // The person can be back on the page and have the same amount in the field.
      if (!isOnPage.current) addLateNotice({ about: `Progress of ${goal.name}`, text: `${what} The total was ${now} then.` });
      onTotal(saved.currentValue);
      // The button is disabled without an amount.
      if (document.activeElement === button.current) field.current?.focus();
    } catch {
      // A question adds nothing, so then it is about the amount before.
      const lost = isQuestion ? open : { amount, before: total, isLost: true, isAsked: false };
      setOpen(lost);
      say(`Signals did not answer, so it isn't known whether ${lost.amount.toLocaleString()} was added. Check that it is running and the total before you add it again.`);
      // The person can be back on the page, which is another one then.
      if (!isOnPage.current && (await isSignalsThere())) router.refresh();
    } finally {
      setAdding(false);
    }
  }

  return (
    <div>
      <div className="flex items-center gap-2">
        <input
          ref={field}
          type="number"
          step={1}
          aria-label="Amount to add"
          aria-describedby={alerts.length > 0 ? "add-progress-error" : undefined}
          className="flex h-9 w-24 rounded-md border border-input bg-background px-3 py-1 text-sm read-only:opacity-50"
          placeholder="+10"
          value={text}
          readOnly={adding}
          onChange={(e) => setText(e.target.value)}
        />
        {/* Not disabled while it adds, which would take the focus away. */}
        <Button ref={button} size="sm" variant="outline" onClick={add} disabled={!text} aria-disabled={adding} className="aria-disabled:opacity-50">
          <Plus className="h-3 w-3 mr-1" />
          Add Progress
        </Button>
      </div>
      {alerts.length > 0 ? (
        <div id="add-progress-error" role="alert" className="mt-2 space-y-1 text-sm text-destructive">
          {alerts.map((one) => <p key={one}>{one}</p>)}
        </div>
      ) : null}
      <p role="status" className="sr-only">{adding ? "Adding the progress" : added}</p>
    </div>
  );
}
