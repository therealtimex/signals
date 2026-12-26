import { useCallback, useEffect, useRef, useState } from "react";
import { orgDedupeKey } from "@/lib/db/backfills/org-names";
import type { ProfileDelta } from "@/lib/runbook/contract";
import type { ApplyRunbookDeltasResult } from "@/lib/db/queries/runbook-profile-deltas";
import {
  describeSaveRefusal,
  listFields,
  PROFILE_FIELDS,
  SAVE_UNKNOWN,
  showsWhole,
  type ProfileField,
} from "@/components/explore/explore-profile-change-format";

type Job = { isCurrent: boolean; orgName: string; title: string | null };
type ContactValues = Partial<Record<"company" | "title" | "bio", string | null>> & {
  currentJobs: Job[];
  primaryAccountId: string | null;
};
type ContactAnswer = Pick<ContactValues, "company" | "title" | "bio"> & {
  employments?: Job[];
  identities?: Array<{ id: string; isPrimary: number | boolean | null }>;
};
/** A value this page saved, and what the contact held right after that; not known until it was loaded. */
type Confirmed = { liveValue: string; stored?: string | null };
export type SaveResult = { saved: boolean; message: string };

const plain = (value: string | null | undefined) => value?.trim() || null;

/** Every load of the runbook brings new objects, so a suggestion is known again by what it says. */
const isSame = (a: ProfileDelta, b: ProfileDelta) =>
  a.field === b.field && a.liveValue === b.liveValue && a.sourceUrl === b.sourceUrl && a.crmValue === b.crmValue;

/** The agent can list the same suggestion twice. */
const withoutRepeats = (deltas: readonly ProfileDelta[]) =>
  deltas.filter((delta, index) => deltas.findIndex((other) => isSame(other, delta)) === index);

const storedValue = (values: ContactValues, field: "company" | "primary_channel") =>
  field === "company" ? plain(values.company) : values.primaryAccountId;

/**
 * The profile changes of one runbook: what the person chose, and the confirmation. Mount it anew for
 * another runbook, so that a choice can't move to it. `onSettled` runs after every confirmation, also
 * a refused one, because the values on the page may be out of date.
 */
export function useProfileChanges(input: {
  contactId: string;
  runbookId: string;
  deltas: readonly ProfileDelta[];
  archived: boolean;
  revision: unknown;
  onSettled: () => void;
}) {
  const { contactId, runbookId, archived, revision, onSettled } = input;
  /** One suggestion for each field at most, as the server takes them. */
  const [chosen, setChosen] = useState<Partial<Record<ProfileField, ProfileDelta>>>({});
  /** Saved values that can't be told from the contact's own text: a company keeps its own spelling. */
  const [confirmed, setConfirmed] = useState<Partial<Record<"company" | "primary_channel", Confirmed>>>({});
  const [values, setValues] = useState<ContactValues | null>(null);
  /** The last load failed: nothing is known about the contact now, and nothing is offered. */
  const [valuesFailed, setValuesFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SaveResult | null>(null);

  const newestLoad = useRef(0);

  /** Whether this load brought the values, and no newer one took its place. */
  const loadValues = useCallback(async () => {
    const load = ++newestLoad.current;
    const response = await fetch(`/api/contacts/${contactId}`).catch(() => null);
    const contact = response?.ok ? ((await response.json().catch(() => null)) as ContactAnswer | null) : null;
    // A load sent before the changes were saved must not bring the old values back.
    if (load !== newestLoad.current) return false;
    setValuesFailed(!contact);
    if (!contact) {
      setValues(null);
      setConfirmed({});
    } else {
      const loaded: ContactValues = {
        company: contact.company,
        title: contact.title,
        bio: contact.bio,
        currentJobs: (contact.employments ?? []).filter((job) => job.isCurrent),
        primaryAccountId: contact.identities?.find((account) => account.isPrimary)?.id ?? null,
      };
      setValues(loaded);
      const settle = (field: "company" | "primary_channel", saved: Confirmed | undefined) =>
        saved && saved.stored === undefined ? { [field]: { ...saved, stored: storedValue(loaded, field) } } : {};
      setConfirmed((before) => ({
        ...before,
        ...settle("company", before.company),
        ...settle("primary_channel", before.primary_channel),
      }));
    }
    return contact !== null;
  }, [contactId]);

  useEffect(() => {
    void loadValues();
  }, [loadValues, revision]);

  const deltas = withoutRepeats(input.deltas);

  /** What the contact has now, or undefined when this page can't tell. */
  function currentValue(field: ProfileField): string | null | undefined {
    if (field !== "company" && field !== "title" && field !== "bio") return undefined;
    return values?.[field] === undefined ? undefined : plain(values[field]);
  }

  function hasValue({ field, liveValue }: ProfileDelta): boolean {
    if (field === "company" || field === "primary_channel") {
      const saved = confirmed[field];
      // Somebody can have put the old value back since.
      const kept = !values || saved?.stored === undefined || saved.stored === storedValue(values, field);
      if (saved?.liveValue === liveValue && kept) return true;
    }
    return currentValue(field) === plain(liveValue);
  }

  function choose(delta: ProfileDelta, on: boolean) {
    // What is ticked was sent already.
    if (saving) return;
    setChosen(({ [delta.field]: _previous, ...others }) => (on ? { ...others, [delta.field]: delta } : others));
  }

  /** Whether the suggestion has a box. */
  const isOffered = (delta: ProfileDelta) =>
    !archived && !valuesFailed && delta.field !== "identity" && !hasValue(delta) && showsWhole(delta.liveValue);

  /** Whether that box is ticked. Only such a suggestion is sent. A choice whose box is gone comes back with it. */
  function isChosen(delta: ProfileDelta): boolean {
    const choice = chosen[delta.field];
    return choice !== undefined && isSame(choice, delta) && isOffered(delta);
  }

  const chosenDeltas = PROFILE_FIELDS.flatMap((field) => deltas.find((delta) => delta.field === field && isChosen(delta)) ?? []);

  // A new company starts without a title. One that the contact already has from this runbook goes along,
  // or it would be lost.
  const newCompany = chosenDeltas.find((delta) => delta.field === "company");
  const newTitle = chosenDeltas.find((delta) => delta.field === "title");
  const keptTitle =
    newCompany && !newTitle ? deltas.find((delta) => delta.field === "title" && hasValue(delta)) : undefined;
  /** A new company ends every current job at another one. A current job there stays, with its title. */
  const isThere = (job: Job) => newCompany !== undefined && orgDedupeKey(job.orgName) === orgDedupeKey(newCompany.liveValue);
  const currentJobs = values?.currentJobs ?? [];
  const endingJobs = newCompany ? currentJobs.filter((job) => !isThere(job)).length : 0;
  const titlesThere = [...new Set(currentJobs.flatMap((job) => (isThere(job) ? [plain(job.title)] : [])))];

  async function apply() {
    if (saving || chosenDeltas.length === 0) return;
    const fields = chosenDeltas.map((delta) => delta.field);
    setSaving(true);
    setResult(null);
    // The refusal this is for means that the contact has no company now. One that was suggested in place
    // of another company would be refused too.
    const suggestsCompany = deltas.some((delta) => delta.field === "company" && !plain(delta.crmValue) && isOffered(delta));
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
        const channel = chosenDeltas.find((delta) => delta.field === "primary_channel");
        setConfirmed((before) => ({
          ...before,
          ...(newCompany ? { company: { liveValue: newCompany.liveValue } } : {}),
          ...(channel ? { primary_channel: { liveValue: channel.liveValue } } : {}),
        }));
      } else {
        outcome = { saved: false, message: describeSaveRefusal(await response.json().catch(() => null), fields, suggestsCompany) };
      }
    } catch {
      // No answer, or half of one: `SAVE_UNKNOWN`.
    }
    setResult(outcome);
    setSaving(false);
    void loadValues();
    onSettled();
  }

  return { deltas, isOffered, isChosen, chosenDeltas, newCompany, newTitle, keptTitle, titlesThere, endingJobs, valuesFailed, loadValues, choose, currentValue, hasValue, saving, result, apply };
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
