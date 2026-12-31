/** `isInMenu`: a menu shows the same, so the chip is only there while the menus are hidden. */
export type ListChip = { id: string; label: string; isInMenu?: boolean };

/** How many filters are set. The sorting and the archived rows have a chip, too, but are no filters. */
export function countListFilters(chips: ListChip[]): number {
  return chips.filter(({ id }) => id !== "sort" && id !== "archived").length;
}
