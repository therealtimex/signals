/**
 * How a company belongs to a niche (#748). `member`: it has a membership of its own. `employer`: a
 * member of the niche has a current job there.
 */
export const NICHE_LINKS = ["member", "employer"] as const;
export type NicheLink = (typeof NICHE_LINKS)[number];
