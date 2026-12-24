import { CronExpressionParser } from "cron-parser";

/**
 * Reads HEARTBEAT.md as a whole, the way RealTimeX does before it runs anything
 * in it (`parseHeartbeatDesiredState`): one mistake voids the file.
 *
 * Signals ships no YAML parser, so this reads the part of YAML such a file uses
 * and gives up on the rest (anchors, tags, dates).
 * It errs one way only: a file it can read is one RealTimeX accepts, with the same
 * tasks. `npm run contract:heartbeat` holds it to that. It shares no code with the
 * line editor in `heartbeat-task-block.ts`, because it is what checks that editor.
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
  tasks: HeartbeatTaskReading[];
  /** The tasks come from a Markdown example (four spaces), read for want of a real list. */
  fromExample: boolean;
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
const NOT_PLAIN = /^(?:[\s,[\]{}#&*!|>'"%@`]|[-?:](?:[\s,[\]{}]|$))/;
/** Numbers and dates whose value differs from how they are written. */
const CONVERTED =
  /^[-+]?(?:0[box][\da-fA-F_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][-+]?\d+)?|\.[\d_]+(?:[eE][-+]?\d+)?|\.(?:inf|Inf|INF|nan|NaN|NAN))$|^\d{4}-\d\d?-\d\d?(?:(?:[Tt]|[ \t]+)\d\d?:\d\d:\d\d.*)?$/;

function plainValue(text: string): Yaml {
  if (NOT_PLAIN.test(text) || /:(?:\s|$)/.test(text)) return giveUp();
  if (/^(?:~|null|Null|NULL)$/.test(text)) return null;
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (/^-?(?:0|[1-9]\d{0,14})$|^-?\d{1,9}\.\d{1,6}$/.test(text)) return Number(text);
  return CONVERTED.test(text) ? giveUp() : text;
}

/** The text in quotes, over several lines too: one line end is a space, more are one less. */
function quotedValue(quoted: string): string {
  // YAML drops a blank before a line end; the YAML reader of RealTimeX keeps it.
  if (/[ \t]\n/.test(quoted)) giveUp();
  const newline = quoted.startsWith("'") ? "\n" : "\\n";
  const text = quoted.replace(/[ \t]*(?:\n[ \t]*)+/g, (gap) => {
    const count = gap.split("\n").length - 1;
    return count === 1 ? " " : newline.repeat(count - 1);
  });
  if (text.startsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  try {
    // YAML knows more escapes than JSON; those are given up on.
    return JSON.parse(text) as string;
  } catch {
    return giveUp();
  }
}

const QUOTED = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')/s;

function set(map: YamlMap, key: string, value: Yaml): void {
  if (key === "<<" || key === "__proto__" || Object.hasOwn(map, key)) giveUp();
  map[key] = value;
}

/** Split `key: value`, or null when the text is not an entry of a mapping. */
function splitEntry(text: string): { key: string; rest: string } | null {
  const quoted = text.match(QUOTED)?.[0];
  if (quoted) {
    const rest = text.slice(quoted.length).match(/^[ \t]*:((?:[ \t].*)?)$/s);
    return rest && { key: quotedValue(quoted), rest: rest[1] };
  }
  const plain = text.match(/^(.*?)[ \t]*:((?:[ \t].*)?)$/s);
  if (!plain || NOT_PLAIN.test(text) || /[ \t]#/.test(plain[1])) return null;
  return { key: String(plainValue(plain[1])), rest: plain[2] };
}

/** `{ a: b }` or `[a, b]` at the start of the text. Only between entries may a new line start. */
function readFlow(text: string): { value: Yaml; rest: string } {
  let at = 0;
  const skip = () => {
    while (/[ \t\n]/.test(text[at] ?? "")) at += 1;
    if (at >= text.length || text[at] === "#") giveUp();
  };
  const scalar = (): Yaml => {
    const rest = text.slice(at);
    const quoted = rest.match(QUOTED)?.[0];
    const raw = quoted ?? rest.match(/^(?:[^,[\]{}:#\n]|:(?![\s,[\]{}]|$)|(?<![ \t])#)+/)?.[0];
    if (!raw) return giveUp();
    at += raw.length;
    return quoted ? quotedValue(quoted) : plainValue(raw.replace(/[ \t]+$/, ""));
  };
  const node = (): Yaml => {
    if (text[at] === "[") {
      const list: Yaml[] = [];
      at += 1;
      for (skip(); text[at] !== "]"; skip()) {
        list.push(node());
        skip();
        if (text[at] === ",") at += 1;
        else if (text[at] !== "]") giveUp();
      }
      at += 1;
      return list;
    }
    if (text[at] !== "{") return scalar();
    const map: YamlMap = {};
    at += 1;
    for (skip(); text[at] !== "}"; skip()) {
      const key = String(scalar());
      const end = at;
      let value: Yaml = null;
      skip();
      if (text[at] === ":") {
        if (text.slice(end, at).includes("\n")) giveUp();
        at += 1;
        skip();
        if (!/[,}]/.test(text[at])) value = node();
        skip();
      }
      set(map, key, value);
      if (text[at] === ",") at += 1;
      else if (text[at] !== "}") giveUp();
    }
    at += 1;
    return map;
  };
  const value = node();
  return { value, rest: text.slice(at) };
}

interface Line {
  indent: number;
  text: string;
}

/** Block mappings, block lists and what stands in them. `parent` is the indentation of the owner. */
class BlockReader {
  private at = 0;
  private readonly lines: Line[];

  constructor(lines: Line[]) {
    this.lines = lines;
  }

  document(): YamlMap {
    const first = this.next();
    const value = first && !DASH.test(first.text) && splitEntry(first.text)
      ? this.mapping(first.indent)
      : giveUp();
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
      const entry = line.indent > indent || DASH.test(line.text) ? null : splitEntry(line.text);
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
    if (DASH.test(line.text)) return this.list(line.indent);
    return splitEntry(line.text) ? this.mapping(line.indent) : this.scalar(line.text, parent);
  }

  private scalar(text: string, parent: number): Yaml {
    if (/^[|>]/.test(text)) return this.blockText(text, parent);
    if (/^["']/.test(text)) return this.quotedText(text);
    if (/^[[{]/.test(text)) return this.flow(text);
    // Plain text goes on in deeper lines until a comment.
    const parts: string[] = [];
    let part: string | null = text;
    while (part !== null) {
      const comment = part.search(/[ \t]#/);
      parts.push((comment < 0 ? part : part.slice(0, comment)).replace(/[ \t]+$/, ""));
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
    if (NOT_PLAIN.test(text) || parts.some((one) => /:(?:\s|$)/.test(one))) return giveUp();
    return parts.join(" ");
  }

  private flow(start: string): Yaml {
    let text = start;
    for (let more = 0; ; more += 1) {
      this.at += 1;
      try {
        const { value, rest } = readFlow(text);
        return NOTHING_MORE.test(rest) ? value : giveUp();
      } catch (error) {
        // It may end further down.
        const line = this.lines[this.at];
        if (!line || more === 50 || /^(?:---|\.\.\.)/.test(line.text)) throw error;
        text += `\n${line.text}`;
      }
    }
  }

  private quotedText(start: string): string {
    let text = start;
    for (;;) {
      this.at += 1;
      const quoted = text.match(QUOTED)?.[0];
      if (quoted) {
        return NOTHING_MORE.test(text.slice(quoted.length)) ? quotedValue(quoted) : giveUp();
      }
      const line = this.lines[this.at];
      if (!line || /^(?:---|\.\.\.)/.test(line.text) || /\\$/.test(text)) return giveUp();
      text += `\n${line.text}`;
    }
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
    const indent = line.length - line.trimStart().length;
    if (block !== null) {
      if (!line.trim() || indent > block) return line;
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

function readMap(lines: string[], fields: Set<string>): YamlMap {
  const reader = new BlockReader(
    quoteAgentHandles(lines)
      .join("\n")
      .replace(/^\ufeff/, "")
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

function readSettings(value: Yaml | undefined): boolean {
  if (value === undefined || value === null) return false;
  const settings = onlyFields(value, HEARTBEAT_FIELDS);
  checkBooleans(settings);
  for (const key of ["every", "checkInterval"]) {
    const text = textOf(settings[key]);
    if (text) checkDuration(text);
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: textOf(settings.timezone) || "UTC" });
  } catch {
    giveUp();
  }
  if (settings.activeHours !== undefined && settings.activeHours !== null) {
    const { start, end } = onlyFields(settings.activeHours, new Set(["start", "end"]));
    if (!/^(?:(?:[01]\d|2[0-3]):[0-5]\d)?$/.test(textOf(start))) giveUp();
    if (!/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)?$/.test(textOf(end))) giveUp();
  }
  return settings.enabled === true;
}

function readTask(value: Yaml): HeartbeatTaskReading & { key: string } {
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
    scheduled: Boolean(cron || (interval && !disabled)),
    source: JSON.stringify(task),
    key: textOf(task.id) || name,
  };
}

function blockEnd(lines: string[], start: number): number {
  const heading = lines.findIndex((line, index) => index > start && HEADING_PATTERN.test(line));
  return heading < 0 ? lines.length : heading;
}

function read(content: string): HeartbeatReading {
  // Control characters.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffe\uffff]/.test(content)) giveUp();
  if (Buffer.byteLength(content) > 1024 * 1024) giveUp();

  let document: YamlMap | null = null;
  let rest: string[];
  let fromExample = false;
  if (content.trimStart().startsWith("---")) {
    const lines = content.trimStart().split("\n");
    const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (close < 0) giveUp();
    document = readMap(lines.slice(1, close), ROOT_FIELDS);
    rest = lines.slice(close + 1);
  } else {
    const lines = content.split("\n");
    const start = lines.findIndex((line) => LOOSE_START_PATTERN.test(line.trim()));
    if (start < 0) return { enabled: false, tasks: [], fromExample };
    const end = blockEnd(lines, start);
    document = readMap(lines.slice(start, end), ROOT_FIELDS);
    rest = [...lines.slice(0, start), ...lines.slice(end)];
    fromExample = /^ {4}/.test(lines[start]);
  }

  // A block without `tasks` leaves them to one in the text.
  let list = document.tasks;
  if (list === undefined) {
    const starts = rest.flatMap((line, index) => (/^tasks\s*:/.test(line) ? [index] : []));
    if (starts.length > 1) giveUp();
    if (starts.length === 1) {
      const [start] = starts;
      list = readMap(rest.slice(start, blockEnd(rest, start)), new Set(["tasks"])).tasks;
    }
  }
  const enabled = readSettings(document.heartbeat);
  if (list === undefined || list === null) return { enabled, tasks: [], fromExample };
  if (!Array.isArray(list)) return giveUp();
  const tasks = list.map(readTask);
  if (new Set(tasks.map((task) => task.key)).size !== tasks.length) giveUp();
  return {
    enabled,
    tasks: tasks.map(({ name, scheduled, source }) => ({ name, scheduled, source })),
    fromExample,
  };
}

/** What RealTimeX reads in the file, or null when it rejects the file or this can't tell. */
export function readHeartbeatDocument(content: string): HeartbeatReading | null {
  try {
    return read(content);
  } catch (error) {
    if (error instanceof Unreadable) return null;
    throw error;
  }
}
