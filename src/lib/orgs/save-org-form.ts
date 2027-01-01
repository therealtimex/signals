import { getOrgById, getOrgDTO, updateOrg, type OrgUpdateInput, type OrgWriteProvenance } from "@/lib/db/queries/orgs";
import { mergedIntoOrgId, resolveSurvivingOrgId } from "@/lib/orgs/tombstone";
import { OrgValidationError } from "@/lib/orgs/errors";
import { MAX_TAGS, type OrgOpenedWith } from "@/lib/orgs/schemas";
import type { Org } from "@/lib/db/types";

export type OrgFormConflict =
  /** Only the fields in question, as they are stored now, and the owner's name when that is one of them. */
  | { stored: Partial<OrgUpdateInput>; ownerName?: string }
  | { keptOrg?: { id: string; name: string } };

/** Why the form for a company wasn't saved. Thrown inside the transaction, so nothing of it is stored. */
export class OrgFormConflictError extends Error {
  constructor(
    message: string,
    readonly code: "CHANGED_MEANWHILE" | "MERGED_MEANWHILE",
    readonly details: OrgFormConflict,
  ) {
    super(message);
    this.name = "OrgFormConflictError";
  }
}

/**
 * The stored tags with what the person added and took out. A tag that every version of the known list has, but not the stored one, was
 * taken out elsewhere. One that only some have was added or taken out by a save of this form that got no answer.
 */
function applyTags(stored: string[], versions: string[][], typed: string[]): string[] {
  const now = new Set(stored);
  const wanted = new Set(typed);
  const lists = versions.map((tags) => new Set(tags));
  const left = typed.filter((tag) => now.has(tag) || !lists.every((tags) => tags.has(tag)));
  return [...left, ...stored.filter((tag) => !wanted.has(tag) && !lists.some((tags) => tags.has(tag)))];
}

/** Nobody sees the difference between two line ends, or between an empty text and none. */
const toComparable = (value: string | null) => value?.replace(/\r\n?/g, "\n").trim() || null;
const isSameText = (a: string | null, b: string | null) => toComparable(a) === toComparable(b);

/** The company that is left after one merge or several in a row, if it can be found. */
export function findKeptOrg(id: string): { id: string; name: string } | undefined {
  const keptId = resolveSurvivingOrgId(id);
  const kept = keptId === id ? undefined : getOrgById(keptId);
  return kept && { id: kept.id, name: kept.name };
}

/**
 * Saves the form for a company (#938). When another value is stored for a field than the form knew, and this save would replace it,
 * nothing is saved. Tags are added and taken out one by one. Call it in a transaction.
 */
export function saveOrgForm(
  id: string,
  patch: OrgUpdateInput,
  openedWith: OrgOpenedWith,
  provenance: OrgWriteProvenance,
): Org | undefined {
  const stored = getOrgDTO(id);
  if (!stored) return undefined;
  if (mergedIntoOrgId(stored.metadata)) {
    const keptOrg = findKeptOrg(id);
    throw new OrgFormConflictError(
      `This company was merged into ${keptOrg?.name ?? "another one"}. Nothing was saved.`,
      "MERGED_MEANWHILE",
      { keptOrg },
    );
  }
  const { tags: knownTags, ...knownTexts } = openedWith;
  const tags = patch.tags && knownTags ? applyTags(stored.tags, knownTags, patch.tags) : patch.tags;
  // Two forms can add up to more than that, and then tags can still be taken out.
  const before = new Set(stored.tags);
  if (patch.tags && knownTags && patch.tags.length > MAX_TAGS && tags!.length > MAX_TAGS && tags!.some((tag) => !before.has(tag))) {
    throw new OrgValidationError(`Tags can be added up to ${MAX_TAGS}, and this form has ${patch.tags.length}. Nothing was saved.`, { field: "tags" });
  }
  updateOrg(id, { ...patch, tags }, provenance);

  const saved = getOrgById(id)!;
  const fields = (Object.keys(knownTexts) as (keyof typeof knownTexts)[]).filter(
    (field) => !isSameText(stored[field], saved[field]) && !knownTexts[field]!.some((known) => isSameText(known, stored[field])),
  );
  if (fields.length > 0) {
    throw new OrgFormConflictError(
      "Another value is stored now for a field in this form. Nothing was saved.",
      "CHANGED_MEANWHILE",
      {
        stored: Object.fromEntries(fields.map((field) => [field, stored[field]])),
        ...(fields.includes("ownerContactId") ? { ownerName: stored.owner?.name } : {}),
      },
    );
  }
  return saved;
}
