import { CronExpressionParser } from "cron-parser";

/**
 * Reads HEARTBEAT.md as a whole, the way RealTimeX does before it runs anything
 * in it (`parseHeartbeatDesiredState`): one mistake voids the file.
 *
 * Signals ships no YAML parser, so this reads the part of YAML such a file uses
 * and gives up on the rest (anchors, tags, dates).
 *
 * A file may have 1 MB and is read on every deploy, so every line is gone over a
 * fixed number of times. No pattern here may start again at each blank of a run.
 * It errs one way only: a file it can read is one RealTimeX accepts, with the same
 * tasks. `npm run contract:heartbeat` holds it to that. It shares no code with the
 * line editor in `heartbeat-task-block.ts`, because it is what checks that editor.
 *
 * `readHeartbeatRoughly` also reads most of the forms given up on. It is good enough to notice
 * that an edit would change something, not to say what RealTimeX runs.
 */

type Yaml = string | number | boolean | null | Yaml[] | YamlMap;
type YamlMap = { [key: string]: Yaml };

export interface HeartbeatTaskReading {
  name: string;
  /** Whether it runs on a schedule, not only when somebody starts it. */
  scheduled: boolean;
  /** Everything the file says about the task, to compare two readings. */
  source: string;
}

export interface HeartbeatReading {
  enabled: boolean;
  /** Everything the file says about the heartbeat itself, to compare two readings. */
  settings: string;
  tasks: HeartbeatTaskReading[];
}

/** RealTimeX ends a block outside front matter at such a line, also when it is meant as a comment. */
export const HEADING_PATTERN = /^#{1,6}\s+/;

/** The first line RealTimeX takes for the block when there is no front matter, trimmed. */
export const LOOSE_START_PATTERN = /^(heartbeat|main-task|mainTask|tasks)\s*:/;

class Unreadable extends Error {}

function giveUp(): never {
  throw new Unreadable();
}

const BLANK = /^[ \t]*$/;
const DASH = /^-(?:[ \t]|$)/;
/** What may follow a value on its line. */
const NOTHING_MORE = /^[ \t]*(?:#|$)/;
/** Characters that can't start plain text. */
const NOT_PLAIN = /^(?:[ \t,[\]{}#&*!|>'"%@`]|[-?:](?:[ \t,[\]{}]|$))/;
/** Numbers and dates whose value differs from how they are written. */
const CONVERTED =
  /^[-+]?(?:0[box][\da-fA-F_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][-+]?\d+)?|\.[\d_]+(?:[eE][-+]?\d+)?|\.(?:inf|Inf|INF|nan|NaN|NAN))$|^\d{4}-\d\d?-\d\d?(?:(?:[Tt]|[ \t]+)\d\d?:\d\d:\d\d.*)?$/;

/** What only the rough reading knows: the values that have an anchor. */
class Rough {
  private readonly anchors = new Map<string, Yaml>();
  /** Aliases of aliases can stand for far more text than the file has. */
  private budget = 1024 * 1024;

  /** Keep what `read` gives under the anchor among its `properties`, if there is one. */
  define(properties: string, read: () => Yaml): Yaml {
    const anchor = properties.match(/&(\S+)/)?.[1];
    if (!anchor) return read();
    // A mapping merged into itself adds nothing.
    this.anchors.set(anchor, {});
    const value = read();
    this.anchors.set(anchor, value);
    return value;
  }

  resolve(alias: string): Yaml {
    const value = this.anchors.get(alias);
    if (value === undefined) return giveUp();
    this.budget -= JSON.stringify(value).length;
    return this.budget < 0 ? giveUp() : value;
  }
}

/** The anchor and tag before a value or a key. */
const PROPERTIES = /^(?:(?:!<[^\s>]*>|[&!][^\s,[\]{}]*)(?:[ \t]+|$))+/;

function plainValue(text: string, rough: Rough | null): Yaml {
  if (NOT_PLAIN.test(text) || /:(?:[ \t]|$)/.test(text)) return giveUp();
  if (/^(?:~|null|Null|NULL)$/.test(text)) return null;
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (/^-?(?:0|[1-9]\d{0,14})$|^-?\d{1,9}\.\d{1,6}$/.test(text)) return Number(text);
  return CONVERTED.test(text) && !rough ? giveUp() : text;
}

const isBlank = (char: string | undefined) => char === " " || char === "\t";

function trimBlanksEnd(text: string): string {
  let end = text.length;
  while (isBlank(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

const ESCAPES: Record<string, string> = {
  "0": "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r",
  e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\x85", _: "\xa0", L: "\u2028", P: "\u2029",
};

function unescapeQuoted(text: string): string {
  return text.slice(1, -1).replace(
    /\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8})|([^]))/g,
    (_match, two?: string, four?: string, eight?: string, char?: string) => {
      if (char !== undefined) return ESCAPES[char] ?? giveUp();
      const code = parseInt(two ?? four ?? eight ?? "", 16);
      return code > 0x10ffff ? giveUp() : String.fromCodePoint(code);
    },
  );
}

/** The text in quotes, over several lines too: one line end is a space, more are one less. */
function quotedValue(quoted: string, rough: Rough | null): string {
  const newline = quoted.startsWith("'") ? "\n" : "\\n";
  // A backslash at the end of a line joins it with the next one.
  const joined = quoted.startsWith("'")
    ? quoted
    : quoted.replace(/\\(?:(?:\n[ \t]*)+|[^])/g, (match) => (match[1] === "\n" ? "" : match));
  const text = joined.replace(/(?:\n[ \t]*)+/g, (gap) => {
    const count = gap.split("\n").length - 1;
    return count === 1 ? " " : newline.repeat(count - 1);
  });
  if (text.startsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  try {
    // YAML knows more escapes than JSON.
    return JSON.parse(text) as string;
  } catch {
    return rough ? unescapeQuoted(text) : giveUp();
  }
}

/** The index behind the closing quote, looked for from `from` on, or -1. */
function quotedEnd(text: string, from: number, quote: string): number {
  for (let at = from; at < text.length; at += 1) {
    if (quote === '"' && text[at] === "\\") at += 1;
    else if (text[at] === quote) {
      if (quote === '"' || text[at + 1] !== quote) return at + 1;
      at += 1;
    }
  }
  return -1;
}

/** The quoted text that opens at `at`; `more` gives the lines below, where it may end. */
function readQuoted(
  line: string,
  at: number,
  more: () => string,
  rough: Rough | null,
): { value: string; line: string; at: number } {
  const quote = line[at];
  const parts: string[] = [];
  for (let start = at, from = at + 1; ; start = 0, from = 0) {
    const end = quotedEnd(line, from, quote);
    if (end >= 0) {
      parts.push(line.slice(start, end));
      return { value: quotedValue(parts.join("\n"), rough), line, at: end };
    }
    // YAML drops a blank before a line end; the YAML reader of RealTimeX keeps it.
    if (!rough && (isBlank(line.at(-1)) || line.endsWith("\\"))) giveUp();
    parts.push(line.slice(start));
    line = more();
  }
}

function set(map: YamlMap, key: string, value: Yaml): void {
  if (key === "<<" || key === "__proto__" || Object.hasOwn(map, key)) giveUp();
  map[key] = value;
}

/** Add what stands behind `<<`; the mapping's own keys and the first source win. */
function merge(map: YamlMap, sources: Yaml[]): YamlMap {
  for (const source of sources.flat()) {
    if (source === null || typeof source !== "object" || Array.isArray(source)) return giveUp();
    for (const [key, value] of Object.entries(source)) {
      if (!Object.hasOwn(map, key)) set(map, key, value);
    }
  }
  return map;
}

/** Split `key: value`, or null when the text is not an entry of a mapping. */
function splitEntry(text: string, rough: Rough | null): { key: string; rest: string } | null {
  if (rough && /^[&!]/.test(text)) {
    const properties = text.match(PROPERTIES)?.[0];
    const entry = properties ? splitEntry(text.slice(properties.length), rough) : null;
    if (entry) rough.define(properties ?? "", () => entry.key);
    return entry;
  }
  if (rough && text.startsWith("*")) {
    const alias = text.match(/^\*(\S+)[ \t]+:(?=[ \t]|$)/);
    return alias && { key: asText(rough.resolve(alias[1])), rest: text.slice(alias[0].length) };
  }
  const isEnd = (colon: number) => colon + 1 >= text.length || isBlank(text[colon + 1]);
  if (text[0] === '"' || text[0] === "'") {
    const end = quotedEnd(text, 1, text[0]);
    let colon = end;
    while (isBlank(text[colon])) colon += 1;
    if (end < 0 || text[colon] !== ":" || !isEnd(colon)) return null;
    return { key: quotedValue(text.slice(0, end), rough), rest: text.slice(colon + 1) };
  }
  if (NOT_PLAIN.test(text)) return null;
  let colon = text.indexOf(":");
  while (colon >= 0 && !isEnd(colon)) colon = text.indexOf(":", colon + 1);
  const key = trimBlanksEnd(text.slice(0, Math.max(colon, 0)));
  if (colon < 0 || /[ \t]#/.test(key)) return null;
  return { key: String(plainValue(key, rough)), rest: text.slice(colon + 1) };
}

const EXPLICIT_KEY = /^\?(?:[ \t]|$)/;

/** Deeper nesting is given up on, before it exhausts the stack. */
const MAX_DEPTH = 100;

/**
 * `{ a: b }` or `[a, b]` at the start of `line`, and what stands behind it. Only
 * between entries and in quotes may it go on in a line below, which `more` gives.
 */
function readFlow(
  line: string,
  more: () => string,
  rough: Rough | null,
): { value: Yaml; rest: string } {
  let at = 0;
  let lines = 0;
  let depth = 0;
  const nextLine = () => {
    lines += 1;
    return more();
  };
  const skip = () => {
    while (at >= line.length || isBlank(line[at]) || line[at] === "#") {
      if (line[at] === "#") at = rough ? line.length : giveUp();
      at += 1;
      if (at <= line.length) continue;
      line = nextLine();
      at = 0;
    }
  };
  /** The value `read` finds behind an anchor or a tag, or without one. */
  const withProperties = (read: () => Yaml): Yaml => {
    if (!rough || (line[at] !== "&" && line[at] !== "!")) return read();
    const properties = line.slice(at).match(PROPERTIES)?.[0] ?? giveUp();
    at += properties.length;
    skip();
    return rough.define(properties, () => (",]}".includes(line[at]) ? null : read()));
  };
  const scalar = (): Yaml => {
    if (rough && line[at] === "*") {
      const alias = line.slice(at + 1).match(/^[^\s,[\]{}]+/)?.[0] ?? giveUp();
      at += 1 + alias.length;
      return rough.resolve(alias);
    }
    if (line[at] === '"' || line[at] === "'") {
      const quoted = readQuoted(line, at, nextLine, rough);
      ({ line, at } = quoted);
      return quoted.value;
    }
    const start = at;
    for (; at < line.length && !",[]{}".includes(line[at]); at += 1) {
      if (line[at] === ":" && /^(?:[ \t,[\]{}]|$)/.test(line.slice(at + 1, at + 2))) break;
      if (line[at] === "#" && isBlank(line[at - 1])) break;
    }
    return at === start ? giveUp() : plainValue(trimBlanksEnd(line.slice(start, at)), rough);
  };
  const node = (): Yaml => {
    if (line[at] !== "[" && line[at] !== "{") return scalar();
    depth += 1;
    if (depth > MAX_DEPTH) giveUp();
    const list: Yaml[] = [];
    const map: YamlMap = {};
    const merged: Yaml[] = [];
    const isList = line[at] === "[";
    const close = isList ? "]" : "}";
    at += 1;
    for (skip(); line[at] !== close; skip()) {
      if (isList) {
        list.push(withProperties(node));
        skip();
      } else {
        const from = lines;
        const key = asText(withProperties(rough ? node : scalar));
        let value: Yaml = null;
        skip();
        if (line[at] === ":") {
          if (lines !== from) giveUp();
          at += 1;
          skip();
          if (line[at] !== "," && line[at] !== "}") value = withProperties(node);
          skip();
        }
        if (rough && key === "<<") merged.push(value);
        else set(map, key, value);
      }
      if (line[at] === ",") at += 1;
      else if (line[at] !== close) giveUp();
    }
    at += 1;
    depth -= 1;
    return isList ? list : merge(map, merged);
  };
  const value = node();
  return { value, rest: line.slice(at) };
}

interface Line {
  indent: number;
  text: string;
}

/** Block mappings, block lists and what stands in them. `parent` is the indentation of the owner. */
class BlockReader {
  private at = 0;
  private depth = 0;
  private readonly lines: Line[];
  private readonly rough: Rough | null;

  constructor(lines: Line[], rough: Rough | null) {
    this.lines = lines;
    this.rough = rough;
  }

  document(): YamlMap {
    const first = this.next();
    if (!first || DASH.test(first.text)) return giveUp();
    const value = this.isEntry(first.text)
      ? this.mapping(first.indent)
      : this.rough
        ? this.node(first, -1)
        : giveUp();
    if (this.next() || value === null || typeof value !== "object" || Array.isArray(value)) {
      return giveUp();
    }
    return value;
  }

  private isEntry(text: string): boolean {
    return splitEntry(text, this.rough) !== null || (this.rough !== null && EXPLICIT_KEY.test(text));
  }

  /** The key behind `?`; its value stands behind a `:` below it. */
  private explicitEntry(text: string, indent: number): { key: string; value: Yaml } {
    const key = asText(this.value(text.slice(1), indent, false));
    const line = this.next();
    if (!line || line.indent !== indent || !/^:(?:[ \t]|$)/.test(line.text)) return { key, value: null };
    return { key, value: this.value(line.text.slice(1), indent, true) };
  }

  /** The next line that is neither blank nor a comment. */
  private next(): Line | null {
    while (this.at < this.lines.length) {
      const line = this.lines[this.at];
      if (!BLANK.test(line.text) && !/^[ \t]*#/.test(line.text)) {
        return line.text.startsWith("\t") ? giveUp() : line;
      }
      this.at += 1;
    }
    return null;
  }

  private mapping(indent: number): YamlMap {
    const map: YamlMap = {};
    const merged: Yaml[] = [];
    for (let line = this.next(); line && line.indent >= indent; line = this.next()) {
      if (line.indent > indent || DASH.test(line.text)) return giveUp();
      if (this.rough && EXPLICIT_KEY.test(line.text)) {
        const { key, value } = this.explicitEntry(line.text, indent);
        set(map, key, value);
        continue;
      }
      const entry = splitEntry(line.text, this.rough);
      if (!entry) return giveUp();
      const value = this.value(entry.rest, indent, true);
      if (this.rough && entry.key === "<<") merged.push(value);
      else set(map, entry.key, value);
    }
    return merge(map, merged);
  }

  private list(indent: number): Yaml[] {
    const list: Yaml[] = [];
    for (let line = this.next(); line && line.indent >= indent; line = this.next()) {
      if (line.indent > indent) return giveUp();
      // The owner decides whether anything else may follow at this indentation.
      if (!DASH.test(line.text)) break;
      const rest = line.text.slice(1);
      if (NOTHING_MORE.test(rest)) {
        const value = this.value(rest, indent, false);
        // RealTimeX's YAML reader takes a dash further left for the next entry of this list.
        const below = value === null ? this.next() : null;
        if (below && below.indent < indent && DASH.test(below.text)) return giveUp();
        list.push(value);
        continue;
      }
      // `- name: x` starts a mapping where `name` stands.
      const text = rest.replace(/^ +/, "");
      const inner = { indent: indent + 1 + rest.length - text.length, text };
      this.lines[this.at] = inner;
      list.push(this.node(inner, indent));
    }
    return list;
  }

  /** The value behind `key:` or `-`, on the same line or below it. */
  private value(rest: string, parent: number, listAtParent: boolean): Yaml {
    const properties = this.rough && rest.replace(/^[ \t]+/, "").match(PROPERTIES)?.[0];
    if (this.rough && properties) {
      const behind = rest.replace(/^[ \t]+/, "").slice(properties.length);
      return this.rough.define(properties, () => this.value(behind, parent, listAtParent));
    }
    if (!NOTHING_MORE.test(rest)) return this.scalar(rest.replace(/^[ \t]+/, ""), parent);
    this.at += 1;
    const below = this.next();
    if (!below || below.indent < parent) return null;
    if (below.indent === parent && !(listAtParent && DASH.test(below.text))) return null;
    return this.node(below, parent);
  }

  private node(line: Line, parent: number): Yaml {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) return giveUp();
    const value = DASH.test(line.text)
      ? this.list(line.indent)
      : this.isEntry(line.text)
        ? this.mapping(line.indent)
        : this.value(line.text, parent, false);
    this.depth -= 1;
    return value;
  }

  private scalar(text: string, parent: number): Yaml {
    if (/^[|>]/.test(text)) return this.blockText(text, parent);
    if (/^["'[{]/.test(text)) return this.closed(text);
    const alias = this.rough && text.match(/^\*(\S+)[ \t]*(?:$|[ \t]#)/);
    if (this.rough && alias) {
      this.at += 1;
      return this.rough.resolve(alias[1]);
    }
    // Plain text goes on in deeper lines until a comment.
    const parts: string[] = [];
    let part: string | null = text;
    while (part !== null) {
      const comment = part.search(/[ \t]#/);
      parts.push(trimBlanksEnd(comment < 0 ? part : part.slice(0, comment)));
      this.at += 1;
      part = null;
      if (comment >= 0) break;
      let below = this.at;
      while (below < this.lines.length && BLANK.test(this.lines[below].text)) below += 1;
      const line = this.lines[below];
      if (line && line.indent > parent && !/^[ \t]*#/.test(line.text)) {
        this.at = below;
        part = line.text.replace(/^[ \t]+/, "");
      }
    }
    if (parts.length === 1) return plainValue(parts[0], this.rough);
    if (NOT_PLAIN.test(text) || parts.some((one) => /:(?:[ \t]|$)/.test(one))) return giveUp();
    return parts.join(" ");
  }

  /** A value with an end of its own, in quotes or brackets, which may stand in a line below. */
  private closed(text: string): Yaml {
    const more = () => {
      this.at += 1;
      const line = this.lines[this.at];
      return !line || /^(?:---|\.\.\.)/.test(line.text) ? giveUp() : line.text;
    };
    let value: Yaml;
    let rest: string;
    if (/^["']/.test(text)) {
      const quoted = readQuoted(text, 0, more, this.rough);
      value = quoted.value;
      rest = quoted.line.slice(quoted.at);
    } else {
      ({ value, rest } = readFlow(text, more, this.rough));
    }
    this.at += 1;
    return NOTHING_MORE.test(rest) ? value : giveUp();
  }

  /** `|` and `>`. The line ends of folded text are kept: nothing here depends on them. */
  private blockText(header: string, parent: number): string {
    const style = header.match(/^[|>](?:([+-]?)([1-9]?)|([1-9])([+-]))(?:[ \t]*|[ \t]+#.*)$/s);
    if (!style) return giveUp();
    const chomp = style[1] || style[4];
    const width = Number(style[2] || style[3] || 0);
    let indent = parent + (width || 1);
    let known = width > 0;
    let blanks = 0;
    const content: string[] = [];
    for (this.at += 1; this.at < this.lines.length; this.at += 1) {
      const line = this.lines[this.at];
      const spaces = known ? Math.min(line.indent, indent) : line.indent;
      if (!known) indent = Math.max(indent, spaces);
      if (spaces === line.indent && line.text === "") {
        blanks += 1;
        continue;
      }
      if (spaces < indent) break;
      known = true;
      content.push(...Array<string>(blanks).fill(""), " ".repeat(line.indent - spaces) + line.text);
      blanks = 0;
    }
    if (content.length === 0) return chomp === "+" ? "\n".repeat(blanks) : "";
    return content.join("\n") + (chomp === "-" ? "" : "\n".repeat(chomp === "+" ? 1 + blanks : 1));
  }
}

/** RealTimeX puts `agent: @name` in quotes first; plain text can't start with `@`. */
function quoteAgentHandles(lines: string[]): string[] {
  let block: number | null = null;
  return lines.map((line) => {
    if (!line.trim()) return line;
    const indent = line.length - line.trimStart().length;
    if (block !== null) {
      if (indent > block) return line;
      block = null;
    }
    if (/^[^#]*:\s*[>|][-+]?\s*(?:#.*)?$/.test(line.trim())) {
      block = indent;
      return line;
    }
    return line.replace(
      /^(\s*agent\s*:\s*)(@[^\s#]+)(\s*(?:#.*)?)$/,
      (_match, prefix: string, handle: string, suffix: string) =>
        `${prefix}${JSON.stringify(handle)}${suffix}`,
    );
  });
}

/** Keys RealTimeX reads as one; it also turns `a-b` into `aB`. */
const ALIASES: Record<string, string> = { "auto-pilot": "autoPilotEnabled" };

function normalizeKeys(value: Yaml): Yaml {
  if (Array.isArray(value)) return value.map(normalizeKeys);
  if (value === null || typeof value !== "object") return value;
  const map: YamlMap = {};
  for (const [key, entry] of Object.entries(value)) {
    set(
      map,
      ALIASES[key] ?? key.replace(/-([a-z])/g, (_match, char: string) => char.toUpperCase()),
      normalizeKeys(entry),
    );
  }
  return map;
}

function readMap(lines: string[], fields: Set<string>, isRough: boolean): YamlMap {
  const text = quoteAgentHandles(lines).join("\n");
  // Control characters. RealTimeX takes them in the text around the block.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffe\uffff]/.test(text)) giveUp();
  const reader = new BlockReader(
    text
      .replace(/^\ufeff/, "")
      // The end of the last line begins no other one.
      .replace(/(?:\r\n?|\n)$/, "")
      .split(/\r\n?|\n/)
      .map((line) => {
        const indent = line.match(/^ */)?.[0].length ?? 0;
        return { indent, text: line.slice(indent) };
      }),
    isRough ? new Rough() : null,
  );
  return onlyFields(normalizeKeys(reader.document()), fields);
}

function onlyFields(value: Yaml, fields: Set<string>): YamlMap {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return giveUp();
  return Object.keys(value).every((key) => fields.has(key)) ? value : giveUp();
}

const ROOT_FIELDS = new Set(["heartbeat", "mainTask", "tasks"]);
const BOOLEAN_FIELDS = [
  "enabled",
  "default",
  "autoPilotEnabled",
  "resumeSession",
  "autoCloseTerminalOnStop",
  "useProvidedThreadSlug",
  "directPrompt",
];
const HEARTBEAT_FIELDS = new Set(
  (
    "enabled every checkInterval timezone activeHours agent llmProvider llmModel autoPilotEnabled " +
    "resumeSession autoCloseTerminalOnStop customInstructions executor shell"
  ).split(" "),
);
const TASK_FIELDS = new Set(
  (
    "id name default interval cron executor command cwd timeout agent agentType agentProvider " +
    "provider model runtimeOptions runtimeOptionValues preferredSkills skills prompt threadId " +
    "threadSlug useProvidedThreadSlug directPrompt resumeSession autoCloseTerminalOnStop owner " +
    "promptArtifactCategory promptArtifactRetention"
  ).split(" "),
);

/** What JavaScript makes of a value used as text: `[a]` is `a`, and every mapping looks the same. */
function asText(value: Yaml): string {
  if (Array.isArray(value)) return value.map((one) => (one === null ? "" : asText(one))).join(",");
  return value !== null && typeof value === "object" ? "[object Object]" : String(value);
}

/** A setting as text; RealTimeX treats an empty one as not set. */
function textOf(value: Yaml | undefined, isRough = false): string {
  if (value === undefined || value === null) return "";
  return typeof value === "object" && !isRough ? giveUp() : asText(value).trim();
}

function checkBooleans(map: YamlMap): void {
  for (const key of BOOLEAN_FIELDS) {
    if (map[key] !== undefined && typeof map[key] !== "boolean") giveUp();
  }
}

function checkDuration(text: string): void {
  if (!/^(?:\d+d)?(?:\d+h)?(?:\d+m)?$/i.test(text) || !/[1-9]/.test(text)) giveUp();
}

function checkCron(text: string): void {
  if (/^@(?:yearly|monthly|weekly|daily|hourly)$/.test(text)) return;
  // The parser here is newer than RealTimeX's and also knows `H`.
  if (!/^[\d*/,\-A-Za-z ]+$/.test(text) || /(?:^|[^A-Za-z])H/i.test(text)) giveUp();
  if (text.split(/ +/).length > 6) giveUp();
  try {
    CronExpressionParser.parse(text, { tz: "UTC" });
  } catch {
    giveUp();
  }
}

function checkTimeZone(name: string): void {
  // RealTimeX's date library knows these besides the names of zones.
  if (/^(?:default|local|system|utc[-+]\d{1,2}(?::\d{2})?)$/i.test(name)) return;
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
  } catch {
    giveUp();
  }
}

function readSettings(value: Yaml | undefined): boolean {
  if (value === undefined || value === null) return false;
  const settings = onlyFields(value, HEARTBEAT_FIELDS);
  checkBooleans(settings);
  for (const key of ["every", "checkInterval"]) {
    const text = textOf(settings[key]);
    if (text) checkDuration(text);
  }
  checkTimeZone(textOf(settings.timezone) || "UTC");
  if (settings.activeHours !== undefined && settings.activeHours !== null) {
    const { start, end } = onlyFields(settings.activeHours, new Set(["start", "end"]));
    if (!/^(?:(?:[01]\d|2[0-3]):[0-5]\d)?$/.test(textOf(start))) giveUp();
    if (!/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)?$/.test(textOf(end))) giveUp();
  }
  return settings.enabled === true;
}

function readTask(value: Yaml, isRough: boolean): HeartbeatTaskReading & { key: string } {
  const task = onlyFields(value, TASK_FIELDS);
  checkBooleans(task);
  const text = (setting: Yaml | undefined) => textOf(setting, isRough);
  const name = text(task.name);
  const interval = text(task.interval);
  const cron = text(task.cron);
  const executor = text(task.executor).toLowerCase() || "agent";
  if (!name || (interval && cron) || !["agent", "shell"].includes(executor)) giveUp();
  const disabled = interval.toLowerCase() === "disabled";
  if (interval && !disabled) checkDuration(interval);
  if (cron && !isRough) checkCron(cron);
  if (!text(executor === "shell" ? task.command : task.prompt)) giveUp();
  if (task.owner !== undefined) {
    const { owner } = task;
    if (owner === null || typeof owner !== "object" || Array.isArray(owner)) return giveUp();
    if (typeof owner.pluginId !== "string" || !owner.pluginId.trim()) giveUp();
  }
  const retention = task.promptArtifactRetention;
  if (retention !== undefined && retention !== "ephemeral" && retention !== "durable") giveUp();
  return {
    name,
    scheduled: Boolean(cron || (interval && !disabled)),
    source: JSON.stringify(task),
    key: text(task.id) || name,
  };
}

function blockEnd(lines: string[], start: number): number {
  const heading = lines.findIndex((line, index) => index > start && HEADING_PATTERN.test(line));
  return heading < 0 ? lines.length : heading;
}

function read(content: string, isRough: boolean): HeartbeatReading {
  if (Buffer.byteLength(content) > 1024 * 1024) giveUp();

  let document: YamlMap | null = null;
  let rest: string[];
  if (content.trimStart().startsWith("---")) {
    const trimmed = content.trimStart();
    const lines = trimmed.split("\n");
    const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (close < 0) giveUp();
    document = readMap(lines.slice(1, close), ROOT_FIELDS, isRough);
    // What stands before the opening `---`, such as a byte-order mark, comes before
    // the first line below the closing one, and can hide a key there.
    const leading = content.slice(0, content.length - trimmed.length);
    rest = (leading + lines.slice(close + 1).join("\n")).split("\n");
  } else {
    const lines = content.split("\n");
    const start = lines.findIndex((line) => LOOSE_START_PATTERN.test(line.trim()));
    if (start < 0) return { enabled: false, settings: "", tasks: [] };
    const end = blockEnd(lines, start);
    document = readMap(lines.slice(start, end), ROOT_FIELDS, isRough);
    rest = [...lines.slice(0, start), ...lines.slice(end)];
  }

  // A block without `tasks` leaves them to one in the text.
  let list = document.tasks;
  if (list === undefined) {
    const starts = rest.flatMap((line, index) => (/^tasks\s*:/.test(line) ? [index] : []));
    if (starts.length > 1) giveUp();
    if (starts.length === 1) {
      const [start] = starts;
      const block = rest.slice(start, blockEnd(rest, start));
      list = readMap(block, new Set(["tasks"]), isRough).tasks;
    }
  }
  const enabled = readSettings(document.heartbeat);
  const settings = JSON.stringify(document.heartbeat) ?? "";
  if (list === undefined || list === null) return { enabled, settings, tasks: [] };
  if (!Array.isArray(list)) return giveUp();
  const tasks = list.map((task) => readTask(task, isRough));
  if (new Set(tasks.map((task) => task.key)).size !== tasks.length) giveUp();
  return {
    enabled,
    settings,
    tasks: tasks.map(({ name, scheduled, source }) => ({ name, scheduled, source })),
  };
}

function readOrNull(content: string, isRough: boolean): HeartbeatReading | null {
  try {
    return read(content, isRough);
  } catch (error) {
    // Aliases of aliases can nest deeper than the stack allows.
    if (error instanceof Unreadable || error instanceof RangeError) return null;
    throw error;
  }
}

/** What RealTimeX reads in the file, or null when it rejects the file or this can't tell. */
export function readHeartbeatDocument(content: string): HeartbeatReading | null {
  return readOrNull(content, false);
}

/**
 * The same with anchors, tags, merged keys, dates and rare escapes, to compare a file before
 * and after an edit. Never say on its word that something runs.
 */
export function readHeartbeatRoughly(content: string): HeartbeatReading | null {
  return readOrNull(content, true);
}
