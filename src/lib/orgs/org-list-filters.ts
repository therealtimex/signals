import type { OrgListPeopleFilter, OrgListSort, OrgListSource } from "@/lib/db/queries/orgs";

/** As many tags as one call of query_orgs takes in each of its two lists. */
export const ORG_LIST_TAGS_MAX = 20;
export const ORG_LIST_FILTER_KEYS = ["search", "people", "source", "tags", "excludeTags", "niche", "link", "missing"] as const;
/** How a company belongs to a niche: by itself, or because a member works there now. It can be both. */
export const ORG_NICHE_LINKS = ["member", "employer"] as const;
export const ORG_NICHE_LINK_LABELS = { member: "Only members", employer: "Only where a member works" } as const;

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
  /** Only with a niche. */
  link?: (typeof ORG_NICHE_LINKS)[number];
  missing?: "domain";
  /** Also lists the companies that somebody archived. It isn't a filter: "Clear filters" leaves it. */
  archived?: boolean;
};
export type OrgListFilterChip = { id: string; label: string; key: "tags" | "excludeTags" | "niche" | "link" | "missing"; value: string };

const all = (value: OrgListParams[string]) => (value === undefined ? [] : [value].flat());
const first = (value: OrgListParams[string]) => all(value)[0] || undefined;
const oneOf = <T extends string>(values: readonly T[], value: string | undefined) => values.find((one) => one === value);
const tagList = (value: OrgListParams[string]) => [...new Set(all(value).flatMap((tag) => tag.trim() || []))].slice(0, ORG_LIST_TAGS_MAX);

/** The filters in an address of the Companies page. A value that the page doesn't offer counts as left out. */
export function parseOrgListFilters(params: OrgListParams): OrgListFilters {
  return {
    search: first(params.search)?.trim() || undefined,
    people: oneOf(["multiple", "unlinked"], first(params.people)),
    source: oneOf(["import", "agent"], first(params.source)),
    sort: oneOf(["people", "name"], first(params.sort)),
    tags: tagList(params.tags),
    excludeTags: tagList(params.excludeTags),
    nicheId: first(params.niche),
    link: first(params.niche) ? oneOf(ORG_NICHE_LINKS, first(params.link)) : undefined,
    missing: oneOf(["domain"], first(params.missing)),
    archived: first(params.archived) === "true",
  };
}

export function orgListHasFilters({ search, people, source, tags, excludeTags, nicheId, missing }: OrgListFilters): boolean {
  return Boolean(search || people || source || nicheId || missing || tags.length || excludeTags.length);
}

/** The filters that no field shows in full. `nicheName` is undefined for a niche that the page doesn't show. */
export function describeOrgListFilterChips({ tags, excludeTags, nicheId, link, missing }: OrgListFilters, nicheName?: string): OrgListFilterChip[] {
  return [
    ...tags.map((tag) => ({ id: `tags:${tag}`, label: `Tag: ${tag}`, key: "tags" as const, value: tag })),
    ...excludeTags.map((tag) => ({ id: `excludeTags:${tag}`, label: `Without tag: ${tag}`, key: "excludeTags" as const, value: tag })),
    ...(nicheId ? [{ id: "niche", label: `Niche: ${nicheName ?? "not found"}`, key: "niche" as const, value: nicheId }] : []),
    ...(link ? [{ id: "link", label: ORG_NICHE_LINK_LABELS[link], key: "link" as const, value: link }] : []),
    ...(missing ? [{ id: "missing", label: "Missing: Domain", key: "missing" as const, value: missing }] : []),
  ];
}

/** Says why nothing matches when a tag is asked for and left out at once. */
export function findTagClash(tags: string[], others: string[]): { name: string; text: string } | undefined {
  const other = new Set(others);
  const [first, ...more] = tags.filter((tag) => other.has(tag));
  if (first === undefined) return undefined;
  return { name: `“${first}”`, text: `${more.length ? ` and ${more.length} more are` : " is"} in both Tags and Without tags, so no company matches.` };
}

/** The query of the address with these values for one filter, from its first page. */
export function withOrgListFilter(current: string, key: string, values: string[]): string {
  const params = new URLSearchParams(current);
  params.delete(key);
  for (const value of values) if (value) params.append(key, value);
  if (!params.get("niche")) params.delete("link");
  params.delete("page");
  return params.toString();
}

export function withoutOrgListFilters(current: string): string {
  const params = new URLSearchParams(current);
  for (const key of [...ORG_LIST_FILTER_KEYS, "page"]) params.delete(key);
  return params.toString();
}
