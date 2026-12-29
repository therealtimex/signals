/** Addresses of the page of a niche (#748) and of the lists behind its counts. The browser can load this file. */
export const nichePageHref = (nicheId: string) => `/dashboard/niches/${encodeURIComponent(nicheId)}`;

const list = (page: string) => (nicheId: string, filters: Record<string, string> = {}) =>
  `/dashboard/${page}?${new URLSearchParams({ niche: nicheId, ...filters })}`;
export const nicheContactsHref = list("contacts");
export const nicheCompaniesHref = list("organizations");
