import { listNicheChoices } from "@/lib/db/queries/niches";
import { listOrgs, listOrgsWithContactCounts, listOrgTags } from "@/lib/db/queries/orgs";
import { readNicheCompanies, readShownNiche } from "@/lib/niches/niche-report";
import { orgListHasFilters, parseOrgListFilters, type OrgListParams } from "@/lib/orgs/org-list-filters";
import { formatListCount, pageOrLast, parsePaginationParams } from "@/lib/pagination";
import { OrganizationListClient } from "./organization-list-client";

export default async function OrganizationsPage({
  searchParams,
}: {
  searchParams: Promise<OrgListParams>;
}) {
  const params = await searchParams;
  const { page: asked, pageSize } = parsePaginationParams({ page: [params.page].flat()[0] });
  const filters = parseOrgListFilters(params);
  const { nicheId, link, tags, excludeTags, missing, archived: includeArchived, ...others } = filters;
  // The same companies as query_orgs lists for a niche. A private niche has none here, like an unknown one.
  const ids = nicheId ? [...(await readNicheCompanies({ nicheId }, includeArchived))].flatMap(([id, links]) => (link && !links.includes(link) ? [] : [id])) : undefined;

  const { page, data, total } = pageOrLast(asked, pageSize, (page) => listOrgsWithContactCounts({
    ...others,
    includeArchived,
    page,
    pageSize,
    ...(tags.length ? { tags } : {}),
    ...(excludeTags.length ? { excludeTags } : {}),
    ...(ids ? { ids } : {}),
    ...(missing ? { missing: [missing] } : {}),
  }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-heading-1">Companies</h1>
        <p className="text-muted-foreground mt-1">
          {formatListCount(total, listOrgs({ includeArchived, pageSize: 1 }).total, orgListHasFilters(filters), ["company", "companies"])}
        </p>
      </div>
      <OrganizationListClient
        orgs={data}
        total={total}
        page={page}
        pageSize={pageSize}
        filters={filters}
        nicheName={nicheId ? readShownNiche({ nicheId })?.name : undefined}
        isAllArchived={total === 0 && !orgListHasFilters(filters) && listOrgs({ includeArchived: true, pageSize: 1 }).total > 0}
        tagOptions={listOrgTags(includeArchived)}
        nicheOptions={listNicheChoices()}
      />
    </div>
  );
}
