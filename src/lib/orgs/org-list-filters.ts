import type { OrgListPeopleFilter, OrgListSort, OrgListSource } from "@/lib/db/queries/orgs";

/** As many tags as one call of query_orgs takes in each of its two lists. */
export const ORG_LIST_TAGS_MAX = 20;
export const ORG_LIST_FILTER_KEYS = ["search", "people", "source", "tags", "excludeTags", "niche", "link", "missing"] as const;
/** How a company belongs to a niche: by itself, or because a member works there now. It can be both. */
export const ORG_NICHE_LINKS = ["member", "employer"] as const;
export const ORG_NICHE_LINK_LABELS = { member: "Only members", employer: "Only where a member works" } as const;

export const ORG_LIST_PEOPLE_LABELS = { any: "All companies", multiple: "2+ people", unlinked: "No linked people" } as const;
export const ORG_LIST_SOURCE_LABELS = { any: "Any source", import: "Imported", agent: "Agent-created" } as const;
export const ORG_LIST_SORT_LABELS = { updated: "Recently updated", people: "Most people", name: "Name (A–Z)" } as const;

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
export type OrgListFilterChip = { id: string; label: string; key: (typeof ORG_LIST_FILTER_KEYS)[number] | "sort" | "archived"; value: string; isInMenu?: boolean };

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

/** For the page: "any" is what its menu calls no niche. GET /api/orgs must not list everything for an ID that doesn't exist. */
export function parseOrgListAddress(params: OrgListParams): OrgListFilters {
  return parseOrgListFilters(first(params.niche) === "any" ? { ...params, niche: undefined } : params);
}

export function orgListHasFilters({ search, people, source, tags, excludeTags, nicheId, missing }: OrgListFilters): boolean {
  return Boolean(search || people || source || nicheId || missing || tags.length || excludeTags.length);
}

/**
 * What is set, apart from the search. `isInMenu`: a menu shows it in full, and it can be taken off there.
 * `nicheName` is undefined for a niche that the page doesn't show, `isNicheInMenu` tells whether the menu offers it.
 */
export function describeOrgListFilterChips(filters: OrgListFilters, nicheName?: string, isNicheInMenu = false): OrgListFilterChip[] {
  const { people, source, sort, tags, excludeTags, nicheId, link, missing, archived } = filters;
  const inMenu = (key: OrgListFilterChip["key"], value: string, label: string) => ({ id: key, label, key, value, isInMenu: true });
  return [
    ...(people ? [inMenu("people", people, ORG_LIST_PEOPLE_LABELS[people])] : []),
    ...(source ? [inMenu("source", source, `Source: ${ORG_LIST_SOURCE_LABELS[source]}`)] : []),
    ...tags.map((tag) => ({ id: `tags:${tag}`, label: `Tag: ${tag}`, key: "tags" as const, value: tag })),
    ...excludeTags.map((tag) => ({ id: `excludeTags:${tag}`, label: `Without tag: ${tag}`, key: "excludeTags" as const, value: tag })),
    ...(nicheId ? [{ id: "niche", label: `Niche: ${nicheName ?? "not found"}`, key: "niche" as const, value: nicheId, isInMenu: isNicheInMenu }] : []),
    ...(link ? [{ id: "link", label: ORG_NICHE_LINK_LABELS[link], key: "link" as const, value: link, isInMenu: Boolean(nicheName) }] : []),
    ...(missing ? [inMenu("missing", missing, "Missing: Domain")] : []),
    ...(sort ? [inMenu("sort", sort, `Sort: ${ORG_LIST_SORT_LABELS[sort]}`)] : []),
    ...(archived ? [inMenu("archived", "true", "With archived")] : []),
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
