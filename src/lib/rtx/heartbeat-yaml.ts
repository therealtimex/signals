/**
 * Reads YAML as RealTimeX does, to compare HEARTBEAT.md before and after an edit.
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

/** RealTimeX rejects the text. */
export class YamlRejected extends Error {}
/** This reader can't tell what RealTimeX makes of the text. */
export class YamlUnknown extends Error {}

function reject(): never {
  throw new YamlRejected();
}

function unknown(): never {
  throw new YamlUnknown();
}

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
  /** Set at the first anchor, alias, tag, escape, `?`, merged key, or key or long text in quotes. */
  isRare = false;
  /** How many brackets and braces are open. */
  open = 0;

  constructor(text: string) {
    const ended = text === "" || isLineEnd(text[text.length - 1]) ? text : `${text}\n`;
    this.text = ended.replace(/^\ufeff/, "") + END;
  }

  document(): YamlValue {
    if (this.text.indexOf(END) < this.text.length - 1) reject();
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
    return this.isDone() ? result : reject();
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
    if (!isLineEnd(this.char())) reject();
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
    return wrong.test(text) ? reject() : text;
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
    this.at += 1;
    let from = this.at;
    let to = this.at;
    for (;;) {
      const char = this.char();
      if (char === END) return reject();
      if (char === quote) {
        parts.push(this.slice(from, this.at, true));
        this.at += 1;
        if (quote === '"' || this.char() !== "'") break;
        from = this.at;
        this.at += 1;
        to = this.at;
      } else if (quote === '"' && char === "\\") {
        this.isRare = true;
        parts.push(this.slice(from, this.at, true));
        this.at += 1;
        parts.push(this.escape());
        from = this.at;
        to = this.at;
      } else if (isLineEnd(char)) {
        this.isRare = true;
        parts.push(this.slice(from, to, true), this.folded(this.skip(false)));
        from = this.at;
        to = this.at;
      } else if (this.at === this.lineStart && this.isSeparator()) {
        return reject();
      } else {
        this.at += 1;
        to = this.at;
      }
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
    const length = { x: 2, u: 4, U: 8 }[char] ?? reject();
    const digits = this.text.slice(this.at, this.at + length);
    if (digits.length < length || !/^[\da-fA-F]+$/.test(digits)) reject();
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
    this.at += 1;
    this.open += 1;
    let isNext = true;
    while (this.char() !== END) {
      this.skip(true);
      if (this.char() === (isMap ? "}" : "]")) {
        this.at += 1;
        this.open -= 1;
        this.tag = tag;
        this.anchor = anchor;
        this.kind = isMap ? "mapping" : "sequence";
        this.result = collection;
        return true;
      }
      if (!isNext || this.char() === ",") return reject();
      const isExplicit = this.char() === "?" && isGap(this.char(1));
      if (isExplicit) {
        this.isRare = true;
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
      if (isMap) this.store(map, merged, keyTag, key, value);
      else if (isPair || isExplicit) list.push(this.store({}, merged, keyTag, key, value));
      else list.push(key);
      this.skip(true);
      isNext = this.char() === ",";
      if (isNext) this.at += 1;
    }
    return reject();
  }

  private blockText(indent: number): boolean {
    const isFolding = this.char() === ">";
    if (!isFolding && this.char() !== "|") return false;
    let chomp = "";
    let width = 0;
    for (this.at += 1; ; this.at += 1) {
      const char = this.char();
      if (char === "+" || char === "-") chomp = chomp ? reject() : char;
      else if (/\d/.test(char)) width = width || char === "0" ? reject() : Number(char);
      else break;
    }
    if (isSpace(this.char())) {
      while (isSpace(this.char())) this.at += 1;
      if (this.char() === "#") while (!isLineEnd(this.char()) && this.char() !== END) this.at += 1;
    }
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
      if (this.firstTab !== -1) reject();
      if (this.char() !== "-" || !isGap(this.char(1))) break;
      isFound = true;
      this.at += 1;
      if (this.skip(true) > 0 && this.lineIndent <= indent) {
        list.push(null);
        continue;
      }
      const { line } = this;
      this.node(indent, "block in", false, true);
      list.push(this.result);
      this.skip(true);
      if ((this.line === line || this.lineIndent > indent) && this.char() !== END) reject();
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
    const store = () => {
      this.store(map, merged, keyTag, key, value);
      keyTag = null;
      key = null;
      value = null;
    };
    while (this.char() !== END) {
      if (!isAtKey && this.firstTab !== -1) reject();
      const { line } = this;
      if ((this.char() === "?" || this.char() === ":") && isGap(this.char(1))) {
        if (this.char() === "?") {
          this.isRare = true;
          if (isAtKey) store();
          isFound = true;
          isAtKey = true;
        } else if (isAtKey) isAtKey = false;
        else reject();
        isCompact = true;
        this.at += 1;
      } else {
        const isQuoted = this.char() === '"' || this.char() === "'";
        if (!this.node(flowIndent, "flow out", false, true)) break;
        if (this.line === line) while (isSpace(this.char())) this.at += 1;
        if (this.line !== line || this.char() !== ":") {
          if (isFound) reject();
          // It was no key but the whole value.
          this.tag = tag;
          this.anchor = anchor;
          return true;
        }
        this.at += 1;
        if (!isGap(this.char())) reject();
        this.isRare ||= isQuoted;
        const [nextTag, nextKey] = [this.tag, this.result];
        if (isAtKey) store();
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
      if ((this.line === line || this.lineIndent > indent) && this.char() !== END) reject();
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

  private store(map: YamlMap, merged: Set<string>, tag: string | null, node: YamlValue, value: YamlValue): YamlMap {
    if (tag === `${TAG_PREFIX}merge`) {
      this.isRare = true;
      for (const source of Array.isArray(value) ? value : [value]) {
        if (source === null || typeof source !== "object") return reject();
        const keys = source instanceof Date ? [] : Object.keys(source);
        this.spend(keys.length);
        for (const key of keys) {
          if (Object.hasOwn(map, key)) continue;
          map[key] = (source as YamlMap)[key];
          merged.add(key);
        }
      }
      return map;
    }
    if (Array.isArray(node) && node.some(Array.isArray)) reject();
    const key = Array.isArray(node)
      ? node.map((one) => (one === null ? "" : this.keyText(one))).join(",")
      : this.keyText(node);
    if (node !== null && typeof node === "object") this.spend(key.length);
    if (!merged.has(key) && Object.hasOwn(map, key)) reject();
    // RealTimeX makes a prototype of it, whose fields it then reads.
    if (key === "__proto__") unknown();
    map[key] = value;
    merged.delete(key);
    return map;
  }

  private keyText(node: YamlValue): string {
    return isYamlMap(node) ? "[object Object]" : String(node);
  }

  private readTag(): boolean {
    if (this.char() !== "!") return false;
    this.isRare = true;
    if (this.tag !== null) reject();
    const from = this.at;
    if (this.char(1) === "<") {
      while (this.char() !== END && this.char() !== ">") this.at += 1;
      if (this.char() === END) reject();
      this.at += 1;
    } else {
      while (this.char() !== END && !isGap(this.char())) this.at += 1;
    }
    const text = this.text.slice(from, this.at);
    const verbatim = text.match(/^!<([^>]*)>$/s)?.[1];
    // The original looks for the end one character too late.
    if (verbatim === "") reject();
    const [, handle, suffix] = text.match(/^(!!|!)(.*)$/s) ?? [];
    let name = verbatim ?? suffix;
    if (verbatim === undefined && /[!,[\]{}]/.test(name)) reject();
    if (name && !TAG_NAME.test(name)) reject();
    try {
      name = decodeURIComponent(name);
    } catch {
      reject();
    }
    this.tag = verbatim !== undefined ? name : handle === "!!" ? TAG_PREFIX + name : `!${name}`;
    return true;
  }

  /** The name behind `&` or `*`. */
  private readName(mark: string): string | null {
    if (this.char() !== mark) return null;
    this.isRare = true;
    this.at += 1;
    const from = this.at;
    while (this.char() !== END && !isGap(this.char()) && !isFlowMark(this.char())) this.at += 1;
    return this.at === from ? reject() : this.text.slice(from, this.at);
  }

  private readAnchor(): boolean {
    if (this.char() !== "&") return false;
    if (this.anchor !== null) reject();
    this.anchor = this.readName("&");
    return true;
  }

  private readAlias(): boolean {
    const name = this.readName("*");
    if (name === null) return false;
    if (this.tag !== null || this.anchor !== null) reject();
    this.result = this.anchors.get(name) ?? (this.anchors.has(name) ? null : reject());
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
        if (result !== null && kind !== "scalar") reject();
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
      return Object.values(set).every((value) => value === null) ? set : reject();
    }
    if ((name === "omap" || name === "pairs") && isKind("sequence")) {
      const pairs = (Array.isArray(result) ? result : []).map((one) => {
        const entries = isYamlMap(one) ? Object.entries(one) : [];
        return entries.length === 1 ? entries[0] : reject();
      });
      if (name === "pairs") return pairs;
      return new Set(pairs.map(([key]) => key)).size === pairs.length ? (result ?? []) : reject();
    }
    const scalar = SCALARS.find(([one]) => one === name);
    if (!scalar || !isKind("scalar")) return reject();
    if (result === null) return name === "null" || name === "merge" ? null : reject();
    // On a line below its tag the value was already turned into what it stands for.
    return typeof result === "string" && scalar[1](result) ? scalar[2](result) : reject();
  }
}

/**
 * The value of a YAML text. Throws `YamlRejected` when RealTimeX rejects the text, and
 * `YamlUnknown` when that is not beyond doubt: this reader is only as good as its likeness to
 * another one, so a text it can't read has to be plain, without a rare form before the mistake.
 */
export function readYaml(text: string, isPlain = true): YamlValue {
  const reader = new YamlReader(text);
  try {
    return reader.document();
  } catch (error) {
    if (error instanceof RangeError) throw new YamlUnknown();
    if (error instanceof YamlRejected && (!isPlain || reader.isRare || reader.open > 0)) {
      throw new YamlUnknown();
    }
    throw error;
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
  const visit = (one: YamlValue): void => {
    if (typeof one === "string") add(JSON.stringify(one));
    else if (one instanceof Date) add(`date ${one.getTime()}`);
    else if (Array.isArray(one)) {
      add("[");
      for (const entry of one) {
        visit(entry);
        add(",");
      }
      add("]");
    } else if (isYamlMap(one)) {
      add("{");
      for (const key of Object.keys(one)) {
        add(`${JSON.stringify(key)}:`);
        visit(one[key]);
        add(",");
      }
      add("}");
    } else add(Object.is(one, -0) ? "-0" : String(one));
  };
  visit(value);
  return parts.join("");
}
