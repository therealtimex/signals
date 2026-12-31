const DEFAULT_PAGE_SIZE = 25;

export function parsePaginationParams(params: {
  page?: string;
  pageSize?: string;
}): { page: number; pageSize: number } {
  const page = Math.max(1, parseInt(params.page ?? "1", 10) || 1);
  const pageSize = DEFAULT_PAGE_SIZE;
  return { page, pageSize };
}

/** A whole number of at least 1, also one written as "1e3" or "7 rows". SQLite takes none that is larger than 64 bits. */
const countOr = (value: string | null, usual: number) => {
  const number = Number(value);
  const count = Number.isNaN(number) ? parseInt(value!, 10) : Math.trunc(number);
  return count >= 1 ? Math.min(count, Number.MAX_SAFE_INTEGER) : usual;
};

/**
 * `page` and `pageSize` of an API route. One that is negative, zero or no number counts as left out (#934): SQLite
 * reads a negative size as "all rows". A large size stays, because somebody may read a whole list with it.
 */
export function readPageParams(params: URLSearchParams, usualSize = DEFAULT_PAGE_SIZE): { page: number; pageSize: number } {
  return { page: countOr(params.get("page"), 1), pageSize: countOr(params.get("pageSize"), usualSize) };
}

/**
 * Where a page begins, for a list that is paged in the database. SQLite takes only whole numbers of at most 64 bits
 * there, so a page that is farther past the end than that begins at the largest one that is exact in JavaScript, and
 * is empty, too. A page before the first one is the first one.
 */
export function pageOffset(page: number, pageSize: number): number {
  return Math.max(0, Math.min((page - 1) * pageSize, Number.MAX_SAFE_INTEGER));
}

/**
 * What a page of the dashboard shows of a list: the page that the address asks for, or the last one when the list is
 * shorter, for example because it has become shorter since the address was made (#864).
 */
export function pageOrLast<List extends { total: number }>(
  asked: number,
  pageSize: number,
  list: (page: number) => List,
): List & { page: number } {
  const found = list(asked);
  const last = Math.max(1, Math.ceil(found.total / pageSize));
  return asked > last ? { ...list(last), page: last } : { ...found, page: asked };
}

/** How many entries a list shows, under its heading: "3 of 25 companies" when a filter leaves some out, else "25 companies". */
export function formatListCount(
  total: number,
  unfilteredTotal: number,
  hasFilters: boolean,
  [one, many]: readonly [one: string, many: string],
): string {
  if (hasFilters && total !== unfilteredTotal) {
    return `${total.toLocaleString()} of ${unfilteredTotal.toLocaleString()} ${many}`;
  }
  return total === 1 ? `1 ${one}` : `${total.toLocaleString()} ${many}`;
}

export { DEFAULT_PAGE_SIZE };
