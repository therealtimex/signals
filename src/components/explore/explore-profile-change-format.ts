/** What the Target Playbook says about the profile changes a runbook suggests (#733). */
import { webText } from "@/components/explore/explore-runbook-format";
import type { ProfileDelta } from "@/lib/runbook/contract";

export type ProfileField = ProfileDelta["field"];

/** In the order they are offered: a title belongs to the company, so they stand together. */
export const PROFILE_FIELDS: ProfileField[] = ["company", "title", "bio", "primary_channel", "identity"];

export const PROFILE_FIELD_LABELS: Record<ProfileField, string> = {
  company: "Company",
  title: "Job title",
  bio: "Bio",
  primary_channel: "Main account",
  identity: "New account",
};

/** The person confirms the text they see, so a value they can't see all of is not offered. */
export const showsWhole = (value: string) => webText(value, Number.POSITIVE_INFINITY) === value.trim();

const inSentence = (field: ProfileField) => PROFILE_FIELD_LABELS[field].toLowerCase();

const AND_LIST = new Intl.ListFormat("en", { type: "conjunction" });

export function listFields(fields: readonly ProfileField[]): string {
  return AND_LIST.format(fields.map(inSentence));
}

/** What a new company does to the job title. `titlesThere` are those of current jobs at that company. */
export function describeTitleThere(titlesThere: readonly (string | null)[]): string {
  if (titlesThere.every((title) => title === null)) return "The contact gets the new company without a job title. ";
  // With several, the server picks the job.
  const [title] = titlesThere;
  return titlesThere.length === 1 && title ? `The contact keeps its job title at the new company: ${webText(title, 200)}. ` : "";
}

/** No answer came, so nobody knows whether the changes were stored. */
export const SAVE_UNKNOWN =
  "Signals did not get an answer, so the change may or may not be saved. Check the values above before you apply it again.";

const TYPE_TITLE = "If the title is right, type it in with Edit on the contact's page.";

/**
 * From an error answer of `POST .../runbook/[runbookId]/apply-deltas`. Each of them means that nothing
 * was written. The server's own sentences can hold ids, so the reason picks the words.
 */
export function describeSaveRefusal(body: unknown, chosen: readonly ProfileField[], suggestsCompany: boolean): string {
  const { details } = (body ?? {}) as {
    details?: { reason?: string; field?: ProfileField; employer?: string | null };
  };
  // Only a title for another job comes with an employer. It is null when the research was given none, but
  // also when the contact's job there is gone or has become private, so that can't be told as a fact.
  if (details?.reason === "contact_changed" && details.employer !== undefined) {
    const why = details.employer
      ? `The research was about the contact's job at ${webText(details.employer, 200)}. The contact's page shows another job now.`
      : "The suggested job title may belong to another job than the one the contact's page shows now.";
    return `${why} ${TYPE_TITLE} Nothing was changed.`;
  }
  if (details?.reason === "title_needs_company") {
    const next = suggestsCompany ? "Choose a suggested company too." : TYPE_TITLE;
    return `A job title is kept with the current company, and this contact has none. ${next} Nothing was changed.`;
  }
  const field = details?.field && Object.hasOwn(PROFILE_FIELD_LABELS, details.field) ? inSentence(details.field) : "value";
  return `${refusalReason(details?.reason, field, chosen)} Nothing was changed.`;
}

function refusalReason(reason: string | undefined, field: string, chosen: readonly ProfileField[]): string {
  switch (reason) {
    case "contact_not_found":
      return "This contact no longer exists.";
    case "contact_archived":
    case "contact_merged":
      return "This contact is archived or was merged into another one, so its profile can't be changed here.";
    case "runbook_not_found":
      return "This runbook no longer exists.";
    case "runbook_not_active":
      return "A newer runbook replaced this one. Check its suggestions instead.";
    case "runbook_private":
      return "This runbook has become private. Reload the page, then try again.";
    case "suggestion_mismatch":
      return `The runbook does not suggest this ${field}. Reload the page, then try again.`;
    case "contact_changed":
      return `The contact's ${field} is no longer the one the research compared with. Check the values above.`;
    case "identity_not_supported":
      return "An account can't be added from a suggestion. Add it to the contact yourself.";
    case "no_account_for_bio":
      return "A bio is kept on one of the contact's accounts, and this contact has none. Add an account first.";
    case "bio_from_inactive_account":
      return "The current bio comes from an inactive account, so it can't be replaced from a suggestion. Edit it yourself.";
    case "channel_not_an_account":
      return "The suggested main account does not match exactly one active account of this contact.";
    case "changes_conflict":
      return `The contact would not keep the new ${field} together with the other changes. Apply them one at a time.`;
    default:
      return chosen.includes("primary_channel")
        ? "Signals could not save this. It can happen when an organization also has the contact's old or new main account. Try the other changes without the main account."
        : "Signals could not save this. Try again.";
  }
}
