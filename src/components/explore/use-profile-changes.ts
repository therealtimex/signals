import { useCallback, useEffect, useRef, useState } from "react";
import type { ProfileDelta } from "@/lib/runbook/contract";
import type { ApplyRunbookDeltasResult } from "@/lib/db/queries/runbook-profile-deltas";
import {
  describeSaveRefusal,
  listFields,
  PROFILE_FIELDS,
  SAVE_UNKNOWN,
  type ProfileField,
} from "@/components/explore/explore-profile-change-format";

type ContactValues = Partial<Record<"company" | "title" | "bio", string | null>>;
export type SaveResult = { saved: boolean; message: string };

const plain = (value: string | null | undefined) => value?.trim() || null;

/**
 * The profile changes of one runbook: what the person chose, and the confirmation. Mount it anew for
 * another runbook, so that a choice can't move to it. `onSettled` runs after every confirmation, also
 * a refused one, because the values on the page may be out of date.
 */
export function useProfileChanges(input: {
  contactId: string;
  runbookId: string;
  deltas: readonly ProfileDelta[];
  revision: unknown;
  onSettled: () => void;
}) {
  const { contactId, runbookId, deltas, revision, onSettled } = input;
  /** One suggestion for each field at most, as the server takes them. */
  const [chosen, setChosen] = useState<Partial<Record<ProfileField, ProfileDelta>>>({});
  /** Values this page saved that can't be told from the contact's own text: a company keeps its own spelling. */
  const [confirmed, setConfirmed] = useState<Partial<Record<ProfileField, string>>>({});
  const [values, setValues] = useState<ContactValues | null>(null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SaveResult | null>(null);

  const newestLoad = useRef(0);

  const loadValues = useCallback(async () => {
    const load = ++newestLoad.current;
    const response = await fetch(`/api/contacts/${contactId}`).catch(() => null);
    const contact = response?.ok ? ((await response.json().catch(() => null)) as ContactValues | null) : null;
    // A load sent before the changes were saved must not bring the old values back.
    if (contact && load === newestLoad.current) {
      setValues({ company: contact.company, title: contact.title, bio: contact.bio });
    }
  }, [contactId]);

  useEffect(() => {
    void loadValues();
  }, [loadValues, revision]);

  /** What the contact has now, or undefined when this page can't tell. */
  function currentValue(field: ProfileField): string | null | undefined {
    if (field !== "company" && field !== "title" && field !== "bio") return undefined;
    return values?.[field] === undefined ? undefined : plain(values[field]);
  }

  function hasValue({ field, liveValue }: ProfileDelta): boolean {
    return confirmed[field] === liveValue || currentValue(field) === plain(liveValue);
  }

  function choose(delta: ProfileDelta, on: boolean) {
    setChosen(({ [delta.field]: _previous, ...others }) => (on ? { ...others, [delta.field]: delta } : others));
  }

  const chosenDeltas = PROFILE_FIELDS.flatMap((field) => {
    const delta = chosen[field];
    return delta && !hasValue(delta) ? [delta] : [];
  });

  // A new company starts without a title. One that the contact already has from this runbook goes along,
  // or it would be lost.
  const keptTitle =
    chosen.company && !chosen.title ? deltas.find((delta) => delta.field === "title" && hasValue(delta)) : undefined;

  async function apply() {
    if (saving || chosenDeltas.length === 0) return;
    const fields = chosenDeltas.map((delta) => delta.field);
    setSaving(true);
    setResult(null);
    let outcome: SaveResult = { saved: false, message: SAVE_UNKNOWN };
    try {
      const response = await fetch(`/api/contacts/${contactId}/runbook/${runbookId}/apply-deltas?includeLocalOnly=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          changes: [...chosenDeltas, ...(keptTitle ? [keptTitle] : [])].map(({ field, crmValue, liveValue }) => ({ field, crmValue, liveValue })),
        }),
      });
      if (response.ok) {
        const { changes } = (await response.json()) as Pick<ApplyRunbookDeltasResult, "changes">;
        outcome = { saved: true, message: describeSaved(changes) };
        setChosen({});
        const { company, primary_channel: channel } = chosen;
        setConfirmed((before) => ({
          ...before,
          ...(company ? { company: company.liveValue } : {}),
          ...(channel ? { primary_channel: channel.liveValue } : {}),
        }));
      } else {
        outcome = { saved: false, message: describeSaveRefusal(await response.json().catch(() => null), fields) };
      }
    } catch {
      // No answer, or half of one: `SAVE_UNKNOWN`.
    }
    setResult(outcome);
    setSaving(false);
    void loadValues();
    onSettled();
  }

  return { chosen, chosenDeltas, keptTitle, choose, currentValue, hasValue, saving, result, apply };
}

function describeSaved(changes: ApplyRunbookDeltasResult["changes"]): string {
  const withOutcome = (outcome: "applied" | "already_applied") =>
    changes.flatMap((change) => (change.outcome === outcome ? [change.field] : []));
  const applied = withOutcome("applied");
  const already = withOutcome("already_applied");
  return [
    applied.length > 0 ? `Saved: ${listFields(applied)}.` : "",
    already.length > 0 ? `The contact already had this: ${listFields(already)}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}
