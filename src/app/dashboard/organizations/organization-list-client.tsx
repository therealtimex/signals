"use client";

import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { Suspense, useCallback } from "react";
import { Archive, Building2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AddOrganizationDialog } from "@/components/add-organization-dialog";
import { ListSearchField, useListSearch } from "@/components/list-search-field";
import { ListToolbar } from "@/components/list-toolbar";
import { countListFilters } from "@/lib/list-chips";
import { cn } from "@/lib/utils";
import { LIST_ROW, ListCell } from "@/components/list-cell";
import { nichePageHref } from "@/lib/niches/niche-page";
import { TagFilterMenu } from "@/components/tag-filter-menu";
import { PaginationControls } from "@/components/pagination-controls";
import type { OrgListRow } from "@/lib/db/queries/orgs";
import { isOrgHidden } from "@/lib/orgs/archive-state";
import { orgInitials, peopleSummary } from "@/lib/orgs/org-list-display";
import {
  describeOrgListFilterChips,
  findTagClash,
  ORG_LIST_TAGS_MAX,
  ORG_LIST_PEOPLE_LABELS,
  ORG_LIST_SORT_LABELS,
  ORG_LIST_SOURCE_LABELS,
  ORG_NICHE_LINK_LABELS,
  ORG_NICHE_LINKS,
  orgListHasFilters,
  parseOrgListFilters,
  withOrgListFilter,
  withoutOrgListFilters,
  type OrgListFilterChip,
  type OrgListFilters,
} from "@/lib/orgs/org-list-filters";

function formatUpdatedAt(updatedAt: number): string {
  const date = new Date(updatedAt * 1000);
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${month[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

interface OrganizationListClientProps {
  orgs: OrgListRow[];
  total: number;
  page: number;
  pageSize: number;
  filters: OrgListFilters;
  /** The name of the chosen niche, unless the page doesn't show it. */
  nicheName?: string;
  /** There are companies, but all are archived and none is listed. */
  isAllArchived?: boolean;
  tagOptions: string[];
  nicheOptions: { id: string; name: string }[];
}

export function OrganizationListClient(props: OrganizationListClientProps) {
  return (
    <Suspense fallback={<div className="animate-pulse h-64 rounded-lg bg-muted" />}>
      <OrganizationListInner {...props} />
    </Suspense>
  );
}

/** The fields for a niche, for how a company belongs to it, and for a missing domain, and the way to the niche's page. */
function NicheAndDomainFields({ filters, nicheName, nicheOptions, onChange }: Pick<OrganizationListClientProps, "filters" | "nicheName" | "nicheOptions"> & {
  onChange: (key: string, value: string) => void;
}) {
  return (
    <>
      {nicheOptions.length > 0 ? (
        <Select
          // Empty for a niche that isn't offered: the field then says "Another niche".
          value={filters.nicheId ? (nicheOptions.find(({ id }) => id === filters.nicheId)?.id ?? "") : "any"}
          onValueChange={(value) => onChange("niche", value === "any" ? "" : value)}
        >
          <SelectTrigger className="w-44" aria-label="Niche"><SelectValue placeholder="Another niche" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="any">Any niche</SelectItem>
            {nicheOptions.map(({ id, name }) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
          </SelectContent>
        </Select>
      ) : null}

      {filters.nicheId && nicheName ? (
        <Select value={filters.link ?? "any"} onValueChange={(value) => onChange("link", value === "any" ? "" : value)}>
          <SelectTrigger className="w-64" aria-label="Link to the niche"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="any">Members and employers</SelectItem>
            {ORG_NICHE_LINKS.map((link) => <SelectItem key={link} value={link}>{ORG_NICHE_LINK_LABELS[link]}</SelectItem>)}
          </SelectContent>
        </Select>
      ) : null}

      {filters.nicheId && nicheName ? (
        <Button asChild variant="outline"><Link href={nichePageHref(filters.nicheId)} prefetch={false}>About this niche</Link></Button>
      ) : null}

      <Select value={filters.missing ?? "any"} onValueChange={(value) => onChange("missing", value === "any" ? "" : value)}>
        <SelectTrigger className="w-44" aria-label="Domain"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="any">Any domain</SelectItem>
          <SelectItem value="domain">Missing: Domain</SelectItem>
        </SelectContent>
      </Select>
    </>
  );
}

function OrganizationListInner({
  orgs,
  total,
  page,
  pageSize,
  filters,
  nicheName,
  isAllArchived = false,
  tagOptions,
  nicheOptions,
}: OrganizationListClientProps) {
  const searchParams = useSearchParams();
  const search = useListSearch("/dashboard/organizations");
  const updateParams = (key: string, ...values: string[]) => search.go((current) => withOrgListFilter(current, key, values));
  const clearFilters = () => search.go(withoutOrgListFilters);
  // The menus show the tags that were asked for last, also before the page does. So Clear and the limit count them all.
  const lastAsked = new URLSearchParams(search.address);
  const { tags, excludeTags } = parseOrgListFilters({ tags: lastAsked.getAll("tags"), excludeTags: lastAsked.getAll("excludeTags") });

  /** Only what differs, because the page may still show the tags before the last change. */
  function changeTags(key: "tags" | "excludeTags", added: string[], removed: string[]) {
    const gone = new Set(removed);
    search.go((current) => {
      const now = parseOrgListFilters({ [key]: new URLSearchParams(current).getAll(key) })[key];
      return withOrgListFilter(current, key, [...new Set([...now.filter((tag) => !gone.has(tag)), ...added])]);
    });
  }

  function removeChip({ key, value }: OrgListFilterChip) {
    if (key === "tags" || key === "excludeTags") changeTags(key, [], [value]);
    else updateParams(key);
  }

  const createPageUrl = useCallback(
    (nextPage: number) => {
      const params = new URLSearchParams(searchParams.toString());
      if (nextPage > 1) {
        params.set("page", String(nextPage));
      } else {
        params.delete("page");
      }
      return `/dashboard/organizations?${params.toString()}`;
    },
    [searchParams],
  );

  const clash = findTagClash(filters.tags, filters.excludeTags);

  if (orgs.length === 0 && !orgListHasFilters(filters) && !isAllArchived) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Building2 className="h-5 w-5" />
            No companies yet
          </CardTitle>
          <CardDescription>
            Add a company to connect people, relationships, and signals.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <AddOrganizationDialog />
        </CardContent>
      </Card>
    );
  }

  const chips = describeOrgListFilterChips(filters, nicheName, nicheOptions.some(({ id }) => id === filters.nicheId));

  return (
    <div className="space-y-4">
      <ListToolbar
        search={<ListSearchField search={search} label="Search companies" placeholder="Search companies..." className="flex-1 min-w-[16rem]" />}
        add={<AddOrganizationDialog />}
        chips={chips}
        onRemove={removeChip}
      >
        <Select
          value={filters.people ?? "any"}
          onValueChange={(value) => updateParams("people", value === "any" ? "" : value)}
        >
          <SelectTrigger className="w-44" aria-label="People"><SelectValue placeholder="All companies" /></SelectTrigger>
          <SelectContent>
            {Object.entries(ORG_LIST_PEOPLE_LABELS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
          </SelectContent>
        </Select>

        <Select
          value={filters.source ?? "any"}
          onValueChange={(value) => updateParams("source", value === "any" ? "" : value)}
        >
          <SelectTrigger className="w-40" aria-label="Source"><SelectValue placeholder="Any source" /></SelectTrigger>
          <SelectContent>
            {Object.entries(ORG_LIST_SOURCE_LABELS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
          </SelectContent>
        </Select>

        <TagFilterMenu
          label="Tags"
          options={tagOptions}
          selected={tags}
          opposite={excludeTags}
          max={ORG_LIST_TAGS_MAX}
          onApply={(added, removed) => changeTags("tags", added, removed)}
        />
        <TagFilterMenu
          label="Without tags"
          options={tagOptions}
          selected={excludeTags}
          opposite={tags}
          max={ORG_LIST_TAGS_MAX}
          onApply={(added, removed) => changeTags("excludeTags", added, removed)}
        />

        <NicheAndDomainFields filters={filters} nicheName={nicheName} nicheOptions={nicheOptions} onChange={updateParams} />

        <Select
          value={filters.sort ?? "updated"}
          onValueChange={(value) => updateParams("sort", value === "updated" ? "" : value)}
        >
          <SelectTrigger className="w-44" aria-label="Sort by"><SelectValue placeholder="Recently updated" /></SelectTrigger>
          <SelectContent>
            {Object.entries(ORG_LIST_SORT_LABELS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
          </SelectContent>
        </Select>

        <Button
          variant={filters.archived ? "secondary" : "outline"}
          size="sm"
          onClick={() => updateParams("archived", filters.archived ? "" : "true")}
          className="gap-1.5"
        >
          <Archive className="h-3.5 w-3.5" />
          {filters.archived ? "Hide archived" : "Show archived"}
        </Button>

        {countListFilters(chips) > 0 ? (
          <Button variant="ghost" size="sm" onClick={clearFilters} className="gap-1.5">
            <X className="h-3.5 w-3.5" />
            Clear filters
          </Button>
        ) : null}
      </ListToolbar>

      {orgs.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 pt-6">
            <p className="text-sm text-muted-foreground text-center">
              {isAllArchived ? "All companies are archived." : `No companies match your filters. ${clash ? clash.name + clash.text : ""}`.trim()}
            </p>
            {orgListHasFilters(filters) ? <Button variant="outline" size="sm" onClick={() => { clearFilters(); search.focusBox(); }}>{countListFilters(chips) > 0 ? "Clear filters" : "Clear search"}</Button> : null}
          </CardContent>
        </Card>
      ) : (
        <div className="rounded-md border">
          <Table className="max-lg:block">
            <TableHeader className="max-lg:hidden">
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead className="w-40">Domain</TableHead>
                <TableHead className="w-28 text-right">People</TableHead>
                <TableHead className="w-36">Updated</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="max-lg:block">
              {orgs.map((org) => (
                <TableRow key={org.id} className={cn(LIST_ROW, "max-lg:grid-cols-[minmax(0,1fr)_auto]", isOrgHidden(org.metadata) && "opacity-60")}>
                  <TableCell className="max-lg:col-span-2 max-lg:min-w-0 max-lg:py-0.5 max-lg:whitespace-normal">
                    <div className="flex items-center gap-3">
                      <Avatar className="size-9 shrink-0">
                        <AvatarFallback>{orgInitials(org.name)}</AvatarFallback>
                      </Avatar>
                      <div className="min-w-0">
                        <Link
                          href={`/dashboard/organizations/${org.id}`}
                          className="font-medium break-words hover:underline"
                        >
                          {org.name}
                        </Link>
                        {isOrgHidden(org.metadata) ? (
                          <Badge variant="outline" className="ml-2 gap-1 px-1.5 py-0 text-[10px]">
                            <Archive className="h-2.5 w-2.5" />
                            Archived
                          </Badge>
                        ) : null}
                        <p className="text-sm text-muted-foreground truncate">
                          {peopleSummary(org.contactCount, org.linkedContactNames)}
                        </p>
                      </div>
                    </div>
                  </TableCell>
                  <ListCell label="Domain" className="text-muted-foreground max-lg:truncate max-lg:pl-14">
                    {org.domain ?? "—"}
                  </ListCell>
                  {/* Without columns, the line under the name says it. */}
                  <TableCell className="text-right tabular-nums max-lg:hidden">{org.contactCount}</TableCell>
                  <ListCell label="Updated" className="text-muted-foreground">
                    {formatUpdatedAt(org.updatedAt)}
                  </ListCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <PaginationControls
        page={page}
        pageSize={pageSize}
        total={total}
        createPageUrl={createPageUrl}
      />
    </div>
  );
}
