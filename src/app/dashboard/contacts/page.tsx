import { Suspense } from "react";
import { listContacts } from "@/lib/db/queries/contacts";
import {
  listContactProvenanceTemplates,
  listContactProvenanceWorkflowRuns,
} from "@/lib/db/queries/contact-list-provenance";
import { listNicheChoices } from "@/lib/db/queries/niches";
import { readShownNiche } from "@/lib/niches/niche-report";
import { pageOrLast, parsePaginationParams } from "@/lib/pagination";
import {
  enrichmentTierToScoreRange,
  parseContactListSort,
} from "@/lib/contacts/list-filters";
import {
  contactListHasUserFilters,
  formatContactListCountLabel,
  parseContactListFilterState,
} from "@/lib/contacts/list-filter-state";
import { ContactListClient } from "./contact-list-client";
import type { CreatedSource } from "@/lib/db/creation-sources";
import { CreatedSourceDetailFilterError } from "@/lib/db/creation-sources";
import { notFound } from "next/navigation";

export default async function ContactsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // An address can name a filter twice: the first one counts.
  const params = Object.fromEntries(Object.entries(await searchParams).map(([key, value]) => [key, [value].flat()[0]]));
  const filters = parseContactListFilterState(params);
  const { page: asked, pageSize } = parsePaginationParams(params);
  const includeArchived = filters.archived === true;
  const { sort, order } = parseContactListSort(filters.sort, filters.order);
  const tierRange = filters.enrichmentTier
    ? enrichmentTierToScoreRange(filters.enrichmentTier)
    : null;

  let page;
  let data;
  let total;
  try {
    const result = pageOrLast(asked, pageSize, (page) => listContacts({
      search: filters.search,
      funnelStage: filters.funnelStage,
      platform: filters.platform,
      relationshipGoal: filters.relationshipGoal,
      relationshipGoalStatus: filters.relationshipGoalStatus,
      page,
      pageSize,
      includeArchived,
      sort,
      order,
      createdWorkflowRunId: filters.createdWorkflowRunId,
      createdSourceDetail: filters.createdSourceDetail,
      createdTemplateId: filters.createdTemplateId,
      hasRelationshipGoal: filters.hasRelationshipGoal,
      // Private niches and memberships stay out, as on the Companies page. Private addresses and jobs count: this is the user's own screen.
      nicheId: filters.niche,
      sharedNicheOnly: true,
      ...(filters.missing ? { missing: [filters.missing] } : {}),
      fitTier: filters.fitTier,
      ...(filters.createdSource ? { createdSource: filters.createdSource as CreatedSource } : {}),
      ...(filters.minEnrichmentScore && !tierRange
        ? { minEnrichmentScore: parseInt(filters.minEnrichmentScore, 10) }
        : {}),
      ...(filters.maxEnrichmentScore && !tierRange
        ? { maxEnrichmentScore: parseInt(filters.maxEnrichmentScore, 10) }
        : {}),
      ...(tierRange?.minEnrichmentScore !== undefined
        ? { minEnrichmentScore: tierRange.minEnrichmentScore }
        : {}),
      ...(tierRange?.maxEnrichmentScore !== undefined
        ? { maxEnrichmentScore: tierRange.maxEnrichmentScore }
        : {}),
    }));
    page = result.page;
    data = result.data;
    total = result.total;
  } catch (error) {
    if (error instanceof CreatedSourceDetailFilterError) {
      notFound();
    }
    throw error;
  }

  const provenanceTemplates = listContactProvenanceTemplates();
  const provenanceWorkflowRuns = listContactProvenanceWorkflowRuns();
  const unfilteredTotal = listContacts({ includeArchived, pageSize: 1 }).total;
  const hasUserFilters = contactListHasUserFilters(filters);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-heading-1">Contacts</h1>
        <p className="text-muted-foreground mt-1">
          {formatContactListCountLabel(total, unfilteredTotal, hasUserFilters)}
        </p>
      </div>
      <Suspense>
        <ContactListClient
          contacts={data}
          total={total}
          page={page}
          pageSize={pageSize}
          filters={filters}
          nicheName={filters.niche ? readShownNiche({ nicheId: filters.niche })?.name : undefined}
          nicheOptions={listNicheChoices()}
          provenanceTemplates={provenanceTemplates}
          provenanceWorkflowRuns={provenanceWorkflowRuns}
        />
      </Suspense>
    </div>
  );
}
