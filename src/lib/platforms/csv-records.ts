/**
 * The one CSV reader for contact imports (LinkedIn Connections, Google Takeout Contacts). RFC 4180,
 * read character by character over the whole text, so a quoted field may hold commas, doubled
 * quotes and line breaks (LF, CRLF or CR), as LinkedIn writes a multi-line Position and Excel saves
 * a cell with Alt+Enter. Splitting into lines first tears such a record in two.
 *
 * Lenient where real exports are not strict, and never throws:
 * - a leading BOM is dropped;
 * - records end at LF, CRLF or a lone CR, and the last one needs no line break;
 * - an empty line is not a record (a line of commas is, and so is `""`);
 * - a quote opens a quoted field only as a field's first character; elsewhere it is literal, so
 *   `27" Displays` stays one field and can't swallow the rows after it;
 * - a quote that never closes is read as a literal instead, and its line is reported, so the
 *   damage stays on that line rather than taking the rest of the file;
 * - records may differ in width; `raggedCsvRecords` reports those against an expected width.
 */

export interface CsvRecord {
  fields: string[];
  /** The 1-based physical line the record starts on, counting blank lines and line breaks inside quotes. */
  line: number;
}

export interface CsvParseResult {
  records: CsvRecord[];
  /** Lines whose opening quote never closed and was read as a literal character. */
  unterminatedQuoteLines: number[];
}

type State = "fieldStart" | "unquoted" | "quoted" | "afterQuote";

/**
 * What the parser holds when a quoted field opens, so it can resume there if the quote never closes.
 * It keeps the record's fields array and its length rather than a copy: copying at every quoted
 * field made a record of n quoted fields take time quadratic in n. A rewind happens only while
 * that quote is still open, and in the quoted state the parser adds only to the current field, so
 * the array's first `fieldCount` entries are what they were at the checkpoint; the rewind copies
 * them then.
 */
interface Checkpoint {
  index: number;
  line: number;
  recordLine: number;
  recordCount: number;
  fields: string[];
  fieldCount: number;
}

export function parseCsv(text: string): CsvParseResult {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: CsvRecord[] = [];
  const unterminatedQuoteLines: number[] = [];
  const literalQuotes = new Set<number>();

  let fields: string[] = [];
  let field = "";
  let state: State = "fieldStart";
  let line = 1;
  let recordLine = 1;
  let checkpoint: Checkpoint | null = null;

  const endRecord = () => {
    // An empty line: no field started, nothing quoted.
    if (!(fields.length === 0 && field === "" && state === "fieldStart")) {
      fields.push(field);
      records.push({ fields, line: recordLine });
    }
    fields = [];
    field = "";
    state = "fieldStart";
  };

  for (let i = 0; i <= source.length; i++) {
    if (i === source.length) {
      if (state === "quoted" && checkpoint) {
        // The quote never closed: rewind to it and read it as a literal character.
        literalQuotes.add(checkpoint.index);
        unterminatedQuoteLines.push(checkpoint.line);
        i = checkpoint.index - 1;
        line = checkpoint.line;
        recordLine = checkpoint.recordLine;
        records.length = checkpoint.recordCount;
        fields = checkpoint.fields.slice(0, checkpoint.fieldCount);
        field = "";
        state = "fieldStart";
        checkpoint = null;
        continue;
      }
      endRecord();
      break;
    }

    const ch = source[i];

    if (state === "quoted") {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          state = "afterQuote";
          checkpoint = null;
        }
      } else {
        field += ch;
        if (ch === "\n" || (ch === "\r" && source[i + 1] !== "\n")) line++;
      }
      continue;
    }

    if (ch === ",") {
      fields.push(field);
      field = "";
      state = "fieldStart";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && source[i + 1] === "\n") i++;
      endRecord();
      line++;
      recordLine = line;
    } else if (ch === '"' && state === "fieldStart" && !literalQuotes.has(i)) {
      checkpoint = {
        index: i,
        line,
        recordLine,
        recordCount: records.length,
        fields,
        fieldCount: fields.length,
      };
      state = "quoted";
    } else {
      field += ch;
      state = "unquoted";
    }
  }

  return { records, unterminatedQuoteLines };
}

/** Records whose field count differs from `width`, for reporting; readers treat a missing cell as empty. */
export function raggedCsvRecords(
  records: readonly CsvRecord[],
  width: number,
): Array<{ line: number; fieldCount: number }> {
  return records
    .filter((record) => record.fields.length !== width)
    .map((record) => ({ line: record.line, fieldCount: record.fields.length }));
}
