import type { ExploreMapNode } from "@/lib/db/queries/explore-map";
import { exploreMapNodeRadius } from "@/components/explore/explore-map-utils";

/** From this zoom on, contacts are named on the map. */
export const CONTACT_NAME_SCALE = 2.5;
/** The first view stays below it on every screen, also with a small audience. */
export const FIRST_VIEW_MAX_SCALE = 2.4;
export const LABEL_FONT_PX = 12;
/** Longer names are cut on the map; the tooltip shows the whole name. */
export const LABEL_MAX_LETTERS = 24;

// Some older browsers don't have it. There, a long name may be cut inside an emoji.
const letters =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** Counts letters as a reader does, so that an emoji or an accent is never cut in two. */
export function shortLabel(name: string): string {
  if (name.length <= LABEL_MAX_LETTERS) return name;
  const all = letters
    ? Array.from(letters.segment(name), ({ segment }) => segment)
    : Array.from(name);
  if (all.length <= LABEL_MAX_LETTERS) return name;
  return `${all.slice(0, LABEL_MAX_LETTERS - 1).join("").trimEnd()}…`;
}

type PlacedNode = ExploreMapNode & { val: number; x?: number; y?: number };
type Box = { left: number; right: number; top: number; bottom: number };

/** x and y are the middle of the label, in map units. */
export type ExploreMapLabel<T> = { node: T; text: string; x: number; y: number };

const members = (node: ExploreMapNode) => (node.kind === "niche" ? node.memberCount : 0);
const overlap = (a: Box, b: Box) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/**
 * The owner always has a label, and so has a highlighted niche. The other niches have one where it
 * covers no other label, below the dot or else above it; the largest niches choose first.
 * With `nameContacts`, contacts are named too, unless the name would cover another label or a
 * highlighted niche leaves them out.
 */
export function placeExploreMapLabels<T extends PlacedNode>(
  nodes: T[],
  scale: number,
  highlighted: ReadonlySet<string> | null,
  nameContacts: boolean,
  textWidth: (text: string) => number,
): ExploreMapLabel<T>[] {
  const height = (LABEL_FONT_PX * 1.25) / scale;
  const taken: Box[] = [];
  const labels: ExploreMapLabel<T>[] = [];

  const place = (node: T, always: boolean) => {
    const x = node.x ?? 0;
    const offset = exploreMapNodeRadius(node.val) + height / 2;
    const text = shortLabel(node.label);
    const half = textWidth(text) / 2;
    const boxAt = (y: number): Box => ({
      left: x - half,
      right: x + half,
      top: y - height / 2,
      bottom: y + height / 2,
    });
    const below = (node.y ?? 0) + offset;
    const above = (node.y ?? 0) - offset;
    const free = (node.kind === "niche" || node.isOwner ? [below, above] : [below]).find(
      (y) => !taken.some((box) => overlap(box, boxAt(y))),
    );
    if (free === undefined && !always) return;
    const y = free ?? below;
    taken.push(boxAt(y));
    labels.push({ node, text, x, y });
  };

  // The owner first, then the niches, then the contacts: the first ones get the best places.
  const owners: T[] = [];
  const niches: T[] = [];
  const contacts: T[] = [];
  for (const node of nodes) {
    if (node.kind === "niche") niches.push(node);
    else if (node.isOwner) owners.push(node);
    else if (highlighted === null || highlighted.has(node.id)) contacts.push(node);
  }
  for (const node of owners) place(node, true);
  niches.sort((a, b) => members(b) - members(a));
  for (const node of niches) place(node, false);
  // Last, so that highlighting a niche without a label doesn't move the labels of the others.
  const lit = niches.find((node) => highlighted?.has(node.id));
  if (lit && !labels.some(({ node }) => node === lit)) place(lit, true);
  if (nameContacts) for (const node of contacts) place(node, false);
  return labels;
}
