/**
 * Reads YAML as RealTimeX does, and says on which line a mistake is.
 *
 * RealTimeX uses js-yaml 4.1.0. This follows its loader step by step, oddities included, so
 * what this rejects RealTimeX rejects too, and what it reads has the same value there.
 * `npm run contract:heartbeat` compares the two on generated texts. Please keep the steps in
 * the order of the original: a tidier reader would disagree with it somewhere.
 *
 * It leaves out what no such file needs (directives, `!!binary`, a `__proto__` key) and throws
 * `YamlUnknown` there, because rejecting such a text would be a wrong answer.
 *
 * The steps come from js-yaml, which has this license:
 *
 * (The MIT License) Copyright (C) 2011-2015 by Vitaly Puzrin
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software
 * and associated documentation files (the "Software"), to deal in the Software without
 * restriction, including without limitation the rights to use, copy, modify, merge, publish,
 * distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
 * Software is furnished to do so, subject to the following conditions: The above copyright notice
 * and this permission notice shall be included in all copies or substantial portions of the
 * Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
 * INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR
 * PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR
 * ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
 * ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

export type YamlValue = string | number | boolean | null | Date | YamlValue[] | YamlMap;
export type YamlMap = { [key: string]: YamlValue };

/** RealTimeX rejects the text. The message says for a person what is wrong. */
export class YamlRejected extends Error {
  /** The line, from 0 on, at which the reader stopped. The mistake is there or above it. */
  readonly line: number;
  /** Where the text with the mistake begins, when that is a line above. */
  readonly begin: number | null;

  constructor(message: string, line: number, begin = line) {
    super(message);
    this.line = line;
    this.begin = begin < line ? begin : null;
  }
}
/** This reader can't tell what RealTimeX makes of the text. */
export class YamlUnknown extends Error {}

function unknown(): never {
  throw new YamlUnknown();
}

const WRONG_LAYOUT =
  "RealTimeX expects something else there. Often a line is indented too far or not far enough, or a task has lost its dash";
const NO_COLON =
  "there is a text where RealTimeX expects a field such as `prompt:`. Often a colon is missing, or a heading above a paragraph";
const WRONG_LIST = "a list in brackets or braces is not right. Often a comma or the closing bracket is missing";
const CONTROL_CHARACTER = "there is a control character, which can't be seen, in a text";
const beginsWith = (mark: string) =>
  `a text begins with \`${mark}\`, which has a meaning of its own there. Put such a text in quotes`;

const wrongFence = (mark: string) =>
  `a line of a code fence (${mark}) stands there, and RealTimeX reads it as a part of the settings or tasks. Remove the fence`;

/** The line on which each entry of a mapping or list begins, from 0 on. */
const LINES = new WeakMap<object, Map<string, number>>();

function keepLine(collection: object, key: string, line: number): void {
  const lines = LINES.get(collection) ?? new Map<string, number>();
  LINES.set(collection, lines.set(key, line));
}

/** Where the entry `key` of a mapping, or the item `key` of a list, begins in the text it was read from. */
export const lineOfEntry = (collection: object, key: string | number): number | undefined =>
  LINES.get(collection)?.get(String(key));

/** Stands behind the last character, as in the original. */
const END = "\0";
const isSpace = (char: string) => char === " " || char === "\t";
const isLineEnd = (char: string) => char === "\n" || char === "\r";
const isGap = (char: string) => isSpace(char) || isLineEnd(char);
const isFlowMark = (char: string) => char !== END && ",[]{}".includes(char);

export const isYamlMap = (value: YamlValue | undefined): value is YamlMap =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);

const ESCAPES: Record<string, string> = {
  "0": "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r",
  e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\x85", _: "\xa0", L: "\u2028", P: "\u2029",
};

const TAG_PREFIX = "tag:yaml.org,2002:";
const TAG_NAME = /^(?:!|[^,[\]{}])(?:%[0-9a-f]{2}|[0-9a-z\-#;/?:@&=+$,_.!~*'()[\]])*$/i;
const INTEGER =
  /^[-+]?(?:0|0b_*[01][01_]*|0x_*[\da-fA-F][\da-fA-F_]*|0o_*[0-7][0-7_]*|(?!0_)\d[\d_]*)$/;
const FLOAT =
  /^(?:[-+]?\d[\d_]*(?:\.[\d_]*)?(?:[eE][-+]?\d+)?|\.[\d_]+(?:[eE][-+]?\d+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const DATE = /^\d{4}-\d\d-\d\d$/;
const TIMESTAMP =
  /^(\d{4})-(\d\d?)-(\d\d?)(?:[Tt]|[ \t]+)(\d\d?):(\d\d):(\d\d)(?:\.(\d*))?(?:[ \t]*(?:Z|([-+])(\d\d?)(?::(\d\d))?))?$/;

function toInteger(text: string): number {
  const digits = text.replace(/_/g, "").replace(/^[-+]/, "");
  const base = /^0b/.test(digits) ? 2 : /^0x/.test(digits) ? 16 : /^0o/.test(digits) ? 8 : 10;
  if (digits === "0") return 0;
  return (text.startsWith("-") ? -1 : 1) * parseInt(base === 10 ? digits : digits.slice(2), base);
}

function toFloat(text: string): number {
  const digits = text.replace(/_/g, "").toLowerCase().replace(/^[-+]/, "");
  const size = digits === ".inf" ? Infinity : digits === ".nan" ? NaN : parseFloat(digits);
  return (text.startsWith("-") ? -1 : 1) * size;
}

function toDate(text: string): Date {
  const parts = text.match(TIMESTAMP);
  if (!parts) return new Date(Date.UTC(+text.slice(0, 4), +text.slice(5, 7) - 1, +text.slice(8)));
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number);
  const fraction = Number((parts[7] ?? "").slice(0, 3).padEnd(3, "0"));
  const shift = (Number(parts[9] ?? 0) * 60 + Number(parts[10] ?? 0)) * 60_000;
  const time = Date.UTC(year, month - 1, day, hour, minute, second, fraction);
  return new Date(time - (parts[8] === "-" ? -shift : shift));
}

/** What a text can stand for, in the order in which the original tries it. */
const SCALARS: Array<[tag: string, fits: (text: string) => boolean, make: (text: string) => YamlValue]> = [
  ["null", (text) => /^(?:~|null|Null|NULL)$/.test(text), () => null],
  ["bool", (text) => /^(?:true|True|TRUE|false|False|FALSE)$/.test(text), (text) => /^t/i.test(text)],
  ["int", (text) => INTEGER.test(text) && !text.endsWith("_"), toInteger],
  ["float", (text) => FLOAT.test(text) && !text.endsWith("_"), toFloat],
  ["timestamp", (text) => DATE.test(text) || TIMESTAMP.test(text), toDate],
  ["merge", (text) => text === "<<", (text) => text],
];

type Place = "flow in" | "flow out" | "block in" | "block out";

class YamlReader {
  private at = 0;
  private line = 0;
  private lineStart = 0;
  private lineIndent = 0;
  /** Where the first tab of this line stands; a list or mapping can't begin behind one. */
  private firstTab = -1;
  private tag: string | null = null;
  private anchor: string | null = null;
  private kind: "scalar" | "sequence" | "mapping" | null = null;
  private result: YamlValue = null;
  private readonly anchors = new Map<string, YamlValue>();
  private readonly text: string;
  /** Aliases can stand for far more than the text holds. */
  private budget = 4 * 1024 * 1024;
  /** Where the last text without quotes begins. */
  private plainLine = 0;
  /** Where the first text in quotes opens that holds a line like a field or a list item. */
  oddQuote: number | null = null;

  constructor(text: string) {
    const ended = text === "" || isLineEnd(text[text.length - 1]) ? text : `${text}\n`;
    this.text = ended.replace(/^\ufeff/, "") + END;
  }

  private reject(message: string, line = this.line, begin = line): never {
    throw new YamlRejected(message, line, begin);
  }

  private rejectTab(): never {
    return this.reject("a line is indented with a tab. Use blanks");
  }

  /** The mark of a code fence, when a line begins with one at `at`. */
  private fenceAt(at: number): string | null {
    const isLineStart = this.text.slice(this.text.lastIndexOf("\n", at - 1) + 1, at).trim() === "";
    return isLineStart ? (this.text.slice(at, at + 3).match(/^(?:```|~~~)$/)?.[0] ?? null) : null;
  }

  /** What is wrong when something else stands where a line should end or an entry begin. */
  private rejectHere(otherwise = WRONG_LAYOUT): never {
    const char = this.char();
    if (char === ":" && isGap(this.char(1))) {
      return this.reject(
        "a text has a colon with a blank behind it. Put such a text in quotes, or correct the indentation if that line is a field of its own",
        this.line,
        this.plainLine,
      );
    }
    const fence = this.fenceAt(this.at);
    if (fence) return this.reject(wrongFence(fence));
    if ("@`%&*!|>".includes(char)) return this.reject(beginsWith(char));
    const above = this.text.slice(this.lineStart, this.at).trimEnd();
    if (/["'\]}]$/.test(above)) {
      return this.reject(
        "a text goes on behind a closing quote or bracket. Put the whole text in quotes, or look for a quote above that isn't closed",
      );
    }
    return this.reject(otherwise);
  }

  document(): YamlValue {
    const hidden = this.text.indexOf(END);
    if (hidden < this.text.length - 1) {
      this.reject(CONTROL_CHARACTER, this.text.slice(0, hidden).split(/\r\n?|\n/).length - 1);
    }
    while (this.char() === " ") {
      this.lineIndent += 1;
      this.at += 1;
    }
    if (this.isDone()) return null;
    this.skip(true);
    if (this.lineIndent === 0 && this.char() === "%") unknown();
    if (this.lineIndent === 0 && this.text.startsWith("---", this.at)) {
      this.at += 3;
      this.skip(true);
    }
    this.node(this.lineIndent - 1, "block out", false, true);
    this.skip(true);
    const { result } = this;
    if (this.at === this.lineStart && this.isSeparator() && this.char() === ".") {
      this.at += 3;
      this.skip(true);
    }
    // Whatever follows is either a mistake or a second document.
    return this.isDone() ? result : this.rejectHere();
  }

  private isDone(): boolean {
    return this.at >= this.text.length - 2;
  }

  private char(offset = 0): string {
    return this.text[this.at + offset] ?? END;
  }

  private spend(amount: number): void {
    this.budget -= amount;
    if (this.budget < 0) unknown();
  }

  private lineBreak(): void {
    if (!isLineEnd(this.char())) this.rejectHere();
    this.at += this.char() === "\r" && this.char(1) === "\n" ? 2 : 1;
    this.line += 1;
    this.lineStart = this.at;
    this.firstTab = -1;
  }

  /** Pass over blanks, line ends and comments; the number of line ends. */
  private skip(comments: boolean): number {
    let breaks = 0;
    while (this.char() !== END) {
      while (isSpace(this.char())) {
        if (this.char() === "\t" && this.firstTab === -1) this.firstTab = this.at;
        this.at += 1;
      }
      if (comments && this.char() === "#") {
        while (!isLineEnd(this.char()) && this.char() !== END) this.at += 1;
      }
      if (!isLineEnd(this.char())) break;
      this.lineBreak();
      breaks += 1;
      this.lineIndent = 0;
      while (this.char() === " ") {
        this.lineIndent += 1;
        this.at += 1;
      }
    }
    return breaks;
  }

  /** Whether `---` or `...` stands here, which ends a document at the start of a line. */
  private isSeparator(): boolean {
    const mark = this.text.slice(this.at, this.at + 3);
    return (mark === "---" || mark === "...") && (this.char(3) === END || isGap(this.char(3)));
  }

  private slice(from: number, to: number, isQuoted: boolean): string {
    const text = from < to ? this.text.slice(from, to) : "";
    const wrong = isQuoted
      ? /[\x00-\x08\x0a-\x1f]/
      : /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x84\x86-\x9f\ufffe\uffff]/;
    return wrong.test(text) ? this.reject(CONTROL_CHARACTER) : text;
  }

  private folded(breaks: number): string {
    return breaks === 1 ? " " : "\n".repeat(Math.max(breaks - 1, 0));
  }

  private plain(indent: number, inFlow: boolean): boolean {
    const first = this.char();
    if (first === END || isGap(first) || isFlowMark(first) || "#&*!|>'\"%@`".includes(first)) return false;
    const endsWord = (next: string) => isGap(next) || (inFlow && isFlowMark(next));
    if ((first === "?" || first === "-") && endsWord(this.char(1))) return false;
    const parts: string[] = [];
    let from = this.at;
    let to = this.at;
    let isPending = false;
    let line = this.line;
    this.plainLine = line;
    while (this.char() !== END) {
      const char = this.char();
      if (char === ":") {
        if (endsWord(this.char(1))) break;
      } else if (char === "#") {
        if (this.at > 0 && isGap(this.char(-1))) break;
      } else if ((this.at === this.lineStart && this.isSeparator()) || (inFlow && isFlowMark(char))) {
        break;
      } else if (isLineEnd(char)) {
        line = this.line;
        const { lineStart, lineIndent } = this;
        this.skip(false);
        if (this.lineIndent >= indent) {
          isPending = true;
          continue;
        }
        this.at = to;
        this.line = line;
        this.lineStart = lineStart;
        this.lineIndent = lineIndent;
        break;
      }
      if (isPending) {
        parts.push(this.slice(from, to, false), this.folded(this.line - line));
        from = this.at;
        to = this.at;
        isPending = false;
      }
      if (!isSpace(char)) to = this.at + 1;
      this.at += 1;
    }
    parts.push(this.slice(from, to, false));
    const text = parts.join("");
    if (text === "") return false;
    this.kind = "scalar";
    this.result = text;
    return true;
  }

  private quoted(): boolean {
    const quote = this.char();
    if (quote !== "'" && quote !== '"') return false;
    const parts: string[] = [];
    const opened = this.line;
    const isOpen = "a quote opens there and isn't closed";
    const start = this.at;
    this.at += 1;
    let from = this.at;
    let to = this.at;
    for (;;) {
      const char = this.char();
      if (char === END) return this.reject(isOpen, opened);
      if (char === quote) {
        parts.push(this.slice(from, this.at, true));
        this.at += 1;
        if (quote === '"' || this.char() !== "'") break;
        from = this.at;
        this.at += 1;
        to = this.at;
      } else if (quote === '"' && char === "\\") {
        parts.push(this.slice(from, this.at, true));
        this.at += 1;
        parts.push(this.escape());
        from = this.at;
        to = this.at;
      } else if (isLineEnd(char)) {
        parts.push(this.slice(from, to, true), this.folded(this.skip(false)));
        from = this.at;
        to = this.at;
      } else if (this.at === this.lineStart && this.isSeparator()) {
        return this.reject(isOpen, opened);
      } else {
        this.at += 1;
        to = this.at;
      }
    }
    if (this.line > opened && /[\n\r][ ]*(?:- |(?:- +)?[\w-]+:[ \n\r])/.test(this.text.slice(start, this.at))) {
      this.oddQuote ??= opened;
    }
    this.kind = "scalar";
    this.result = parts.join("");
    return true;
  }

  /** What stands behind a backslash. */
  private escape(): string {
    const char = this.char();
    if (isLineEnd(char)) {
      this.skip(false);
      return "";
    }
    this.at += 1;
    if (Object.hasOwn(ESCAPES, char)) return ESCAPES[char];
    const wrong =
      "a text in double quotes has a backslash that means nothing there. Write two backslashes, or use single quotes";
    const length = { x: 2, u: 4, U: 8 }[char] ?? this.reject(wrong);
    const digits = this.text.slice(this.at, this.at + length);
    if (digits.length < length || !/^[\da-fA-F]+$/.test(digits)) this.reject(wrong);
    this.at += length;
    const code = parseInt(digits, 16);
    // The original makes nonsense of a number that is no character.
    return code > 0x10ffff ? unknown() : String.fromCodePoint(code);
  }

  private flow(indent: number): boolean {
    const isMap = this.char() === "{";
    if (!isMap && this.char() !== "[") return false;
    const { tag, anchor } = this;
    const map: YamlMap = {};
    const list: YamlValue[] = [];
    const collection = isMap ? map : list;
    const merged = new Set<string>();
    if (anchor !== null) this.anchors.set(anchor, collection);
    const opened = this.line;
    this.at += 1;
    let isNext = true;
    while (this.char() !== END) {
      this.skip(true);
      if (this.char() === (isMap ? "}" : "]")) {
        this.at += 1;
        this.tag = tag;
        this.anchor = anchor;
        this.kind = isMap ? "mapping" : "sequence";
        this.result = collection;
        return true;
      }
      if (this.char() === END) break;
      if (!isNext || this.char() === ",") return this.reject(WRONG_LIST);
      const isExplicit = this.char() === "?" && isGap(this.char(1));
      if (isExplicit) {
        this.at += 1;
        this.skip(true);
      }
      const { line } = this;
      this.node(indent, "flow in", false, true);
      const [keyTag, key] = [this.tag, this.result];
      let value: YamlValue = null;
      this.skip(true);
      const isPair = (isExplicit || this.line === line) && this.char() === ":";
      if (isPair) {
        this.at += 1;
        this.skip(true);
        this.node(indent, "flow in", false, true);
        value = this.result;
      }
      if (!isMap) keepLine(list, String(list.length), line);
      if (isMap) this.store(map, merged, keyTag, key, value, line);
      else if (isPair || isExplicit) list.push(this.store({}, merged, keyTag, key, value, line));
      else list.push(key);
      this.skip(true);
      isNext = this.char() === ",";
      if (isNext) this.at += 1;
    }
    return this.reject("a bracket or brace opens there and isn't closed", opened);
  }

  private blockText(indent: number): boolean {
    const isFolding = this.char() === ">";
    if (!isFolding && this.char() !== "|") return false;
    let chomp = "";
    let width = 0;
    for (this.at += 1; ; this.at += 1) {
      const char = this.char();
      if (char === "+" || char === "-") chomp = chomp ? this.reject(beginsWith(isFolding ? ">" : "|")) : char;
      else if (/\d/.test(char)) width = width || char === "0" ? this.reject(beginsWith(isFolding ? ">" : "|")) : Number(char);
      else break;
    }
    if (isSpace(this.char())) {
      while (isSpace(this.char())) this.at += 1;
      if (this.char() === "#") while (!isLineEnd(this.char()) && this.char() !== END) this.at += 1;
    }
    if (!isLineEnd(this.char())) this.reject(beginsWith(isFolding ? ">" : "|"));
    let isKnown = width > 0;
    let textIndent = isKnown ? indent + width - 1 : indent;
    let hasContent = false;
    let isDeeper = false;
    let blanks = 0;
    const parts: string[] = [];
    const breaks = () => "\n".repeat(hasContent ? 1 + blanks : blanks);
    while (this.char() !== END) {
      this.lineBreak();
      this.lineIndent = 0;
      while ((!isKnown || this.lineIndent < textIndent) && this.char() === " ") {
        this.lineIndent += 1;
        this.at += 1;
      }
      if (!isKnown && this.lineIndent > textIndent) textIndent = this.lineIndent;
      if (isLineEnd(this.char())) {
        blanks += 1;
        continue;
      }
      if (this.lineIndent < textIndent) {
        if (chomp === "+") parts.push(breaks());
        else if (chomp === "" && hasContent) parts.push("\n");
        break;
      }
      if (!isFolding) parts.push(breaks());
      else if (isSpace(this.char())) {
        isDeeper = true;
        parts.push(breaks());
      } else if (isDeeper) {
        isDeeper = false;
        parts.push("\n".repeat(blanks + 1));
      } else if (blanks > 0) parts.push("\n".repeat(blanks));
      else if (hasContent) parts.push(" ");
      hasContent = true;
      isKnown = true;
      blanks = 0;
      const from = this.at;
      while (!isLineEnd(this.char()) && this.char() !== END) this.at += 1;
      parts.push(this.slice(from, this.at, false));
    }
    this.kind = "scalar";
    this.result = parts.join("");
    return true;
  }

  private blockList(indent: number): boolean {
    if (this.firstTab !== -1) return false;
    const { tag, anchor } = this;
    const list: YamlValue[] = [];
    if (anchor !== null) this.anchors.set(anchor, list);
    let isFound = false;
    while (this.char() !== END) {
      if (this.firstTab !== -1) this.rejectTab();
      if (this.char() !== "-" || !isGap(this.char(1))) break;
      isFound = true;
      this.at += 1;
      keepLine(list, String(list.length), this.line);
      if (this.skip(true) > 0 && this.lineIndent <= indent) {
        list.push(null);
        continue;
      }
      const { line } = this;
      this.node(indent, "block in", false, true);
      list.push(this.result);
      this.skip(true);
      if ((this.line === line || this.lineIndent > indent) && this.char() !== END) this.rejectHere();
      if (this.lineIndent < indent) break;
    }
    if (!isFound) return false;
    this.tag = tag;
    this.anchor = anchor;
    this.kind = "sequence";
    this.result = list;
    return true;
  }

  private blockMap(indent: number, flowIndent: number): boolean {
    if (this.firstTab !== -1) return false;
    const { tag, anchor } = this;
    const map: YamlMap = {};
    const merged = new Set<string>();
    if (anchor !== null) this.anchors.set(anchor, map);
    let keyTag: string | null = null;
    let key: YamlValue = null;
    let value: YamlValue = null;
    let isAtKey = false;
    let isCompact = false;
    let isFound = false;
    let keyLine = this.line;
    const store = () => {
      this.store(map, merged, keyTag, key, value, keyLine);
      keyTag = null;
      key = null;
      value = null;
    };
    while (this.char() !== END) {
      if (!isAtKey && this.firstTab !== -1) this.rejectTab();
      const { line, at } = this;
      if ((this.char() === "?" || this.char() === ":") && isGap(this.char(1))) {
        if (this.char() === "?") {
          if (isAtKey) store();
          keyLine = line;
          isFound = true;
          isAtKey = true;
        } else if (isAtKey) isAtKey = false;
        else this.reject(WRONG_LAYOUT);
        isCompact = true;
        this.at += 1;
      } else {
        if (!this.node(flowIndent, "flow out", false, true)) break;
        if (this.line === line) while (isSpace(this.char())) this.at += 1;
        if (this.line !== line || this.char() !== ":") {
          if (isFound && this.line === line && !isLineEnd(this.char())) this.rejectHere(NO_COLON);
          const fence = isFound && this.fenceAt(at);
          if (fence) this.reject(wrongFence(fence), line);
          if (isFound) this.reject(NO_COLON, line);
          // It was no key but the whole value.
          this.tag = tag;
          this.anchor = anchor;
          return true;
        }
        this.at += 1;
        if (!isGap(this.char())) this.reject("a blank is missing behind a colon");
        const [nextTag, nextKey] = [this.tag, this.result];
        if (isAtKey) store();
        keyLine = line;
        isFound = true;
        isAtKey = false;
        isCompact = false;
        keyTag = nextTag;
        key = nextKey;
      }
      if (this.line === line || this.lineIndent > indent) {
        if (this.node(indent, "block out", true, isCompact)) {
          if (isAtKey) key = this.result;
          else value = this.result;
        }
        if (!isAtKey) store();
        this.skip(true);
      }
      if ((this.line === line || this.lineIndent > indent) && this.char() !== END) this.rejectHere();
      if (this.lineIndent < indent) break;
    }
    if (isAtKey) store();
    if (!isFound) return false;
    this.tag = tag;
    this.anchor = anchor;
    this.kind = "mapping";
    this.result = map;
    return true;
  }

  private store(
    map: YamlMap,
    merged: Set<string>,
    tag: string | null,
    node: YamlValue,
    value: YamlValue,
    line: number,
  ): YamlMap {
    if (tag === `${TAG_PREFIX}merge`) {
      for (const source of Array.isArray(value) ? value : [value]) {
        if (source === null || typeof source !== "object") {
          return this.reject("`<<:` needs a mapping behind it", line);
        }
        const keys = source instanceof Date ? [] : Object.keys(source);
        this.spend(keys.length);
        for (const key of keys) {
          if (Object.hasOwn(map, key)) continue;
          map[key] = (source as YamlMap)[key];
          keepLine(map, key, line);
          merged.add(key);
        }
      }
      return map;
    }
    if (Array.isArray(node) && node.some(Array.isArray)) this.reject(WRONG_LIST, line);
    const key = Array.isArray(node)
      ? node.map((one) => (one === null ? "" : this.keyText(one))).join(",")
      : this.keyText(node);
    if (node !== null && typeof node === "object") this.spend(key.length);
    if (!merged.has(key) && Object.hasOwn(map, key)) {
      this.reject(`the field \`${key.slice(0, 80)}\` stands twice in the same place`, line);
    }
    // RealTimeX makes a prototype of it, whose fields it then reads.
    if (key === "__proto__") unknown();
    map[key] = value;
    keepLine(map, key, line);
    merged.delete(key);
    return map;
  }

  private keyText(node: YamlValue): string {
    return isYamlMap(node) ? "[object Object]" : String(node);
  }

  private readTag(): boolean {
    if (this.char() !== "!") return false;
    if (this.tag !== null) this.reject(beginsWith("!"));
    const from = this.at;
    if (this.char(1) === "<") {
      while (this.char() !== END && this.char() !== ">") this.at += 1;
      if (this.char() === END) this.reject(beginsWith("!"));
      this.at += 1;
    } else {
      while (this.char() !== END && !isGap(this.char())) this.at += 1;
    }
    const text = this.text.slice(from, this.at);
    const verbatim = text.match(/^!<([^>]*)>$/s)?.[1];
    // The original looks for the end one character too late.
    if (verbatim === "") this.reject(beginsWith("!"));
    const [, handle, suffix] = text.match(/^(!!|!)(.*)$/s) ?? [];
    let name = verbatim ?? suffix;
    if (verbatim === undefined && /[!,[\]{}]/.test(name)) this.reject(beginsWith("!"));
    if (name && !TAG_NAME.test(name)) this.reject(beginsWith("!"));
    try {
      name = decodeURIComponent(name);
    } catch {
      this.reject(beginsWith("!"));
    }
    this.tag = verbatim !== undefined ? name : handle === "!!" ? TAG_PREFIX + name : `!${name}`;
    return true;
  }

  /** The name behind `&` or `*`. */
  private readName(mark: string): string | null {
    if (this.char() !== mark) return null;
    this.at += 1;
    const from = this.at;
    while (this.char() !== END && !isGap(this.char()) && !isFlowMark(this.char())) this.at += 1;
    return this.at === from ? this.reject(beginsWith(mark)) : this.text.slice(from, this.at);
  }

  private readAnchor(): boolean {
    if (this.char() !== "&") return false;
    if (this.anchor !== null) this.reject(beginsWith("&"));
    this.anchor = this.readName("&");
    return true;
  }

  private readAlias(): boolean {
    const name = this.readName("*");
    if (name === null) return false;
    if (this.tag !== null || this.anchor !== null) this.reject(beginsWith("*"));
    this.result = this.anchors.get(name) ?? (this.anchors.has(name) ? null : this.reject(beginsWith("*")));
    this.skip(true);
    return true;
  }

  /** Read one value into `result`; whether there was any. */
  private node(parent: number, place: Place, maySeek: boolean, isCompact: boolean): boolean {
    this.tag = null;
    this.anchor = null;
    this.kind = null;
    this.result = null;
    const isBlock = place === "block in" || place === "block out";
    let mayBeCollection = isBlock;
    let isOnNewLine = false;
    /** Above 0 when it stands deeper than its parent, 0 when beside it. */
    let depth = 1;
    if (maySeek && this.skip(true) > 0) {
      isOnNewLine = true;
      depth = this.lineIndent - parent;
    }
    if (depth > 0) {
      while (this.readTag() || this.readAnchor()) {
        mayBeCollection = false;
        if (this.skip(true) === 0) continue;
        isOnNewLine = true;
        mayBeCollection = isBlock;
        depth = this.lineIndent - parent;
      }
    }
    mayBeCollection &&= isOnNewLine || isCompact;
    let hasContent = false;
    if (depth > 0 || place === "block out") {
      const flowIndent = isBlock ? parent + 1 : parent;
      const indent = this.at - this.lineStart;
      if (depth > 0) {
        if (mayBeCollection && (this.blockList(indent) || this.blockMap(indent, flowIndent))) {
          hasContent = true;
        } else if (this.flow(flowIndent)) {
          hasContent = true;
        } else {
          if ((isBlock && this.blockText(flowIndent)) || this.quoted() || this.readAlias()) {
            hasContent = true;
          } else if (this.plain(flowIndent, place === "flow in")) {
            hasContent = true;
            this.tag ??= "?";
          }
          if (this.anchor !== null) this.anchors.set(this.anchor, this.result);
        }
      } else if (depth === 0) {
        hasContent = mayBeCollection && this.blockList(indent);
      }
    }
    this.resolve();
    return this.tag !== null || this.anchor !== null || hasContent;
  }

  /** Turn a text into what it stands for, by its tag or its look. */
  private resolve(): void {
    const { tag, kind, result } = this;
    if (tag !== null && tag !== "!") {
      if (tag === "?") {
        if (result !== null && kind !== "scalar") this.reject(WRONG_LAYOUT);
        if (result !== null && typeof result !== "string") unknown();
        const text = result ?? "~";
        const match = SCALARS.find(([, fits]) => fits(text));
        if (!match) return;
        this.result = match[2](text);
        this.tag = TAG_PREFIX + match[0];
      } else {
        this.result = this.convert(tag.startsWith(TAG_PREFIX) ? tag.slice(TAG_PREFIX.length) : "");
      }
    }
    // Behind a lone `!` the original keeps what it first took the anchor for.
    if (tag !== "!" && this.anchor !== null) this.anchors.set(this.anchor, this.result);
  }

  /** The value under a tag that is written out. */
  private convert(name: string): YamlValue {
    const { kind, result } = this;
    if (name === "binary") return unknown();
    const isKind = (one: string) => kind === one || (kind === null && result === null);
    if (name === "str" && isKind("scalar")) return result ?? "";
    if (name === "seq" && isKind("sequence")) return result ?? [];
    if (name === "map" && isKind("mapping")) return result ?? {};
    if (name === "set" && isKind("mapping")) {
      const set = isYamlMap(result) ? result : {};
      return Object.values(set).every((value) => value === null) ? set : this.reject(beginsWith("!"));
    }
    if ((name === "omap" || name === "pairs") && isKind("sequence")) {
      const pairs = (Array.isArray(result) ? result : []).map((one) => {
        const entries = isYamlMap(one) ? Object.entries(one) : [];
        return entries.length === 1 ? entries[0] : this.reject(beginsWith("!"));
      });
      if (name === "pairs") return pairs;
      return new Set(pairs.map(([key]) => key)).size === pairs.length ? (result ?? []) : this.reject(beginsWith("!"));
    }
    const scalar = SCALARS.find(([one]) => one === name);
    if (!scalar || !isKind("scalar")) return this.reject(beginsWith("!"));
    if (result === null) return name === "null" || name === "merge" ? null : this.reject(beginsWith("!"));
    // On a line below its tag the value was already turned into what it stands for.
    return typeof result === "string" && scalar[1](result) ? scalar[2](result) : this.reject(beginsWith("!"));
  }
}

/**
 * The value of a YAML text. Throws `YamlRejected` when RealTimeX rejects the text, and
 * `YamlUnknown` for the few forms that this leaves out. `onOddQuote` gets the line of a quote
 * that may have been left open, because the text in it looks like other fields.
 */
export function readYaml(text: string, onOddQuote?: (line: number) => void): YamlValue {
  const reader = new YamlReader(text);
  try {
    return reader.document();
  } catch (error) {
    // Deep nesting or a long run of blank lines can take more than the stack allows.
    if (error instanceof RangeError) throw new YamlUnknown();
    throw error;
  } finally {
    if (reader.oddQuote !== null) onOddQuote?.(reader.oddQuote);
  }
}

/** A text that is the same for two values only when they are the same. */
export function describeYaml(value: YamlValue): string {
  const parts: string[] = [];
  let budget = 4 * 1024 * 1024;
  const add = (text: string) => {
    budget -= text.length;
    if (budget < 0) unknown();
    parts.push(text);
  };
  // How deep the stack reaches differs from call to call, so the limit is a fixed one.
  const visit = (one: YamlValue, depth = 0): void => {
    if (depth > 500) unknown();
    if (typeof one === "string") add(JSON.stringify(one));
    else if (one instanceof Date) add(`date ${one.getTime()}`);
    else if (Array.isArray(one)) {
      add("[");
      for (const entry of one) {
        visit(entry, depth + 1);
        add(",");
      }
      add("]");
    } else if (isYamlMap(one)) {
      add("{");
      for (const key of Object.keys(one)) {
        add(`${JSON.stringify(key)}:`);
        visit(one[key], depth + 1);
        add(",");
      }
      add("}");
    } else add(Object.is(one, -0) ? "-0" : String(one));
  };
  visit(value);
  return parts.join("");
}
