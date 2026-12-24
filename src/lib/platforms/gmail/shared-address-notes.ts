import type { SyncResult } from "@/lib/platforms/adapter";

const NAMES_SHOWN = 3;

/**
 * What an import or sync of Google contacts did because contacts share an email address, for the
 * import message and the run page. Undefined when there is nothing to say.
 */
export function sharedAddressNotes({
  unclear = [],
  addedWithKnownAddress = 0,
}: Pick<SyncResult, "unclear" | "addedWithKnownAddress">): string | undefined {
  const more = unclear.length - NAMES_SHOWN;
  const names = unclear.slice(0, NAMES_SHOWN).join(", ") + (more > 0 ? ` and ${more} more` : "");
  const notes = [
    unclear.length > 0 ? `Skipped because more than one contact fits: ${names}.` : "",
    addedWithKnownAddress > 0
      ? `Added although another contact has the same email address: ${addedWithKnownAddress}.`
      : "",
  ].filter(Boolean);
  return notes.length > 0 ? notes.join(" ") : undefined;
}
