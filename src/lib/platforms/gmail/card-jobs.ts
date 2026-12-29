import { applyCardJobs, applyLegacyCompanyTitle, type CardJob } from "@/lib/db/queries/contact-employment-writes";
import { normalizeEmploymentTitle } from "@/lib/db/employment-fold";
import { listContactEmployments } from "@/lib/db/queries/contact-employments";
import type { CreationTag } from "@/lib/db/creation-sources";
import type { SyncResult } from "@/lib/platforms/adapter";

/**
 * Collects the jobs on the cards of one import or sync. Somebody can have several cards with a company each, so which
 * job is the current one is decided once for a contact, when all cards are placed (#852).
 */
export function createCardJobs(tag: CreationTag, workflowRunId?: string) {
  const byContact = new Map<string, { label: string; jobs: CardJob[]; titles: string[] }>();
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
    add(contactId: string, label: string, { company, title }: { company?: string | null; title?: string | null }): void {
      placed = undefined;
      if (!company?.trim() && !title) return;
      const { jobs, titles } = byContact.get(contactId) ?? { jobs: [], titles: [] };
      if (company?.trim()) byContact.set(contactId, { label, titles, jobs: [...jobs, { company, title }] });
      // A title without a company is the one of the current job, when no other card has a title.
      else if (title) byContact.set(contactId, { label, jobs, titles: [...titles, title] });
    },

    /** Write them. Without `isComplete`, there can be more cards than came. */
    write(result: SyncResult, isComplete = true): void {
      for (const [contactId, { label, jobs, titles }] of byContact) {
        const isPartial = !isComplete || isAllPartial || partial.has(contactId);
        try {
          if (jobs.length > 0) applyCardJobs(contactId, jobs, tag, { tag, workflowRunId }, isPartial);
          if (titles.length === 0 || jobs.some((job) => job.title)) continue;
          const names = new Set(titles.map(normalizeEmploymentTitle));
          if (listContactEmployments(contactId).some((job) => job.isCurrent && names.has(normalizeEmploymentTitle(job.title)))) continue;
          applyLegacyCompanyTitle(contactId, { title: titles.at(-1) }, tag);
        } catch (err) {
          result.errors.push(`Failed to process ${label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
  };
}

export type CardJobs = ReturnType<typeof createCardJobs>;
