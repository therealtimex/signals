import { applyCardAddresses } from "@/lib/db/queries/contact-channel-writes";
import { applyCardJobs, applyCardTitles, type CardJob } from "@/lib/db/queries/contact-employment-writes";
import type { CreationTag } from "@/lib/db/creation-sources";
import { prepareCardCheck } from "@/lib/orgs/rejected-links";
import type { SyncResult } from "@/lib/platforms/adapter";

type Card = { company?: string | null; title?: string | null; earlier?: CardJob["earlier"]; email?: string | null; phone?: string | null };
type Collected = { label: string; jobs: CardJob[]; titles: string[]; departments: string[]; emails: string[]; phones: string[] };

/**
 * Collects the jobs on the cards of one import or sync, and the main address and number of each. Somebody can have several
 * cards with a company each, so which job is the current one, and which address the main one, is decided once for a contact,
 * when all cards are placed (#852).
 */
export function createCardJobs(tag: CreationTag, workflowRunId?: string) {
  const byContact = new Map<string, Collected>();
  /** The contacts for which a card can be missing, and those of them for which a card with a job can be. */
  const missingCards = new Set<string>();
  const missingJobs = new Set<string>();
  let isAllPartial = false;
  let placed: string | undefined;

  return {
    /** The card that is written now is one of this contact. */
    place(contactId: string): void {
      placed = contactId;
    },

    /**
     * A card isn't written. It can be one of these contacts; without a list, of the contact it was placed on, or of any. A
     * card without a job says nothing about the current one, but it can have the main address.
     */
    miss(contactIds: string[] | undefined = placed ? [placed] : undefined, hasJob = true): void {
      for (const id of contactIds ?? []) {
        missingCards.add(id);
        if (hasJob) missingJobs.add(id);
      }
      if (!contactIds) isAllPartial = true;
      placed = undefined;
    },

    /** `label` is how an error names the card. */
    add(contactId: string, label: string, { company, title, earlier, email, phone }: Card): void {
      placed = undefined;
      const all = byContact.get(contactId) ?? { label, jobs: [], titles: [], departments: [], emails: [], phones: [] };
      if (company?.trim() || title) all.label = label;
      if (company?.trim()) all.jobs.push({ company, title, earlier });
      // A title without a company is the one of the current job, when no other card has a title.
      else if (title) {
        all.titles.push(title);
        if (earlier?.title) all.departments.push(earlier.title);
      }
      if (email?.trim()) all.emails.push(email);
      if (phone?.trim()) all.phones.push(phone);
      byContact.set(contactId, all);
    },

    /**
     * Write them. `rest` says that there can be more cards than came: the others weren't asked for, or a page of them failed.
     * An account with more cards than a sync reads never has them all, so there the main address and number still follow.
     */
    write(result: SyncResult, rest?: "unread" | "failed"): void {
      const leaveOut = prepareCardCheck();
      for (const [contactId, { label, jobs, titles, departments, emails, phones }] of byContact) {
        const isPartial = rest !== undefined || isAllPartial;
        try {
          if (rest !== "failed" && !isAllPartial && !missingCards.has(contactId)) {
            applyCardAddresses(contactId, "email", emails, tag);
            applyCardAddresses(contactId, "phone", phones, tag);
          }
          const { cards, left } = leaveOut(contactId, jobs);
          if (left > 0) result.rejectedCompanies = (result.rejectedCompanies ?? 0) + left;
          if (cards.length > 0) applyCardJobs(contactId, cards, tag, { tag, workflowRunId }, isPartial || missingJobs.has(contactId));
          // Beside a company that was left out, the title can be the one of the job there.
          if (titles.length > 0 && cards.length === jobs.length && !jobs.some((job) => job.title)) applyCardTitles(contactId, titles, tag, departments);
        } catch (err) {
          result.errors.push(`Failed to process ${label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
  };
}

export type CardJobs = ReturnType<typeof createCardJobs>;
