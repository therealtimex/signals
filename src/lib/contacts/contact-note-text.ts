/** Without what nobody sees: the kind of line end, and outer spaces. */
const plain = (text: string) => text.replace(/\r\n?/g, "\n").trim();

/**
 * The notes of a contact (`notes` in its metadata) with one more below them, after an empty line (#119). A note that is
 * there already, as whole paragraphs, isn't added again. Null when the stored value is no text: then it stays as it is.
 */
export function addNoteText(stored: unknown, sent: string): string | null {
  if (stored !== undefined && stored !== null && typeof stored !== "string") return null;
  const [notes, note] = [stored ?? "", plain(sent)];
  if (`\n\n${plain(notes)}\n\n`.includes(`\n\n${note}\n\n`)) return notes;
  return plain(notes) ? `${notes.trimEnd()}\n\n${note}` : note;
}
