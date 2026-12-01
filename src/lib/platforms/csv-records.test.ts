import { describe, expect, it } from "vitest";
import { parseCsv, raggedCsvRecords } from "./csv-records";

const fieldsOf = (text: string) => parseCsv(text).records.map((record) => record.fields);

describe("parseCsv (RFC 4180)", () => {
  it("reads quoted fields with commas, doubled quotes and every line ending inside them", () => {
    const text = 'a,"b, c","say ""hi""","x\ny","p\r\nq","m\rn"\n';
    expect(fieldsOf(text)).toEqual([["a", "b, c", 'say "hi"', "x\ny", "p\r\nq", "m\rn"]]);
  });

  it("ends records at LF, CRLF or a lone CR", () => {
    expect(fieldsOf("a,b\nc,d\r\ne,f\rg,h")).toEqual([
      ["a", "b"],
      ["c", "d"],
      ["e", "f"],
      ["g", "h"],
    ]);
  });

  it("strips a BOM, and reads a last line with or without a newline", () => {
    expect(fieldsOf("\ufeffname,title\nAda,Countess")).toEqual([
      ["name", "title"],
      ["Ada", "Countess"],
    ]);
    expect(fieldsOf("\ufeffname,title\nAda,Countess\n")).toEqual([
      ["name", "title"],
      ["Ada", "Countess"],
    ]);
    expect(fieldsOf("")).toEqual([]);
    expect(fieldsOf("\ufeff")).toEqual([]);
  });

  it("ignores blank lines between records, but keeps a record of empty fields and a quoted empty field", () => {
    expect(fieldsOf("a,b\n\n\r\n,\n\"\"\nc,d\n\n")).toEqual([["a", "b"], ["", ""], [""], ["c", "d"]]);
  });

  it("numbers each record by the physical line it starts on", () => {
    const { records } = parseCsv('h1,h2\n\n"multi\nline",x\r\nlast,y');
    expect(records.map((record) => record.line)).toEqual([1, 3, 5]);
  });

  it("reads a double quote inside an unquoted field as a literal", () => {
    expect(fieldsOf('27" Displays,Ada\nx,y')).toEqual([
      ['27" Displays', "Ada"],
      ["x", "y"],
    ]);
  });

  it("allows spaces or tabs between a closing quote and the delimiter, line break or end", () => {
    expect(fieldsOf('"abc" ,x\n"abc"\t,y\n"abc" \t\n"abc" ')).toEqual([
      ["abc ", "x"],
      ["abc\t", "y"],
      ["abc \t"],
      ["abc "],
    ]);
  });

  it("reads an opening quote as a literal when its closing quote is followed by anything but a delimiter", () => {
    const result = parseCsv('"abc"def,x\n"Acme" Labs,y\n');
    expect(result.records.map((record) => record.fields)).toEqual([
      ['"abc"def', "x"],
      ['"Acme" Labs', "y"],
    ]);
    expect(result.unterminatedQuoteLines).toEqual([1, 2]);
  });

  it("keeps an unclosed quote's damage on its line when a later field is quoted", () => {
    // Without the rule, Chi's opening quote closes Fay's, and Chi's record is lost.
    const result = parseCsv(
      'name,company,title\nFay,"Open Corp,CEO\nChi,"Gamma ""Labs""",Head of AI\nDana,"Delta, Inc.",CTO\n',
    );
    expect(result.records.map((record) => record.fields)).toEqual([
      ["name", "company", "title"],
      ["Fay", '"Open Corp', "CEO"],
      ["Chi", 'Gamma "Labs"', "Head of AI"],
      ["Dana", "Delta, Inc.", "CTO"],
    ]);
    expect(result.unterminatedQuoteLines).toEqual([2]);
  });

  it("recovers from a quote that never closes: the quote is read as a literal and the record stays on its line", () => {
    const result = parseCsv('name,title\n"Ada,Countess\nGrace,RDML\n');
    expect(result.records.map((record) => record.fields)).toEqual([
      ["name", "title"],
      ['"Ada', "Countess"],
      ["Grace", "RDML"],
    ]);
    expect(result.unterminatedQuoteLines).toEqual([2]);
  });

  it("reports ragged records against a width instead of failing", () => {
    const { records } = parseCsv("a,b,c\n1,2,3\n4,5\n6,7,8,9\n");
    expect(raggedCsvRecords(records.slice(1), 3)).toEqual([
      { line: 3, fieldCount: 2 },
      { line: 4, fieldCount: 4 },
    ]);
  });
});

// ── Round trip: generated rows, written by a correct writer, parse back to themselves ──

/** mulberry32: a small seeded PRNG, so a failing case can be replayed from its seed. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  ",", '"', '""', "\n", "\r", "\r\n", " ", "\t", "", "a", "Z", "0",
  "Nguyễn Thị Minh Khai", "Đinh", "ạ", "北京", "東京都", "김", "😀", "👩🏽‍💻", "🇻🇳",
  "مرحبا", "שלום", "\u200f", "\u00a0", "ñ", "Ω", "e\u0301", "\ufeff", "x,y", 'say "hi"', "line1\nline2",
];

function genField(next: () => number): string {
  if (next() < 0.15) return "";
  let field = "";
  const parts = 1 + Math.floor(next() * 5);
  for (let i = 0; i < parts; i++) field += PIECES[Math.floor(next() * PIECES.length)];
  return field;
}

function genRows(next: () => number): string[][] {
  const width = 1 + Math.floor(next() * 6);
  const count = Math.floor(next() * 8);
  return Array.from({ length: count }, () => Array.from({ length: width }, () => genField(next)));
}

/**
 * RFC 4180 writer: quote a field that holds a comma, quote, CR or LF, the empty field of a one-field
 * row (else it's a blank line), and a field that starts with a BOM (else the first cell's BOM would
 * read as the file's); and quote others now and then for no reason, as some writers do.
 */
function writeCsv(rows: string[][], next: () => number): string {
  const eol = next() < 0.5 ? "\n" : "\r\n";
  const quote = (field: string, alone: boolean) =>
    /[",\r\n]/.test(field) || field.startsWith("\ufeff") || (alone && field === "") || next() < 0.2
      ? `"${field.replace(/"/g, '""')}"`
      : field;
  const lines = rows.map((row) => row.map((field) => quote(field, row.length === 1)).join(","));
  // Blank lines between records are allowed and must be skipped.
  const withBlanks = lines.flatMap((line, i) => (i > 0 && next() < 0.2 ? ["", line] : [line]));
  let text = withBlanks.join(eol);
  if (rows.length > 0 && next() < 0.5) text += eol;
  return next() < 0.3 ? `\ufeff${text}` : text;
}

describe("parseCsv round trip (seeded property test)", () => {
  const CASES = 5000;

  it(`parses ${CASES} generated files back to the rows that were written`, () => {
    for (let seed = 1; seed <= CASES; seed++) {
      const next = rng(seed);
      const rows = genRows(next);
      const text = writeCsv(rows, next);
      const parsed = parseCsv(text);
      expect({ seed, rows: parsed.records.map((record) => record.fields) }).toEqual({ seed, rows });
      expect(parsed.unterminatedQuoteLines, `seed ${seed}`).toEqual([]);
    }
  });
});
