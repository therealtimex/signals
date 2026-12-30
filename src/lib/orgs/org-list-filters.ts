import type { OrgListPeopleFilter, OrgListSort, OrgListSource } from "@/lib/db/queries/orgs";

/** As many tags as one call of query_orgs takes in each of its two lists. */
export const ORG_LIST_TAGS_MAX = 20;
export const ORG_LIST_FILTER_KEYS = ["search", "people", "source", "tags", "excludeTags", "niche"] as const;

export type OrgListParams = Record<string, string | string[] | undefined>;
export type OrgListFilters = {
  search?: string;
  people?: OrgListPeopleFilter;
  source?: OrgListSource;
  sort?: OrgListSort;
  /** Companies carry every one of these tags. */
  tags: string[];
  /** Companies carry none of these tags. */
  excludeTags: string[];
  nicheId?: string;
};
export type OrgListFilterChip = { id: string; label: string; key: "tags" | "excludeTags" | "niche"; value: string };

const all = (value: OrgListParams[string]) => (value === undefined ? [] : [value].flat());
const first = (value: OrgListParams[string]) => all(value)[0] || undefined;
const oneOf = <T extends string>(values: readonly T[], value: string | undefined) => values.find((one) => one === value);
const tagList = (tags: string[]) => [...new Set(tags.filter((tag) => tag.trim() !== ""))].slice(0, ORG_LIST_TAGS_MAX);

/** The filters in an address of the Companies page. A value that the page doesn't offer counts as left out. */
export function parseOrgListFilters(params: OrgListParams): OrgListFilters {
  return {
    search: first(params.search),
    people: oneOf(["multiple", "unlinked"], first(params.people)),
    source: oneOf(["import", "agent"], first(params.source)),
    sort: oneOf(["people", "name"], first(params.sort)),
    // A tag stored with outer spaces is offered with them. `excludeTags` compares without them.
    tags: tagList(all(params.tags)),
    excludeTags: tagList(all(params.excludeTags).map((tag) => tag.trim())),
    nicheId: first(params.niche),
  };
}

export function orgListHasFilters({ search, people, source, tags, excludeTags, nicheId }: OrgListFilters): boolean {
  return Boolean(search || people || source || nicheId || tags.length || excludeTags.length);
}

/** The filters that no field shows in full. `nicheName` is undefined for a niche that the page doesn't show. */
export function describeOrgListFilterChips({ tags, excludeTags, nicheId }: OrgListFilters, nicheName?: string): OrgListFilterChip[] {
  return [
    ...tags.map((tag) => ({ id: `tags:${tag}`, label: `Tag: ${tag}`, key: "tags" as const, value: tag })),
    ...excludeTags.map((tag) => ({ id: `excludeTags:${tag}`, label: `Without tag: ${tag}`, key: "excludeTags" as const, value: tag })),
    ...(nicheId ? [{ id: "niche", label: `Niche: ${nicheName ?? "not found"}`, key: "niche" as const, value: nicheId }] : []),
  ];
}

/** The address with these values for one filter, from its first page. */
export function withOrgListFilter(current: string, key: string, values: string[]): string {
  const params = new URLSearchParams(current);
  params.delete(key);
  for (const value of values) if (value) params.append(key, value);
  params.delete("page");
  return `/dashboard/organizations?${params.toString()}`;
}

export function withoutOrgListFilters(current: string): string {
  const params = new URLSearchParams(current);
  for (const key of [...ORG_LIST_FILTER_KEYS, "page"]) params.delete(key);
  return `/dashboard/organizations?${params.toString()}`;
}
