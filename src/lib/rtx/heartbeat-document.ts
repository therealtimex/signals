import { CronExpressionParser } from "cron-parser";
import {
  describeYaml,
  isYamlMap,
  readYaml,
  YamlRejected,
  YamlUnknown,
  type YamlMap as AnyYamlMap,
  type YamlValue,
} from "@/lib/rtx/heartbeat-yaml";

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
 * `outlineHeartbeat` reads every form (see `heartbeat-yaml.ts`), but checks none of RealTimeX's
 * rules for the fields. It is there to notice that an edit would change something, not to say
 * what RealTimeX runs.
 */

type Yaml = string | number | boolean | null | Yaml[] | YamlMap;
type YamlMap = { [key: string]: Yaml };

export interface HeartbeatTaskOutline {
  name: string;
  id: string;
  /** Everything the file says about the task, to compare two readings. */
  source: string;
}

/** What two readings of the same kind are compared by. */
export interface HeartbeatOutline {
  /** Whether every task has a name and something to do; RealTimeX rejects the file otherwise. */
  isWhole: boolean;
  /** Everything the file says about the heartbeat itself; empty when it has no such setting. */
  settings: string;
  /** Everything the block says besides its tasks, the setting included. */
  besides: string;
  tasks: HeartbeatTaskOutline[];
}

export interface HeartbeatTaskReading extends HeartbeatTaskOutline {
  /** Whether it runs on a schedule, not only when somebody starts it. */
  scheduled: boolean;
}

export interface HeartbeatReading extends HeartbeatOutline {
  enabled: boolean;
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

function plainValue(text: string): Yaml {
  if (NOT_PLAIN.test(text) || /:(?:[ \t]|$)/.test(text)) return giveUp();
  if (/^(?:~|null|Null|NULL)$/.test(text)) return null;
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (/^-?(?:0|[1-9]\d{0,14})$|^-?\d{1,9}\.\d{1,6}$/.test(text)) return Number(text);
  return CONVERTED.test(text) ? giveUp() : text;
}

const isBlank = (char: string | undefined) => char === " " || char === "\t";

function trimBlanksEnd(text: string): string {
  let end = text.length;
  while (isBlank(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

/** The text in quotes, over several lines too: one line end is a space, more are one less. */
function quotedValue(quoted: string): string {
  const newline = quoted.startsWith("'") ? "\n" : "\\n";
  const text = quoted.replace(/(?:\n[ \t]*)+/g, (gap) => {
    const count = gap.split("\n").length - 1;
    return count === 1 ? " " : newline.repeat(count - 1);
  });
  if (text.startsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  try {
    // YAML knows more escapes than JSON.
    return JSON.parse(text) as string;
  } catch {
    return giveUp();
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
): { value: string; line: string; at: number } {
  const quote = line[at];
  const parts: string[] = [];
  for (let start = at, from = at + 1; ; start = 0, from = 0) {
    const end = quotedEnd(line, from, quote);
    if (end >= 0) {
      parts.push(line.slice(start, end));
      return { value: quotedValue(parts.join("\n")), line, at: end };
    }
    // YAML drops a blank before a line end; the YAML reader of RealTimeX keeps it.
    if (isBlank(line.at(-1)) || line.endsWith("\\")) giveUp();
    parts.push(line.slice(start));
    line = more();
  }
}

function set(map: YamlMap, key: string, value: Yaml): void {
  if (key === "<<" || key === "__proto__" || Object.hasOwn(map, key)) giveUp();
  map[key] = value;
}

/** Split `key: value`, or null when the text is not an entry of a mapping. */
function splitEntry(text: string): { key: string; rest: string } | null {
  const isEnd = (colon: number) => colon + 1 >= text.length || isBlank(text[colon + 1]);
  if (text[0] === '"' || text[0] === "'") {
    const end = quotedEnd(text, 1, text[0]);
    let colon = end;
    while (isBlank(text[colon])) colon += 1;
    if (end < 0 || text[colon] !== ":" || !isEnd(colon)) return null;
    return { key: quotedValue(text.slice(0, end)), rest: text.slice(colon + 1) };
  }
  if (NOT_PLAIN.test(text)) return null;
  let colon = text.indexOf(":");
  while (colon >= 0 && !isEnd(colon)) colon = text.indexOf(":", colon + 1);
  const key = trimBlanksEnd(text.slice(0, Math.max(colon, 0)));
  if (colon < 0 || /[ \t]#/.test(key)) return null;
  return { key: String(plainValue(key)), rest: text.slice(colon + 1) };
}

/** Deeper nesting is given up on, before it exhausts the stack. */
const MAX_DEPTH = 100;

/**
 * `{ a: b }` or `[a, b]` at the start of `line`, and what stands behind it. Only
 * between entries and in quotes may it go on in a line below, which `more` gives.
 */
function readFlow(line: string, more: () => string): { value: Yaml; rest: string } {
  let at = 0;
  let lines = 0;
  let depth = 0;
  const nextLine = () => {
    lines += 1;
    return more();
  };
  const skip = () => {
    while (at >= line.length || isBlank(line[at]) || line[at] === "#") {
      if (line[at] === "#") giveUp();
      at += 1;
      if (at <= line.length) continue;
      line = nextLine();
      at = 0;
    }
  };
  const scalar = (): Yaml => {
    if (line[at] === '"' || line[at] === "'") {
      const quoted = readQuoted(line, at, nextLine);
      ({ line, at } = quoted);
      return quoted.value;
    }
    const start = at;
    for (; at < line.length && !",[]{}".includes(line[at]); at += 1) {
      if (line[at] === ":" && /^(?:[ \t,[\]{}]|$)/.test(line.slice(at + 1, at + 2))) break;
      if (line[at] === "#" && isBlank(line[at - 1])) break;
    }
    return at === start ? giveUp() : plainValue(trimBlanksEnd(line.slice(start, at)));
  };
  const node = (): Yaml => {
    if (line[at] !== "[" && line[at] !== "{") return scalar();
    depth += 1;
    if (depth > MAX_DEPTH) giveUp();
    const list: Yaml[] = [];
    const map: YamlMap = {};
    const isList = line[at] === "[";
    const close = isList ? "]" : "}";
    at += 1;
    for (skip(); line[at] !== close; skip()) {
      if (isList) {
        list.push(node());
        skip();
      } else {
        const from = lines;
        const key = String(scalar());
        let value: Yaml = null;
        skip();
        if (line[at] === ":") {
          if (lines !== from) giveUp();
          at += 1;
          skip();
          if (line[at] !== "," && line[at] !== "}") value = node();
          skip();
        }
        set(map, key, value);
      }
      if (line[at] === ",") at += 1;
      else if (line[at] !== close) giveUp();
    }
    at += 1;
    depth -= 1;
    return isList ? list : map;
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

  constructor(lines: Line[]) {
    this.lines = lines;
  }

  document(): YamlMap {
    const first = this.next();
    if (!first || splitEntry(first.text) === null) return giveUp();
    const value = this.mapping(first.indent);
    return this.next() ? giveUp() : value;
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
    for (let line = this.next(); line && line.indent >= indent; line = this.next()) {
      if (line.indent > indent || DASH.test(line.text)) return giveUp();
      const entry = splitEntry(line.text);
      if (!entry) return giveUp();
      set(map, entry.key, this.value(entry.rest, indent, true));
    }
    return map;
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
      : splitEntry(line.text) !== null
        ? this.mapping(line.indent)
        : this.value(line.text, parent, false);
    this.depth -= 1;
    return value;
  }

  private scalar(text: string, parent: number): Yaml {
    if (/^[|>]/.test(text)) return this.blockText(text, parent);
    if (/^["'[{]/.test(text)) return this.closed(text);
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
    if (parts.length === 1) return plainValue(parts[0]);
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
      const quoted = readQuoted(text, 0, more);
      value = quoted.value;
      rest = quoted.line.slice(quoted.at);
    } else {
      ({ value, rest } = readFlow(text, more));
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
const fieldName = (key: string) =>
  ALIASES[key] ?? key.replace(/-([a-z])/g, (_match, char: string) => char.toUpperCase());

function normalizeKeys(value: Yaml): Yaml {
  if (Array.isArray(value)) return value.map(normalizeKeys);
  if (value === null || typeof value !== "object") return value;
  const map: YamlMap = {};
  for (const [key, entry] of Object.entries(value)) {
    set(map, fieldName(key), normalizeKeys(entry));
  }
  return map;
}

function readMap(lines: string[], fields: Set<string>): YamlMap {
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

/** A setting as text; RealTimeX treats an empty one as not set. */
function textOf(value: Yaml | undefined): string {
  if (value === undefined || value === null) return "";
  return typeof value === "object" ? giveUp() : String(value).trim();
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

function readTask(value: Yaml): HeartbeatTaskReading {
  const task = onlyFields(value, TASK_FIELDS);
  checkBooleans(task);
  const name = textOf(task.name);
  const interval = textOf(task.interval);
  const cron = textOf(task.cron);
  const executor = textOf(task.executor).toLowerCase() || "agent";
  if (!name || (interval && cron) || !["agent", "shell"].includes(executor)) giveUp();
  const disabled = interval.toLowerCase() === "disabled";
  if (interval && !disabled) checkDuration(interval);
  if (cron) checkCron(cron);
  if (!textOf(executor === "shell" ? task.command : task.prompt)) giveUp();
  if (task.owner !== undefined) {
    const { owner } = task;
    if (owner === null || typeof owner !== "object" || Array.isArray(owner)) return giveUp();
    if (typeof owner.pluginId !== "string" || !owner.pluginId.trim()) giveUp();
  }
  const retention = task.promptArtifactRetention;
  if (retention !== undefined && retention !== "ephemeral" && retention !== "durable") giveUp();
  return {
    name,
    id: textOf(task.id),
    scheduled: Boolean(cron || (interval && !disabled)),
    source: JSON.stringify(task),
  };
}

function blockEnd(lines: string[], start: number): number {
  const heading = lines.findIndex((line, index) => index > start && HEADING_PATTERN.test(line));
  return heading < 0 ? lines.length : heading;
}

/** The lines RealTimeX reads as one YAML text, null when there are none, and all others. */
function splitFile(content: string): { block: string[] | null; rest: string[] } {
  if (Buffer.byteLength(content) > 1024 * 1024) giveUp();
  const trimmed = content.trimStart();
  if (trimmed.startsWith("---")) {
    const lines = trimmed.split("\n");
    const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (close < 0) giveUp();
    // What stands before the opening `---`, such as a byte-order mark, comes before
    // the first line below the closing one, and can hide a key there.
    const leading = content.slice(0, content.length - trimmed.length);
    const rest = (leading + lines.slice(close + 1).join("\n")).split("\n");
    return { block: lines.slice(1, close), rest };
  }
  const lines = content.split("\n");
  const start = lines.findIndex((line) => LOOSE_START_PATTERN.test(line.trim()));
  if (start < 0) return { block: null, rest: lines };
  const end = blockEnd(lines, start);
  return { block: lines.slice(start, end), rest: [...lines.slice(0, start), ...lines.slice(end)] };
}

/** The lines with the tasks when the block has no `tasks`; null when there are none. */
function findListBelow(rest: string[]): string[] | null {
  const starts = rest.flatMap((line, index) => (/^tasks\s*:/.test(line) ? [index] : []));
  if (starts.length > 1) giveUp();
  return starts.length === 0 ? null : rest.slice(starts[0], blockEnd(rest, starts[0]));
}

function read(content: string): HeartbeatReading {
  const { block, rest } = splitFile(content);
  const { tasks: listed, ...besides } = block ? readMap(block, ROOT_FIELDS) : {};
  let list = listed;
  if (list === undefined) {
    const below = findListBelow(rest);
    if (below) list = readMap(below, new Set(["tasks"])).tasks;
  }
  const enabled = readSettings(besides.heartbeat);
  if (list !== undefined && list !== null && !Array.isArray(list)) return giveUp();
  const tasks = (list ?? []).map(readTask);
  if (new Set(tasks.map((task) => task.id || task.name)).size !== tasks.length) giveUp();
  return {
    enabled,
    isWhole: true,
    settings: JSON.stringify(besides.heartbeat) ?? "",
    besides: JSON.stringify(besides),
    tasks,
  };
}

/** What RealTimeX reads in the file, or null when it rejects the file or this can't tell. */
export function readHeartbeatDocument(content: string): HeartbeatReading | null {
  try {
    return read(content);
  } catch (error) {
    // A long run of blank lines or deep nesting can take more than the stack allows.
    if (error instanceof Unreadable || error instanceof RangeError) return null;
    throw error;
  }
}

/** What JavaScript makes of a value used as text: `[a]` is `a`, and every mapping looks the same. */
function asText(value: YamlValue): string {
  // Aliases inside lists can stand for far more than the file holds.
  let budget = 256 * 1024;
  const spend = (text: string) => {
    budget -= text.length + 1;
    if (budget < 0) throw new YamlUnknown();
    return text;
  };
  const visit = (one: YamlValue): string => {
    if (Array.isArray(one)) return spend(one.map((entry) => (entry === null ? spend("") : visit(entry))).join(","));
    return spend(one !== null && typeof one === "object" ? "[object Object]" : String(one));
  };
  return visit(value);
}

function outlineTask(task: YamlValue): HeartbeatTaskOutline & { isWhole: boolean } {
  const text = (key: string) => {
    const value = isYamlMap(task) && Object.hasOwn(task, key) ? task[key] : null;
    return value ? asText(value).trim() : "";
  };
  const isShell = text("executor").toLowerCase() === "shell";
  return {
    name: text("name"),
    id: text("id"),
    source: describeYaml(task),
    isWhole: Boolean((text("name") || text("id")) && text(isShell ? "command" : "prompt")),
  };
}

/**
 * Whether a line has one of the forms that are rare in this file and easy to misjudge: an
 * anchor, alias, tag, `?`, `<<`, a key in quotes, a backslash in quotes, or a quote or bracket
 * that doesn't close on its line, or a text that keeps its blank lines (`|+`). Lines of a text
 * below `|` or `>` don't count.
 */
function hasRareLine(lines: string[]): boolean {
  let textIndent = -1;
  return lines.some((line) => {
    const start = line.match(/^\s*(?:-\s+)*/)?.[0].length ?? 0;
    if (line.trim() === "" || (textIndent >= 0 && line.search(/\S/) > textIndent)) return false;
    const opened = line.match(/(?:^|[:\s])[|>]([-+\d]*)\s*(?:#.*)?$/);
    // A text that keeps its blank lines can lose one of them to an edit.
    if (opened?.[1].includes("+")) return true;
    textIndent = opened ? start : -1;
    const text = line.slice(start).trimEnd();
    if (/^(?:\?(?:\s|$)|<<|(?:"[^"]*"|'[^']*')\s*:)/.test(text)) return true;
    const value = text.replace(/^[^\s"'#:[{][^"'#:[{]*:(?:\s+|$)/, "");
    if (/^[&*!]\S/.test(value)) return true;
    const isClosed = /^(?:"[^"\\]*"|'(?:[^']|'')*')/.test(value) || !/^["']/.test(value);
    if (!/^[[{]/.test(value)) return !isClosed;
    return /[\\&*!?]|<</.test(value) || value.split(/[[{]/).length !== value.split(/[\]}]/).length;
  });
}

/** Whether RealTimeX certainly rejects this for its fields, however readable the YAML is. */
function breaksRule(root: AnyYamlMap, tasks: YamlValue[], outlines: HeartbeatTaskOutline[]): boolean {
  const isKnown = (value: YamlValue, fields: Set<string>) =>
    isYamlMap(value) && Object.keys(value).every((key) => fields.has(fieldName(key)));
  const keys = outlines.map((task) => task.id || task.name);
  return (
    !isKnown(root, ROOT_FIELDS) ||
    !(root.heartbeat === undefined || root.heartbeat === null || isKnown(root.heartbeat, HEARTBEAT_FIELDS)) ||
    !tasks.every((task) => isKnown(task, TASK_FIELDS)) ||
    new Set(keys).size !== keys.length
  );
}

/**
 * Whether a text in quotes goes on below its line. In a file with a wrong field the quote may
 * have been left open by mistake, and then it holds tasks that nobody meant to hide in it.
 */
function hasOpenQuote(lines: string[]): boolean {
  return lines.some((line) => {
    const value = line.trim().replace(/^(?:-\s+)*(?:[^\s"'#:[{][^"'#:[{]*:\s+)?/, "");
    return /^["']/.test(value) && !/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')/.test(value);
  });
}

function outlineMap(lines: string[]): AnyYamlMap {
  // Where the file has a mistake, it must be plain which list the scout goes into.
  const keys = lines.filter((line) => /^tasks\s*:/.test(line));
  const isPlain = keys.length < 2 && !/^tasks\s+:/.test(keys[0] ?? "");
  const value = readYaml(quoteAgentHandles(lines).join("\n"), isPlain);
  // RealTimeX rejects an empty block too, but there is nothing in it that an edit could change.
  if (value === null || value instanceof Date) return {};
  return isYamlMap(value) ? value : giveUp();
}

/**
 * The same for a file with anything in it that `readHeartbeatDocument` gives up on, to compare
 * the file before and after an edit. RealTimeX may still reject what this reads, for example for
 * an unknown field. Never say on its word that something runs.
 *
 * `rejected`: RealTimeX can't read the file either, so nothing in it runs.
 * `unknown`: this can't tell, or the file has a mistake and also a rare form or a second list.
 * Whoever edits such a file may stop a task without noticing, or break it for the time when the
 * mistake is corrected.
 */
export function outlineHeartbeat(content: string): HeartbeatOutline | "rejected" | "unknown" {
  const read: string[][] = [];
  try {
    const { block, rest } = splitFile(content);
    if (block) read.push(block);
    // Below broken front matter the list may stand in the text.
    if (block && content.trimStart().startsWith("---")) {
      const start = rest.findIndex((line) => /^tasks\s*:/.test(line));
      if (start >= 0) read.push(rest.slice(start, blockEnd(rest, start)));
    }
    const { tasks: listed, ...besides } = block ? outlineMap(block) : {};
    let list = listed;
    let below: string[] | null = null;
    if (list === undefined) {
      if (rest.filter((line) => /^tasks\s*:/.test(line)).length > 1) return "unknown";
      below = findListBelow(rest);
    }
    const others = [besides];
    if (below) {
      const { tasks, ...more } = outlineMap(below);
      list = tasks;
      if (Object.keys(more).length > 0) others.push(more);
    }
    // A key RealTimeX doesn't know, such as `Heartbeat`, may be meant as the setting.
    const { "main-task": _main, mainTask: _alias, ...settings } = besides;
    const tasks = list === undefined || list === null ? [] : Array.isArray(list) ? list : [list];
    const outlines = tasks.map(outlineTask);
    const isWhole = outlines.every((task) => task.isWhole);
    const hasMistake = !isWhole || breaksRule(Object.assign({}, ...others), tasks, outlines);
    if (hasMistake && read.some(hasOpenQuote)) return "unknown";
    return {
      isWhole,
      settings: Object.keys(settings).length > 0 ? describeYaml(settings) : "",
      besides: describeYaml(others),
      tasks: outlines,
    };
  } catch (error) {
    if (error instanceof YamlUnknown || error instanceof RangeError) return "unknown";
    if (error instanceof YamlRejected || error instanceof Unreadable) {
      return read.some(hasRareLine) ? "unknown" : "rejected";
    }
    throw error;
  }
}
