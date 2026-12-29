import { listNicheChoices } from "@/lib/db/queries/niches";
import { listOrgsWithContactCounts, listOrgTags } from "@/lib/db/queries/orgs";
import { readNicheCompanies, readShownNiche } from "@/lib/niches/niche-report";
import { parseOrgListFilters, type OrgListParams } from "@/lib/orgs/org-list-filters";
import { parsePaginationParams } from "@/lib/pagination";
import { OrganizationListClient } from "./organization-list-client";

export default async function OrganizationsPage({
  searchParams,
}: {
  searchParams: Promise<OrgListParams>;
}) {
  const params = await searchParams;
  const { page: asked, pageSize } = parsePaginationParams({ page: [params.page].flat()[0] });
  const filters = parseOrgListFilters(params);
  const { nicheId, tags, excludeTags, ...others } = filters;
  // The same companies as query_orgs lists for a niche. A private niche has none here, like an unknown one.
  const ids = nicheId ? [...(await readNicheCompanies({ nicheId })).keys()] : undefined;

  const list = (page: number) => ({ page, ...listOrgsWithContactCounts({
    ...others,
    page,
    pageSize,
    ...(tags.length ? { tags } : {}),
    ...(excludeTags.length ? { excludeTags } : {}),
    ...(ids ? { ids } : {}),
  }) });
  const found = list(asked);
  // The list can have become shorter since the address was made: then its last page is shown.
  const last = Math.max(1, Math.ceil(found.total / pageSize));
  const { page, data, total } = asked > last ? list(last) : found;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-heading-1">Companies</h1>
        <p className="text-muted-foreground mt-1">
          Browse companies, funds, and teams linked to your people.
        </p>
      </div>
      <OrganizationListClient
        orgs={data}
        total={total}
        page={page}
        pageSize={pageSize}
        filters={filters}
        nicheName={nicheId ? readShownNiche({ nicheId })?.name : undefined}
        tagOptions={listOrgTags()}
        nicheOptions={listNicheChoices()}
      />
    </div>
  );
}
