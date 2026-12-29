import { applyCardAddresses } from "@/lib/db/queries/contact-channel-writes";
import { applyCardJobs, applyCardTitles, type CardJob } from "@/lib/db/queries/contact-employment-writes";
import type { CreationTag } from "@/lib/db/creation-sources";
import type { SyncResult } from "@/lib/platforms/adapter";

type Card = { company?: string | null; title?: string | null; email?: string | null; phone?: string | null };
type Collected = { label: string; jobs: CardJob[]; titles: string[]; emails: string[]; phones: string[] };

/**
 * Collects the jobs on the cards of one import or sync, and the main address and number of each. Somebody can have several
 * cards with a company each, so which job is the current one, and which address the main one, is decided once for a contact,
 * when all cards are placed (#852).
 */
export function createCardJobs(tag: CreationTag, workflowRunId?: string) {
  const byContact = new Map<string, Collected>();
  /** The contacts for which a card can be missing. */
  const partial = new Set<string>();
  let isAllPartial = false;
  let placed: string | undefined;

  return {
    /** The card that is written now is one of this contact. */
    place(contactId: string): void {
      placed = contactId;
    },

    /** A card isn't written. It can be one of these contacts; without a list, of the contact it was placed on, or of any. */
    miss(contactIds: string[] | undefined = placed ? [placed] : undefined): void {
      if (contactIds) for (const id of contactIds) partial.add(id);
      else isAllPartial = true;
      placed = undefined;
    },

    /** `label` is how an error names the card. */
    add(contactId: string, label: string, { company, title, email, phone }: Card): void {
      placed = undefined;
      const all = byContact.get(contactId) ?? { label, jobs: [], titles: [], emails: [], phones: [] };
      if (company?.trim() || title) all.label = label;
      if (company?.trim()) all.jobs.push({ company, title });
      // A title without a company is the one of the current job, when no other card has a title.
      else if (title) all.titles.push(title);
      if (email?.trim()) all.emails.push(email);
      if (phone?.trim()) all.phones.push(phone);
      byContact.set(contactId, all);
    },

    /** Write them. Without `isComplete`, there can be more cards than came. */
    write(result: SyncResult, isComplete = true): void {
      for (const [contactId, { label, jobs, titles, emails, phones }] of byContact) {
        const isMissed = isAllPartial || partial.has(contactId);
        try {
          if (!isMissed) {
            applyCardAddresses(contactId, "email", emails, tag);
            applyCardAddresses(contactId, "phone", phones, tag);
          }
          if (jobs.length > 0) applyCardJobs(contactId, jobs, tag, { tag, workflowRunId }, !isComplete || isMissed);
          if (titles.length > 0 && !jobs.some((job) => job.title)) applyCardTitles(contactId, titles, tag);
        } catch (err) {
          result.errors.push(`Failed to process ${label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
  };
}

export type CardJobs = ReturnType<typeof createCardJobs>;
