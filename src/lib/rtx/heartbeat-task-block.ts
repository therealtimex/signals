import {
  findDoubtfulClose,
  HEADING_PATTERN,
  isTaskField,
  LOOSE_START_PATTERN,
  readHeartbeat,
  type HeartbeatFile,
  type HeartbeatMistake,
  type HeartbeatReading,
} from "@/lib/rtx/heartbeat-document";
import { isDue, placeOf, readSchedule, toSchedule, type ScheduledTask } from "@/lib/rtx/heartbeat-scheduler";

export interface HeartbeatShellTask {
  name: string;
  interval?: string | null;
  cron?: string | null;
  executor: "shell";
  command: string;
  cwd?: string | null;
  timeout?: string | number | null;
}

export const HEARTBEAT_FILENAME = "HEARTBEAT.md";

const TASKS_HEADER = "tasks:";

/**
 * RealTimeX locates the block with `/^tasks\s*:\s*$/` and reads until the next
 * markdown heading, so the emitted key must sit at column 0 with nothing after
 * the colon. `tasks: []` — the shape in the provisioned starter — does not match
 * it, and a file with no key at all matches nothing, so both have to be
 * normalized into a real list or Deploy reports success while scheduling nothing.
 */
const TASKS_KEY_PATTERN = /^tasks\s*:\s*(.*)$/;
/** RealTimeX finds a key in quotes only in front matter, or in a block that has begun above it. */
const QUOTED_TASKS_KEY = /^(?:"tasks"|'tasks')\s*:\s*(?:#.*)?$/;

/** Strip a trailing YAML comment so `tasks: [] # none` reads as an empty list. */
function stripInlineComment(value: string): string {
  return value.replace(/(^|\s)#.*$/, "$1").trim();
}

/**
 * Inline values we can safely expand into a block list: absent, or any spelling
 * of an empty flow sequence (`[]`, `[ ]`, with or without a trailing comment).
 */
function isExpandableTasksValue(value: string): boolean {
  const trimmed = stripInlineComment(value);
  return trimmed === "" || /^\[\s*\]$/.test(trimmed);
}

/** CRLF files must parse identically; `.` never matches `\r` in JS. */
function toLf(content: string): string {
  return content.replace(/\r\n/g, "\n");
}

/** Preserve the file's existing newline style on write. */
function detectEol(content: string): string {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * Describe a `tasks:` representation this module must not edit, or null when the
 * file is safe to write.
 *
 * A populated inline flow sequence (`tasks: [{ name: ... }]`) cannot be merged
 * into without a YAML round-trip. Treating it as "no key present" is not a safe
 * fallback: appending a second `tasks:` key makes RealTimeX resolve only one of
 * them, which either drops the user's existing task (loose markdown, where the
 * appended key wins) or silently fails to schedule the scout (front matter,
 * where the original wins). Refusing to write is the only outcome that loses
 * nothing.
 *
 * Matching is anchored to column 0, mirroring RealTimeX's own locator, so a
 * `tasks:` line inside an indented prompt block scalar is not mistaken for a key.
 * Indentation is the only thing that makes a line inert — fences do not.
 */
export function findUnsupportedTasksRepresentation(
  content: string,
): string | null {
  // Deliberately no markdown-fence awareness.
  //
  // RealTimeX's `parseTaskBlock` does not apply fence state — its loose YAML
  // extraction starts at the `tasks` line regardless of any surrounding fence.
  // Any fence tracking here therefore diverges from the parser this guard exists
  // to protect, and every attempt at it produced the same failure: an unclosed,
  // mismatched, or nested fence hid a runtime-visible key, the guard returned
  // null, and the upsert appended a second `tasks:` key that dropped the user's
  // scheduled task.
  //
  // A fenced example in documentation is therefore refused too. Refusing a safe
  // deploy is visible and recoverable; skipping a real key silently destroys a
  // task, so the guard errs toward refusal and stays aligned with the parser.
  for (const line of toLf(content).split("\n")) {
    const match = line.match(TASKS_KEY_PATTERN);
    if (!match || isExpandableTasksValue(match[1])) continue;
    return `HEARTBEAT.md declares tasks as an inline list (\`tasks: ${stripInlineComment(match[1])}\`), which cannot be edited safely — including inside a fenced example, because RealTimeX reads the key regardless of fences. Rewrite it as an indented block list (\`tasks:\` on its own line, one \`- name:\` item per task), or indent the example so it is not a column-zero key, and deploy again.`;
  }
  return null;
}

function unquoteScalar(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseTaskItem(lines: string[]): HeartbeatShellTask | null {
  if (lines.length === 0) return null;

  const task: Partial<HeartbeatShellTask> = { executor: "shell" };
  for (const line of lines) {
    const nameMatch = line.match(/^- name:\s*(.*)$/);
    if (nameMatch) {
      task.name = unquoteScalar(nameMatch[1]);
      continue;
    }

    const match = line.match(/^\s{2,}([a-zA-Z]+)\s*:\s*(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    const value = unquoteScalar(rawValue);
    switch (key) {
      case "name":
        task.name = value;
        break;
      case "interval":
        task.interval = value || null;
        break;
      case "cron":
        task.cron = value || null;
        break;
      case "executor":
        task.executor = "shell";
        break;
      case "command":
        task.command = value;
        break;
      case "cwd":
        task.cwd = value || null;
        break;
      case "timeout":
        task.timeout = value || null;
        break;
      default:
        break;
    }
  }

  if (!task.name || !task.command) return null;
  return task as HeartbeatShellTask;
}

export function parseHeartbeatShellTasks(content: string): HeartbeatShellTask[] {
  const lines = content.split("\n");
  const tasksIndex = lines.findIndex((line) => line.trim() === TASKS_HEADER);
  if (tasksIndex < 0) return [];

  const tasks: HeartbeatShellTask[] = [];
  let currentTaskLines: string[] = [];

  for (let index = tasksIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];

    if (line.startsWith("- name:")) {
      if (currentTaskLines.length > 0) {
        const parsed = parseTaskItem(currentTaskLines);
        if (parsed) tasks.push(parsed);
      }
      currentTaskLines = [line];
      continue;
    }

    if (currentTaskLines.length > 0) {
      if (line.trim() === "" && currentTaskLines.length > 1) {
        const parsed = parseTaskItem(currentTaskLines);
        if (parsed) tasks.push(parsed);
        currentTaskLines = [];
        continue;
      }
      currentTaskLines.push(line);
    }
  }

  if (currentTaskLines.length > 0) {
    const parsed = parseTaskItem(currentTaskLines);
    if (parsed) tasks.push(parsed);
  }

  return tasks;
}

function serializeTask(task: HeartbeatShellTask, indent = ""): string {
  const lines = [
    `${indent}- name: ${task.name}`,
    `${indent}  executor: shell`,
    `${indent}  command: ${task.command}`,
  ];

  if (task.interval) {
    lines.push(`${indent}  interval: ${task.interval}`);
  }
  if (task.cron) {
    lines.push(`${indent}  cron: ${task.cron}`);
  }
  if (task.cwd) {
    lines.push(`${indent}  cwd: ${task.cwd}`);
  }
  if (task.timeout != null && String(task.timeout).trim()) {
    lines.push(`${indent}  timeout: ${task.timeout}`);
  }

  return lines.join("\n");
}

/** A line without its terminator. Lines are kept with it, so untouched ones stay byte-identical. */
function lineText(line: string): string {
  // RealTimeX splits at `\n`, so the `\r` after a bare `#` makes it a heading there.
  if (/^#{1,6}\r\n$/.test(line)) return line.slice(0, -1);
  return line.replace(/\r?\n$/, "");
}

/** A byte-order mark hides a key on the first line from the matchers here, so they never see it. */
function splitMark(content: string): { mark: string; text: string } {
  const mark = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  return { mark, text: content.slice(mark.length) };
}

/** Split into lines that keep their own terminators; joining them gives the input back. */
function splitKeepingEols(content: string): string[] {
  return content === "" ? [] : content.split(/(?<=\n)/);
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

interface HeartbeatTaskItem {
  /** Index of the `- ` line. */
  start: number;
  /**
   * Index after the last line that is replaced with the item. Blanks and comments
   * below it are not its own, nor is anything below the `barrier`.
   */
  end: number;
  /** Index after the indented comments below the item, which most likely belong to it. */
  tail: number;
}

interface HeartbeatTaskSection {
  /** Index of the `tasks:` line this module edits, or -1. */
  header: number;
  /** Every item, also those behind `barrier`. */
  items: HeartbeatTaskItem[];
  /** Indentation of the list items, so new lines match the file. */
  indent: string;
  /**
   * Index of the first heading or unindented comment, where RealTimeX stops reading.
   * The scout goes above it. In front matter such a line is only a comment, also for
   * RealTimeX's older reader once the file has a `heartbeat:` mapping.
   */
  barrier: number;
  /** Index of the line where RealTimeX stops reading the block. */
  end: number;
  inFrontMatter: boolean;
}

/** Index of the line that closes the front matter; -1 when it is not closed, null without any. */
function frontMatterClose(texts: string[]): number | null {
  const open = texts.findIndex((line) => line.trim() !== "");
  if (open < 0 || !texts[open].trim().startsWith("---")) return null;
  return texts.findIndex((line, index) => index > open && line.trim() === "---");
}

const KEY_LINE = /^\s+[\w-]+\s*:(\s|$)/;
const isDash = (line: string) => /^\s*-(\s|$)/.test(line);
const isBlankOrComment = (line: string) => /^\s*(#|$)/.test(line);

/** The line on which the quotes or brackets that open at `at` close, or null. */
function findClosing(texts: string[], start: number, at: number, to: number): number | null {
  let quote = "";
  let depth = 0;
  for (let index = start; index < to; index += 1, at = 0) {
    const text = texts[index];
    for (; at < text.length; at += 1) {
      const char = text[at];
      if (quote) {
        if (quote === '"' && char === "\\") at += 1;
        else if (char === quote && quote === "'" && text[at + 1] === "'") at += 1;
        else if (char === quote) quote = "";
      } else if (/["']/.test(char)) {
        if (depth === 0 || at === 0 || /[\s,:[{]/.test(text[at - 1])) quote = char;
      } else if (char === "[" || char === "{") depth += 1;
      else if (char === "]" || char === "}") depth -= 1;
      else if (char === "#" && (at === 0 || /\s/.test(text[at - 1]))) break;
      if (!quote && depth === 0) return index;
    }
  }
  return null;
}

/** The indentation and dashes, the key, and the anchors or tags before a value. */
const VALUE_START =
  /^(\s*)((?:[-?](?:\s+|$))*)((?:"[^"]*"|'[^']*'|[^\s"'#:{[][^"'#:]*)?:(?:\s+|$))?(?:[&!]\S*(?:\s+|$))*/;

/**
 * The last line of each value in quotes or brackets that goes on below its line, by the line on
 * which it begins. It may go on at the start of a line, where text looks like the end of the task.
 */
function findLongValues(
  texts: string[],
  { header, barrier, end, inFrontMatter }: HeartbeatTaskSection,
): Map<number, number> {
  const to = inFrontMatter ? end : barrier;
  const values = new Map<number, number>();
  /** Lines deeper than this one are plain or block text, in which quotes mean nothing. */
  let textIndent: number | null = null;
  for (let index = header + 1; index < to; index += 1) {
    const line = texts[index];
    if (isBlankOrComment(line)) continue;
    if (textIndent !== null && indentOf(line) > textIndent) continue;
    textIndent = null;
    const [before, blanks, dashes, key] = line.match(VALUE_START) ?? ["", "", ""];
    const value = line.slice(before.length);
    if (/^(#|$)/.test(value)) continue;
    if (!/^["'[{]/.test(value)) {
      const column = key ? dashes.length : dashes.trimEnd().length - 1;
      textIndent = blanks.length + Math.max(column, 0);
      continue;
    }
    const closing = findClosing(texts, index, before.length, to);
    if (closing === null) break;
    if (closing > index) values.set(index, closing);
    index = closing;
  }
  return values;
}

/**
 * Locate the tasks section and its items by line.
 *
 * Items are located rather than parsed: HEARTBEAT.md holds agent tasks,
 * multiline prompts, and provider/model options this module does not model, and
 * rebuilding the section from a shell-task parse would delete all of it. Only
 * the lines of the task being upserted are ever rewritten.
 *
 * `#` is ambiguous here: it opens a YAML comment inside the block and a markdown
 * heading after it. It ends the section only when neither the open item goes on
 * below it nor another one follows. Ending it early would strand later tasks and
 * let the upsert append a duplicate, or write into the middle of an item.
 *
 * The lines are only told apart with certainty in a file whose YAML RealTimeX can read.
 */
function locateTaskSection(
  texts: string[],
  longValues: Map<number, number> = new Map(),
): HeartbeatTaskSection {
  const close = frontMatterClose(texts) ?? -1;
  const header = texts.findIndex((line, index) => {
    if (index < close && QUOTED_TASKS_KEY.test(line)) return true;
    const match = line.match(TASKS_KEY_PATTERN);
    return match ? isExpandableTasksValue(match[1]) : false;
  });
  const items: HeartbeatTaskItem[] = [];
  const last = texts.length;
  if (header < 0) {
    return { header, items, indent: "", barrier: last, end: last, inFrontMatter: false };
  }

  const inFrontMatter = header < close;
  const heading = texts.findIndex((line, index) => index > header && HEADING_PATTERN.test(line));
  const barrier = inFrontMatter || heading < 0 ? last : heading;

  // Anchor to the exact list indentation so a `- ` inside a multiline block
  // scalar does not look like a new task.
  let indent: number | null = null;
  let open: HeartbeatTaskItem | null = null;
  // For every line the first one from there on that is neither blank nor a comment.
  const content = new Array<string | undefined>(last);
  for (let index = last - 1; index >= 0; index -= 1) {
    content[index] = isBlankOrComment(texts[index]) ? content[index + 1] : texts[index];
  }
  for (let index = header + 1; index < (inFrontMatter ? close : last); index += 1) {
    const line = texts[index];
    if (line.trim() === "") continue;
    if (line.startsWith("#")) {
      const next = content[index];
      // Below the barrier only a key looks like the rest of a task.
      const goesOn = next !== undefined && indentOf(next) > (indent ?? 0) && (index < barrier || KEY_LINE.test(next));
      if (open && goesOn) continue;
      if (next === undefined || !isDash(next)) break;
      open = null;
    } else if (isDash(line) && indentOf(line) === (indent ?? indentOf(line))) {
      indent = indentOf(line);
      open = { start: index, end: index + 1, tail: index + 1 };
      items.push(open);
    } else if (indentOf(line) === 0) {
      // Another unindented line is a new top-level key or prose.
      break;
    } else if (indentOf(line) <= (indent ?? 0)) {
      if (!line.trimStart().startsWith("#")) open = null;
    } else if (open) {
      open.tail = index + 1;
      if (line.trimStart().startsWith("#")) continue;
      if (open.start < barrier && index > barrier) continue;
      if (index < barrier || open.end === index || KEY_LINE.test(line)) open.end = index + 1;
    }
    const closing = longValues.get(index);
    if (open && closing !== undefined) {
      index = closing;
      open.tail = index + 1;
      open.end = index + 1;
    }
  }
  return {
    header,
    items,
    indent: " ".repeat(indent ?? 0),
    barrier,
    end: inFrontMatter ? close : barrier,
    inFrontMatter,
  };
}

/** Read a YAML scalar: a quoted one to its closing quote, a plain one without its comment. */
function readScalar(value: string): string {
  const quoted = value.trim().match(/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')/)?.[0];
  if (!quoted) return stripInlineComment(value);
  if (quoted.startsWith("'")) return quoted.slice(1, -1).replace(/''/g, "'");
  try {
    return JSON.parse(quoted) as string;
  } catch {
    return quoted.slice(1, -1);
  }
}

/** The name of a raw task item, or null. Reads `- name:` in any key order. */
function taskItemName(item: string[]): string | null {
  const first = item[0].match(/^(\s*-)(\s+|$)(.*)$/);
  if (!first) return null;
  const flow = first[3].match(/^\{(.*)\}\s*(?:#.*)?$/);
  if (flow) {
    const match = flow[1].match(
      /(?:^|,)\s*name\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,]*)/,
    );
    return match ? readScalar(match[1]) : null;
  }
  // The keys may start on the line below the dash.
  const below = item.slice(1).find((line) => !isBlankOrComment(line));
  const alone = first[3] === "" || first[3].startsWith("#");
  const keyIndent = alone ? indentOf(below ?? "") : first[1].length + first[2].length;
  const keys = [first[3], ...item.slice(1).filter((line) => indentOf(line) === keyIndent)];
  for (const line of keys) {
    const match = line.trim().match(/^name\s*:(?:\s+(.*))?$/);
    if (match) return readScalar(match[1] ?? "");
  }
  return null;
}

/** An entry of the task that Signals writes. */
interface OwnEntry {
  /** Index of the `- ` line. */
  start: number;
  /** Index after its last line; null when it isn't clear which lines belong to it. */
  end: number | null;
  /** Whether it stands above the line where RealTimeX stops reading. */
  isAbove: boolean;
}

/**
 * Where the entry that begins at `start` ends. Everything up to there is replaced or taken away, so
 * only this belongs to it: fields that RealTimeX has for a task, each at the entry's own indentation,
 * and what stands deeper below one whose value begins there or is still open. In an entry that
 * RealTimeX reads (`isRead`), comments and blank lines between those go along. One that it doesn't
 * read ends at the first of them, because the text of the user can follow. Null when a line stands
 * there that could belong to it and is no such field.
 */
function endOfEntry(texts: string[], start: number, to: number, isRead: boolean): number | null {
  const [, blanks, gap, rest] = texts[start].match(/^(\s*)-(\s+|$)(.*)$/) ?? ["", "", "", ""];
  if (/^(?:[&!]\S*\s+)*\{/.test(rest)) {
    const closing = findClosing(texts, start, texts[start].indexOf("{"), to);
    return closing === null ? null : closing + 1;
  }
  let column = rest === "" || rest.startsWith("#") ? null : blanks.length + 1 + gap.length;
  let end = start + 1;
  let isOpen = false;
  for (let index = column === null ? start + 1 : start; index < to; index = Math.max(index + 1, end)) {
    const line = texts[index];
    const indent = index === start ? (column ?? 0) : indentOf(line);
    if (index > start) {
      if (isBlankOrComment(line)) {
        if (isRead) continue;
        break;
      }
      if (indent <= blanks.length) break;
    }
    column ??= indent;
    if (isOpen && (indent > column || (indent === column && isDash(line)))) {
      end = index + 1;
      continue;
    }
    const [field, , key, written = ""] = line.slice(indent).match(/^(["']?)([\w-]+)\1\s*:(?:\s+(.*))?$/) ?? [];
    if (field === undefined || indent !== column || !isTaskField(key)) return null;
    const value = written.replace(/^(?:[&!]\S*(?:\s+|$))+/, "");
    const closing = /^["'[{]/.test(value) ? findClosing(texts, index, line.length - value.length, to) : index;
    if (closing === null) return null;
    end = closing + 1;
    isOpen = /^(?:$|[#|>])/.test(value);
  }
  if (isRead) return end;
  const next = texts.slice(end).find((line) => !/^\s*$|^\s+#/.test(line));
  return next !== undefined && !next.startsWith("#") && indentOf(next) > blanks.length ? null : end;
}

/** Every entry under the name, also one that RealTimeX doesn't read. */
function findOwnEntries(texts: string[], section: HeartbeatTaskSection, { tasks }: HeartbeatReading, name: string): OwnEntry[] {
  const lines = new Set(tasks.map((task) => task.line));
  return section.items.flatMap((item) => {
    if (taskItemName(texts.slice(item.start, item.end)) !== name) return [];
    const isAbove = item.start < section.barrier;
    const end = endOfEntry(texts, item.start, isAbove ? section.end : texts.length, lines.has(item.start + 1));
    // The name can also stand below the line where the entry ends.
    if (end !== null && taskItemName(texts.slice(item.start, end)) !== name) return [];
    return [{ start: item.start, end, isAbove }];
  });
}

/** Signals did not change the file. The message says why, and what the user can do. */
export class HeartbeatRefusal extends Error {
  /** Whether RealTimeX rejects the file as it is, and so runs nothing in it on schedule. */
  readonly isRejected: boolean;

  constructor(message: string, isRejected = false) {
    super(message);
    this.isRejected = isRejected;
  }
}

const describeMistake = ({ text }: HeartbeatMistake) =>
  `${text} Current versions of RealTimeX start no task from this file on schedule until the mistake is corrected.`;

/** What is wrong with a file that RealTimeX rejects, or null. */
export function describeHeartbeatMistake(content: string): string | null {
  const mistake = readHeartbeat(content)?.mistakes[0];
  return mistake ? `RealTimeX rejects HEARTBEAT.md. ${describeMistake(mistake)}` : null;
}

function mistakeRefusal(mistake: HeartbeatMistake): HeartbeatRefusal {
  return new HeartbeatRefusal(
    `Signals did not change HEARTBEAT.md, because RealTimeX rejects the file. ${describeMistake(mistake)} Correct it, then try again.`,
    true,
  );
}

function refusal(name: string): HeartbeatRefusal {
  return new HeartbeatRefusal(
    `Signals did not change HEARTBEAT.md, because with the task "${name}" in it RealTimeX would reject the file or read a task in it differently. Check that no other task uses "${name}" as its id, and that all tasks stand under one \`tasks:\` key at the start of a line, each as its own \`- name:\` item. Then try again.`,
  );
}

/** A file whose tasks and settings are known, so that they can be compared after an edit. */
type KnownFile = HeartbeatFile & { reading: HeartbeatReading };

const isKnown = (file: HeartbeatFile | null): file is KnownFile => Boolean(file?.reading);

/** The file before the edit. */
interface OriginalFile extends KnownFile {
  /** The tasks as RealTimeX's scheduler reads them; null when Signals can't tell. */
  schedule: NamedTask[] | null;
  /** The same tasks as the file means them. */
  meant: NamedTask[] | null;
}

function readKnown(content: string): OriginalFile {
  const file = readHeartbeat(content);
  const line = findDoubtfulClose(content);
  if (line !== null) {
    throw new HeartbeatRefusal(
      `Signals did not change HEARTBEAT.md, because RealTimeX reads line ${line} in two ways: as the end of the part that begins with \`---\` at the top of the file, and as a line inside it. If the line belongs to a text, write something else there, such as \`***\`. If it is the end of that part, write only \`---\`, at the start of the line. Then try again.`,
      Boolean(file?.mistakes.length),
    );
  }
  if (isKnown(file)) {
    const meant = toSchedule(file.reading)?.map((task) => ({ name: task.name, task, isText: false })) ?? null;
    return { ...file, schedule: readNamed(content, file.reading), meant };
  }
  if (file) throw mistakeRefusal(file.mistakes[0]);
  throw new HeartbeatRefusal(
    "Signals did not change HEARTBEAT.md, because it can't read one of the forms in it, so it couldn't tell whether another task stays as it was. Such forms are `!!binary`, a field called `__proto__`, a line that begins with `%`, and aliases (`*name`) that stand for very much text. Write that part in another way, then try again.",
  );
}

/** A mistake that stays whatever Signals writes into the task `name` or the settings. */
const findLasting = ({ mistakes }: KnownFile, name: string) =>
  mistakes.find((one) => one.task !== name && !one.isEmptyFrontMatter);

/** Why the file can't be written. A mistake that the edit would have mended is not the reason. */
function refusalFor(file: KnownFile, name: string): HeartbeatRefusal {
  const { mistakes } = file;
  const mistake =
    findLasting(file, name) ??
    mistakes.find((one) => one.isEmptyFrontMatter) ??
    mistakes[0];
  return mistake ? mistakeRefusal(mistake) : refusal(name);
}

function unclearRefusal(name: string): HeartbeatRefusal {
  return new HeartbeatRefusal(
    `Signals did not change HEARTBEAT.md, because it can't tell for certain which lines belong to the task "${name}". Often a quote or bracket isn't closed there, a line below it is indented too far, or a comment or an empty line stands between its lines. Correct that task or remove it from the file, then try again.`,
  );
}

/**
 * Whether RealTimeX reads the task in `after` as it was written, and every other
 * one as in `before`, in the same order.
 */
function isSafeEdit(before: HeartbeatReading, after: HeartbeatReading, task: HeartbeatShellTask): boolean {
  const written = readHeartbeat(`${TASKS_HEADER}\n${serializeTask(task)}\n`)?.reading?.tasks[0];
  const isOwn = (one: { name: string }) => one.name === task.name;
  const own = after.tasks.filter(isOwn);
  // Lines that stood below the list can become part of the task.
  if (own.length > 1 || own.some((one) => one.source !== written?.source)) return false;
  const others = ({ tasks }: HeartbeatReading) =>
    JSON.stringify(tasks.flatMap((one) => (isOwn(one) ? [] : [one.source])));
  return others(after) === others(before);
}

export interface OtherLines {
  hasKey: boolean;
  /** Every line but blank ones and those of the task's own entries. */
  lines: string[];
  /** Whether it isn't clear where one of its entries that RealTimeX reads ends. */
  isUnclear: boolean;
}

export function otherLines(text: string, reading: HeartbeatReading, name: string): OtherLines {
  const lines = splitKeepingEols(text);
  const texts = lines.map(lineText);
  const section = locateTaskSection(texts, findLongValues(texts, locateTaskSection(texts)));
  const own = findOwnEntries(texts, section, reading, name);
  const isUnclear = own.some(({ start, end }) => end === null && reading.tasks.some((one) => one.line === start + 1));
  for (const { start, end } of own) if (end !== null) lines.fill("", start, end);
  return { hasKey: section.header >= 0, lines: lines.filter((line) => line.trim() !== ""), isUnclear };
}

/**
 * Whether the file still has every line that isn't the task's own, in the same order and with the
 * same line end. This looks at the result, whatever the edit meant to do. Changed on purpose are only:
 *
 * - blank lines: some are added around a new entry, and those below a second copy can go with it;
 * - the line of the `tasks:` key: an empty `[]` goes, and a comment behind it moves to the next line;
 * - an empty `[]` on the line below that key, whose comment stays;
 * - a `tasks:` key that is added below everything else when the file has none;
 * - a line end that is added to the last line.
 *
 * The heartbeat setting isn't there yet: `addSwitch` only puts lines in.
 */
export function keepsOtherLines(old: OtherLines, now: OtherLines): boolean {
  let at = 0;
  let isBelowKey = false;
  for (const line of old.lines) {
    const next = now.lines[at];
    const isKey = TASKS_KEY_PATTERN.test(lineText(line));
    const isSame = next !== undefined && [line, `${line}\n`, `${line}\r\n`].includes(next);
    if (isSame) at += 1;
    else {
      const empty = lineText(line).match(isKey ? /^tasks\s*:\s*(?:\[\s*\])?\s*(#.*)?$/ : /^\s+\[\s*\]\s*(#.*)?$/);
      if (!empty || !(isKey ? lineText(next ?? "") === TASKS_HEADER : isBelowKey)) return false;
      if (isKey) at += 1;
      if (empty[1] !== undefined && now.lines[at]?.trim() !== empty[1].trim()) return false;
      if (empty[1] !== undefined) at += 1;
    }
    isBelowKey = isKey || (isBelowKey && isBlankOrComment(line));
  }
  const added = now.lines.slice(at).map(lineText);
  return added.length === 0 || (!old.hasKey && added.length === 1 && added[0] === TASKS_HEADER);
}

/** A task of the scheduler under the name that the file gives it. */
interface NamedTask {
  /** Where the scheduler goes line by line, a comment behind the name is a part of `task.name`. */
  name: string;
  task: ScheduledTask;
  /** It is no task, but a line in a text of one that looks like it. */
  isText: boolean;
}

function readNamed(content: string, { tasks, block }: HeartbeatReading): NamedTask[] | null {
  const names = new Map(tasks.map((task) => [task.line, task.name]));
  const schedule = readSchedule(content);
  return schedule && schedule.map((task) => {
    const place = placeOf(task);
    if (!place) return { name: task.name, task, isText: false };
    const name = names.get(place.line);
    const isInBlock = block !== null && block[0] <= place.line && place.line <= block[1];
    return { name: name ?? place.name, task, isText: name === undefined && isInBlock };
  });
}

const isNamed = (name: string) => (one: NamedTask) => one.name === name && !one.isText;

const isScheduled = (content: string, reading: HeartbeatReading, name: string) =>
  reading.tasks.some((one) => one.name === name && one.scheduled) &&
  Boolean(readNamed(content, reading)?.filter(isNamed(name)).some(({ task }) => isDue(task)));

/**
 * What an edit would do to another task in the scheduler's eyes. `starts`: it finds the task only
 * then, reads it wrongly and runs it on schedule. `name` is null when Signals can't tell.
 */
interface Harm {
  name: string | null;
  kind: "lost" | "changed" | "starts";
}

const withoutComment = (value: unknown) => (typeof value === "string" ? value.replace(/\s+#.*$/, "") : value);
const isSame = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);

/** The tasks but for `name`, under their names; a second one of a name gets a key of its own. */
function othersByName(tasks: NamedTask[], name: string): Map<string, NamedTask> {
  const seen = new Map<string, number>();
  const others = new Map<string, NamedTask>();
  for (const one of tasks) {
    if (isNamed(name)(one)) continue;
    const key = `${one.isText ? "text" : "task"} ${one.name}`;
    const nth = (seen.get(key) ?? 0) + 1;
    seen.set(key, nth);
    // The kind of line end in a prompt doesn't count, nor do those at its end: the scheduler keeps
    // or changes them depending on how it reads the file and what stands below the task.
    const { task } = one;
    const prompt = typeof task.prompt === "string" ? task.prompt.replace(/\r/g, "").trimEnd() : task.prompt;
    others.set(nth === 1 ? key : `${key}\n${nth}`, { ...one, task: { ...task, prompt } });
  }
  return others;
}

/**
 * The first other task that RealTimeX's scheduler has before the edit and would lose or read
 * differently after it; null when there is none. Where it reads a field wrongly before, such as only
 * the first line of a text in quotes, it may read it as the file means it.
 */
function findHarm({ schedule, meant }: OriginalFile, is: NamedTask[] | null, name: string): Harm | null {
  if (!schedule || !is || !meant) return { name: null, kind: "changed" };
  const [old, now, right] = [schedule, is, meant].map((tasks) => othersByName(tasks, name));
  // This comes before everything else: the scheduler can have a task from a list that the other
  // reader doesn't look at, so that nothing else would miss it.
  for (const [key, one] of old) if (!one.isText && !now.has(key)) return { name: one.name, kind: "lost" };
  for (const [key, { name: found, task }] of now) {
    const [was, goal] = [old.get(key)?.task, right.get(key)?.task];
    const isKept = (field: string) => {
      if (isSame(task[field], goal?.[field])) return true;
      if (was) return isSame(task[field], was[field]);
      // It didn't find this one before. It must not start with half of its text now, or too often.
      return !/^(interval|cron)$/.test(field) && isSame(withoutComment(task[field]), goal?.[field]);
    };
    if (Object.keys({ ...was, ...goal, ...task }).every(isKept)) continue;
    if (was) return { name: found, kind: "changed" };
    if (isDue(task)) return { name: found, kind: "starts" };
  }
  return null;
}

/**
 * The block RealTimeX takes its tasks from when it is indented as a whole, or null. It
 * reads only one block, so a list at the start of a line is either not read or hides it.
 */
function findIndentedList(texts: string[]): { start: number; end: number } | null {
  const start = texts.findIndex((line) => LOOSE_START_PATTERN.test(line.trim()));
  if (start < 0 || frontMatterClose(texts) !== null) return null;
  const indent = indentOf(texts[start]);
  if (indent === 0) return null;
  const heading = texts.findIndex((line, index) => index > start && HEADING_PATTERN.test(line));
  const end = heading < 0 ? texts.length : heading;
  const isList = texts
    .slice(start, end)
    .some((line) => indentOf(line) === indent && /^\s*tasks\s*:/.test(line));
  return isList ? { start, end } : null;
}

/** Where a task stands when the file has such a block: `inside` RealTimeX runs it, `below` not. */
function placeBesideIndentedList(
  content: string,
  { tasks }: HeartbeatReading,
  name: string,
): "inside" | "below" | "none" | null {
  const texts = splitKeepingEols(splitMark(content).text).map(lineText);
  if (!findIndentedList(texts)) return null;
  if (tasks.some((one) => one.name === name)) return "inside";
  const isBelow = locateTaskSection(texts).items.some(
    (item) => taskItemName(texts.slice(item.start, item.end)) === name,
  );
  return isBelow ? "below" : "none";
}

/** Whether an entry of the task stands in the file; in one with a mistake, as far as Signals can tell. */
export function hasHeartbeatTask(content: string, name: string): boolean {
  if (readHeartbeat(content)?.reading?.tasks.some((task) => task.name === name) || runsUnseen(content, name)) return true;
  const texts = splitKeepingEols(splitMark(content).text).map(lineText);
  return locateTaskSection(texts).items.some(
    (item) => taskItemName(texts.slice(item.start, item.end)) === name,
  );
}

/** Every edit would do harm to another task in the scheduler's eyes. */
class HarmRefusal extends HeartbeatRefusal {
  constructor({ name, kind }: Harm) {
    const effects = {
      lost: `no longer find the task "${name}"`,
      changed: `read the task "${name}" differently`,
      starts: `start the task "${name}", which it doesn't find now, and read it wrongly`,
    };
    const what =
      name === null
        ? "it couldn't tell whether RealTimeX's scheduler would still read every other task as before"
        : `RealTimeX's scheduler would then ${effects[kind]}`;
    super(`Signals did not change HEARTBEAT.md, because ${what}.`);
  }
}

/** The file without its `main-task:` entry, and without each of the first lines with `#` at their start. */
function* withoutSuspects(content: string): Generator<{ content: string; what: string }> {
  const lines = splitKeepingEols(content);
  const without = (start: number, end: number) => [...lines.slice(0, start), ...lines.slice(end)].join("");
  const main = lines.findIndex((line) => /^\uFEFF?main-?[tT]ask\s*:/.test(line));
  if (main >= 0) {
    let end = main + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end])) end += 1;
    const key = lines[main].replace(/^\uFEFF/, "").split(":")[0].trim();
    const what = end === main + 1 ? `line ${main + 1}, which begins with \`${key}:\`,` : `lines ${main + 1} to ${end}, the entry \`${key}:\`,`;
    yield { content: without(main, end), what };
  }
  // RealTimeX reads only this empty list, and its scheduler the one below.
  const empty = lines.findIndex((line) => /^\uFEFF?tasks\s*:/.test(line));
  const second = lines.findIndex((line, index) => index > empty && /^tasks\s*:/.test(line));
  if (empty >= 0 && second > empty && lines.slice(empty + 1, second).every((line) => isBlankOrComment(lineText(line)))) {
    yield { content: without(empty, empty + 1), what: `line ${empty + 1}, the empty \`tasks:\` list,` };
  }
  const comments = lines.flatMap((line, index) => (HEADING_PATTERN.test(line) ? [index] : []));
  for (const index of comments.slice(0, 5)) {
    yield { content: without(index, index + 1), what: `line ${index + 1}, which begins with \`#\`,` };
  }
}

/**
 * Whether the edit of a shortened file leaves everything else as the whole file has it. Without the
 * line, a task or a setting below can come into view, or the scheduler can read a task differently.
 */
function isAsBefore(before: OriginalFile, { content, state }: { content: string; state?: string }, name: string): boolean {
  const { reading } = readHeartbeat(content) ?? {};
  if (!reading || findHarm(before, readNamed(content, reading), name)) return false;
  if (state !== "switched_on" && reading.settings !== before.reading.settings) return false;
  const known = new Set([...before.reading.tasks, ...(before.schedule ?? []).filter((one) => !one.isText)].map((one) => one.name));
  const others = (tasks: HeartbeatReading["tasks"]) => tasks.filter((one) => one.name !== name);
  const now = new Map(reading.tasks.map((one) => [one.name, one.source]));
  return (
    others(reading.tasks).every((one) => known.has(one.name)) &&
    others(before.reading.tasks).every((one) => now.get(one.name) === one.source)
  );
}

/** The file in which somebody has written `interval: disabled` into the task's entry, or null. */
function pauseByHand(content: string, { reading }: OriginalFile, name: string): string | null {
  const { mark, text } = splitMark(content);
  const lines = splitKeepingEols(text);
  const texts = lines.map(lineText);
  const section = locateTaskSection(texts, findLongValues(texts, locateTaskSection(texts)));
  const line = reading.tasks.find((one) => one.name === name)?.line;
  const own = findOwnEntries(texts, section, reading, name).find((one) => one.start + 1 === line);
  if (!own?.end) return null;
  const at = texts.findIndex((one, index) => index > own.start && index < Number(own.end) && /^\s+(?:interval|cron)\s*:/.test(one));
  if (at < 0) return null;
  lines[at] = `${" ".repeat(indentOf(texts[at]))}interval: disabled${lines[at].slice(texts[at].length)}`;
  return mark + lines.join("");
}

/** Above this many characters the advice is not looked for, because each try reads the whole file. */
const LARGE_FILE = 200_000;

/** Does the edit. When it is refused for the sake of another task, the message says what helps. */
function withAdvice<T extends { content: string; state?: string }>(content: string, { name, interval }: HeartbeatShellTask, edit: (content: string) => T): T {
  try {
    return edit(content);
  } catch (error) {
    if (!(error instanceof HarmRefusal) || content.length > LARGE_FILE) throw error;
    const before = readKnown(content);
    for (const suspect of withoutSuspects(content)) {
      try {
        if (!isAsBefore(before, edit(suspect.content), name)) continue;
      } catch {
        continue;
      }
      throw new HeartbeatRefusal(`${error.message} Take ${suspect.what} out of the file, then try again.`);
    }
    const paused = interval === "disabled" ? pauseByHand(content, before, name) : null;
    const after = paused === null ? null : readHeartbeat(paused);
    if (paused === null || !isKnown(after) || after.mistakes.length > 0) throw error;
    const isStopped = !readNamed(paused, after.reading)?.some((one) => isNamed(name)(one) && isDue(one.task));
    if (!isStopped || !isAsBefore(before, { content: paused }, name)) throw error;
    throw new HeartbeatRefusal(
      `${error.message} To pause the scout all the same, write \`interval: disabled\` into its entry in the file, in place of its \`interval\` or \`cron\`.`,
    );
  }
}

/**
 * The file with the task in its `tasks:` list and every other line left alone, for each place where
 * RealTimeX accepts that and finds every other task and setting as before. `isMended` says which
 * mistakes the caller will still mend; with any other one the file is refused.
 */
function* findEdits(
  content: string,
  before: OriginalFile,
  task: HeartbeatShellTask,
  isMended: (mistake: HeartbeatMistake) => boolean = () => false,
): Generator<{ content: string; reading: HeartbeatReading }> {
  if (findLasting(before, task.name)) throw refusalFor(before, task.name);
  const { mark, text } = splitMark(content);
  const others = otherLines(text, before.reading, task.name);
  // An entry that is there already stays in its place, so that every place gives the same text.
  const tried = new Set<string>();
  if (others.isUnclear) throw before.mistakes.length > 0 ? refusalFor(before, task.name) : unclearRefusal(task.name);
  for (const keepsComment of [false, true]) {
    // The scout goes last, because RealTimeX takes the first task for its default one.
    // Only when that would change another task it goes on top, where it can split none.
    for (const place of ["last", "close", "closer", "first"] as const) {
      const next = writeTask(text, task, place, before, keepsComment);
      if (next === null || tried.has(next)) continue;
      tried.add(next);
      const after = readHeartbeat(mark + next);
      if (!isKnown(after) || !isSafeEdit(before.reading, after.reading, task)) continue;
      // A `tasks:` line in a long text of the setting is not the list.
      if (after.reading.besides !== before.reading.besides) continue;
      if (!after.mistakes.every(isMended)) continue;
      if (!keepsOtherLines(others, otherLines(next, after.reading, task.name))) continue;
      yield { content: mark + next, reading: after.reading };
    }
  }
}

/** The best of these edits, or a refusal when each would do harm to another task. */
function placeTask(...[content, before, task, isMended]: Parameters<typeof findEdits>): string {
  // Where RealTimeX doesn't look, the task may only stand when RealTimeX finds no task at all,
  // which the user is then told, or when an old entry below an indented block is replaced.
  const texts = splitKeepingEols(splitMark(content).text).map(lineText);
  const mayBeUnseen = before.reading.tasks.length === 0 || findIndentedList(texts) !== null;
  let unseen: string | null = null;
  let unlisted: string | null = null;
  let misread: string | null = null;
  let harm: Harm | null = null;
  for (const edit of findEdits(content, before, task, isMended)) {
    const schedule = readNamed(edit.content, edit.reading);
    const found = findHarm(before, schedule, task.name);
    harm ??= found;
    if (found) continue;
    const own = schedule?.find(isNamed(task.name));
    if (!edit.reading.tasks.some((one) => one.name === task.name)) unseen ??= edit.content;
    else if (!own) unlisted ??= edit.content;
    // Line by line the scheduler can take the times of a task below for the scout's.
    else if (own.task.interval !== (task.interval ?? null) || own.task.cron) misread ??= edit.content;
    else return edit.content;
  }
  if (misread !== null) return misread;
  if (unlisted !== null) return unlisted;
  if (unseen !== null && mayBeUnseen) return unseen;
  throw harm ? new HarmRefusal(harm) : refusalFor(before, task.name);
}

/** The file as it is, or a refusal when no edit of its list can be right. */
function readEditable(content: string, name: string): OriginalFile {
  const before = readKnown(content);
  const unsupported = findUnsupportedTasksRepresentation(splitMark(content).text);
  if (!unsupported) return before;
  // `tasks: [{ … }]` can't be merged into. A mistake has to be corrected all the same.
  throw before.mistakes.length > 0 ? refusalFor(before, name) : new HeartbeatRefusal(unsupported);
}

/**
 * Write the task into the file's `tasks:` list and leave every other line alone.
 * Throws, with a message for the user, instead of returning a file that RealTimeX
 * rejects, or one in which another task or a setting is changed.
 */
export function upsertHeartbeatShellTask(content: string, task: HeartbeatShellTask): string {
  const edit = (one: string) => ({ content: placeTask(one, readEditable(one, task.name), task) });
  const next = withAdvice(content, task, edit).content;
  if (task.interval !== "disabled" || !runsUnseen(next, task.name)) return next;
  throw new HeartbeatRefusal(
    `Signals did not change HEARTBEAT.md, because RealTimeX's scheduler would still start the task "${task.name}" from an entry in another \`tasks:\` list, which Signals can't edit. Take that entry out of the file, then try again.`,
  );
}

/**
 * Whether the scheduler runs an entry of the task that the other reader doesn't find, in a second
 * list. A pause that is written into the first list doesn't stop that one.
 */
function runsUnseen(content: string, name: string): boolean {
  const file = readHeartbeat(content);
  // Signals can't tell in a file with a mistake, or when it isn't clear where front matter ends.
  if (!isKnown(file) || file.mistakes.length > 0 || findDoubtfulClose(content) !== null) return false;
  const { tasks } = file.reading;
  const seen = new Set(tasks.map((one) => one.line));
  const isOn = tasks.some((one) => one.name === name && one.scheduled);
  return (readNamed(content, file.reading) ?? []).some((one) => {
    if (!isNamed(name)(one) || !isDue(one.task)) return false;
    const place = placeOf(one.task);
    return place ? !seen.has(place.line) : !isOn;
  });
}

/**
 * Write the paused task for a removal. Where it can't be added, for example beside an indented
 * block, and RealTimeX reads no task of its name, there is nothing to pause and the file stays
 * as it is. A mistake, such as `asks:` for `tasks:`, can hide an entry of that name, so with one in
 * the file the name must not stand anywhere in it.
 */
export function retireHeartbeatShellTask(content: string, task: HeartbeatShellTask): string {
  const before = readKnown(content);
  const mayBeHidden = before.mistakes.length > 0 && content.includes(task.name);
  if (!mayBeHidden && !runsUnseen(content, task.name) && placeBesideIndentedList(content, before.reading, task.name) === "none") return content;
  try {
    return upsertHeartbeatShellTask(content, task);
  } catch (error) {
    const { tasks } = before.reading;
    if (tasks.some((one) => one.name === task.name || one.id === task.name)) throw error;
    // A comment above can hide the task as well, and without that it runs again.
    if (mayBeHidden || hasHeartbeatTask(content, task.name)) throw error;
    return content;
  }
}

/**
 * Where a new task goes: `last` with a blank line above it. A text that keeps its
 * blank lines (`|+`) at the end of the list would get that one too, so `close` goes
 * below the blank lines that are there, and `closer` above the last of them.
 */
type Place = "last" | "close" | "closer" | "first";

/** Index after the last line above `barrier` that isn't blank. */
function endAbove(texts: string[], barrier: number): number {
  let end = barrier;
  while (texts[end - 1].trim() === "") end -= 1;
  return end;
}

/**
 * Whether the line at `barrier` cuts the item in two: below it stands a field of a task at the item's
 * own indentation, or a text goes on that is still open above. Other indented text there is the user's
 * own, and the scout can stand between the item and the line.
 */
function goesOnBelow(texts: string[], { start, tail }: HeartbeatTaskItem, barrier: number): boolean {
  const [, dash, first] = texts[start].match(/^(\s*-\s*)(.*)$/) ?? ["", "", ""];
  const next = texts.slice(start + 1, barrier).find((line) => !isBlankOrComment(line));
  const column = first === "" || first.startsWith("#") ? indentOf(next ?? "") : dash.length;
  const below = texts.slice(barrier + 1, tail).filter((line) => !isBlankOrComment(line));
  if (below.some((line) => indentOf(line) === column && isTaskField(line.trim().match(/^(["']?)([\w-]+)\1\s*:(?:\s|$)/)?.[2] ?? ""))) return true;
  // With a blank line above it, it begins a part of its own.
  if (texts[barrier - 1].trim() === "") return false;
  return below.length > 0 && indentOf(below[0]) > column && indentOf(texts[endAbove(texts, barrier) - 1]) > column;
}

/** The file with the task in it, or null when there is no such place. */
function writeTask(
  content: string,
  task: HeartbeatShellTask,
  place: Place,
  { reading }: KnownFile,
  keepsComment: boolean,
): string | null {
  const eol = detectEol(content);
  const lines = splitKeepingEols(content);
  const texts = lines.map(lineText);
  // An empty list can also stand on a line below the key. It gives way to a real one.
  const key = locateTaskSection(texts).header;
  const below = texts.findIndex((line, index) => index > key && !isBlankOrComment(line));
  const empty = key < 0 ? null : (texts[below] ?? "").match(/^(\s+)\[\s*\]\s*(#.*)?$/);
  if (empty) {
    const comment = empty[2] ? [empty[1] + empty[2]] : [];
    lines.splice(below, 1, ...comment.map((line) => line + eol));
    texts.splice(below, 1, ...comment);
  }
  const longValues = findLongValues(texts, locateTaskSection(texts));
  const section = locateTaskSection(texts, longValues);
  const { header, items, indent, barrier, end } = section;
  // `tasks: []` hides the list from RealTimeX, and so does a comment after the colon when its
  // scheduler goes line by line. The comment then moves to a line of its own. That can also make the
  // scheduler go line by line and miss a part of another task, so the comment can stay as well.
  const value = header < 0 ? "" : (texts[header].match(TASKS_KEY_PATTERN)?.[1].trim() ?? "");
  if (keepsComment && !value.startsWith("#")) return null;
  const serialized = serializeTask(task, indent).split("\n");
  // Beside an indented block a list must not get a new item, whoever asks for it.
  const canAdd = findIndentedList(texts) === null;

  if (header < 0) {
    if (!canAdd) return null;
    // Append the key after the existing document rather than guessing a spot
    // inside it; nothing follows, so the block cannot be cut short by a heading.
    const added = [TASKS_HEADER, "", ...serialized].map((line) => line + eol).join("");
    const terminated = content === "" || content.endsWith("\n") ? content : content + eol;
    if (content.trim() === "") return terminated + added;
    const separated = texts[texts.length - 1].trim() === "";
    return terminated + (separated ? "" : eol) + added;
  }

  // Replace the first item with this name in place so ordering — and every
  // sibling — is preserved, and drop any further items sharing the name. A file
  // can already hold duplicates (an earlier revision of this function produced
  // them), and leaving the extras behind keeps them scheduled. RealTimeX does
  // not read a copy behind a heading or an unindented comment, so it moves above.
  const own = findOwnEntries(texts, section, reading, task.name);
  const isRead = reading.tasks.some((one) => one.name === task.name);
  const isClear = ({ start, end, isAbove }: OwnEntry): boolean => {
    if (end === null) return false;
    const entry = texts.slice(start, end);
    // A quote that was left open can close in the user's next task, and then holds it.
    if (entry.slice(1).some((line) => isDash(line) && indentOf(line) <= indent.length)) return false;
    if (isRead && isAbove) return true;
    // Nobody has read this one yet, so a task indented too far could count as a part of it.
    return readHeartbeat([TASKS_HEADER, ...entry].join("\n"))?.reading?.tasks.length === 1;
  };
  // When RealTimeX reads the scout above, an unclear copy below must not keep it from being paused.
  // RealTimeX doesn't read that copy, so it stays as it is.
  const clear = own.flatMap((entry) => (entry.end !== null && isClear(entry) ? [{ ...entry, end: entry.end }] : []));
  if (own.some((entry) => !isClear(entry) && (entry.isAbove || !isRead || !own.some((one) => one.isAbove)))) {
    throw unclearRefusal(task.name);
  }
  const last = items.filter((item) => item.start < barrier).at(-1);
  const kept = clear.find((entry) => entry.isAbove) ?? (canAdd ? undefined : clear[0]);
  if (!kept && !canAdd) return null;
  for (const duplicate of clear.filter((item) => item !== kept).reverse()) {
    let end = duplicate.end;
    // Take the blank lines below it along only when there are some above as well.
    if (texts[duplicate.start - 1].trim() === "") {
      while (end < texts.length && texts[end].trim() === "") end += 1;
    }
    lines.splice(duplicate.start, end - duplicate.start);
    texts.splice(duplicate.start, end - duplicate.start);
  }

  if (kept) {
    const { start, end } = kept;
    if (texts.slice(start, end).join("\n") !== serialized.join("\n")) {
      const lastEol = lines[end - 1].slice(texts[end - 1].length);
      lines.splice(
        start,
        end - start,
        ...serialized.map((line, index) =>
          index === serialized.length - 1 ? line + lastEol : line + eol,
        ),
      );
    }
  } else {
    // Such a line can also stand inside the last item; then go above that item.
    let at = header + 1;
    if (last && place !== "first") at = last.tail <= barrier ? last.tail : goesOnBelow(texts, last, barrier) ? last.start : endAbove(texts, barrier);
    const isClose = place === "close" || place === "closer";
    if (isClose) {
      const tail = at;
      while (at < end && texts[at].trim() === "") at += 1;
      if (place === "closer") at -= 1;
      if (at < tail) return null;
    }
    if (!lines[at - 1].endsWith("\n")) lines[at - 1] += eol;
    const next = texts[at];
    const separate = next !== undefined && next.trim() !== "" && next.trim() !== "---";
    lines.splice(
      at,
      0,
      ...[...(isClose ? [] : [""]), ...serialized, ...(separate ? [""] : [])].map(
        (line) => line + eol,
      ),
    );
  }

  if (value !== "" && !keepsComment) {
    const comment = value.match(/(?:^|\s)(#.*)$/)?.[1];
    const headerEol = lines[header].slice(texts[header].length) || eol;
    lines[header] = TASKS_HEADER + headerEol + (comment ? `  ${comment}${headerEol}` : "");
  }
  return lines.join("");
}

/**
 * What HEARTBEAT.md says about the workspace's heartbeat.
 *
 * - `on`: the mapping RealTimeX reads has `enabled: true`.
 * - `off`: there is a mapping that is not clearly on, or one that says off.
 * - `missing`: no mapping, and one can be added.
 * - `no_task`: RealTimeX finds no task in the file that would run on a schedule
 *   under the given name.
 * - `unreadable`: RealTimeX rejects the file, or this module can't tell. Nothing
 *   may be said to run then.
 */
export type HeartbeatSwitch = "on" | "off" | "missing" | "no_task" | "unreadable";

/** Whether the setting that begins at `index` has exactly one `enabled`, and it says off. */
function saysOff(texts: string[], index: number): boolean {
  const inline = stripInlineComment(texts[index].slice(texts[index].indexOf(":") + 1));
  const values: string[] = [];
  if (inline.startsWith("{")) {
    const flow = inline.match(/^\{([^{}]*)\}$/);
    for (const entry of flow?.[1].split(",") ?? []) {
      const match = entry.match(/^\s*enabled\s*:\s+(\S+)\s*$/);
      if (match) values.push(match[1]);
    }
  } else if (inline === "") {
    const root = indentOf(texts[index]);
    let childIndent: number | null = null;
    for (const text of texts.slice(index + 1)) {
      if (isBlankOrComment(text)) continue;
      const indent = indentOf(text);
      if (indent <= root) break;
      childIndent ??= indent;
      const match = indent === childIndent && text.trim().match(/^enabled\s*:(?:\s+(.*))?$/);
      if (match) values.push(stripInlineComment(match[1] ?? ""));
    }
  }
  return values.length === 1 && /^(?:false|False|FALSE)$/.test(values[0]);
}

/**
 * A key that can be meant as `heartbeat` in a form that is easy to miss: in
 * quotes, with an escape, behind an anchor, a tag or `?`, as an alias, or in a merged
 * mapping. In the text around the tasks, `**Mission** : x` or `? Who` is no such key.
 */
const OTHER_HEARTBEAT_KEY =
  /^(?:\?(?:\s*$|\s+(?:[*|>&!"'#]|heartbeat))|(?:[&!]\S*\s+)+(["']?)heartbeat\1\s*:|(["'])heartbeat\2\s*:|(?:[&!]\S*\s+)*"[^"\\]*\\[^"]*"\s*:|\*[^\s*]+\s+:|<<\s*:)/i;

/** What can stand behind `heartbeat:` in a setting: braces, an alias, or only a word for on or off. */
const MAPPING_VALUE =
  /^(?:[&!]\S*(?:\s+|$))*(?:\{|#|$|\*[^\s*]+\s*(?:#|$)|["']?(?:true|false|on|off|yes|no|enabled|disabled|paused)["']?\s*(?:#|$))/i;

/** Whether the line at `index` begins a heartbeat setting, and not a sentence such as `Heartbeat: daily`. */
function looksLikeMapping(texts: string[], index: number): boolean {
  if (OTHER_HEARTBEAT_KEY.test(texts[index])) return true;
  const value = texts[index].match(/^heartbeat\s*:(.*)$/i)?.[1].trim();
  if (value === undefined) return false;
  if (value !== "" && !value.startsWith("#")) return MAPPING_VALUE.test(value);
  let next = index + 1;
  while (next < texts.length && isBlankOrComment(texts[next])) next += 1;
  return /^\s+(?:[?&!*"'<]|[\w-]+\s*:)/.test(texts[next] ?? "");
}

/** Where a missing mapping goes, or what keeps it out. */
type MappingPlace =
  | { state: "off" | "unclear" }
  /** `asFrontMatter`: it needs front matter of its own. */
  | { state: "missing"; insertAt: number; asFrontMatter: boolean };

/**
 * The place for a mapping in a file in which RealTimeX finds none.
 *
 * With front matter only the front matter counts for the switch, and tasks come
 * from it or else from a `tasks:` key in the text. Without it RealTimeX reads
 * one block: from the first line that looks like a known key, indented or not,
 * to the next heading. A file whose first such line is neither its `tasks:` key nor
 * `main-task:` gets new front matter.
 */
function locateMapping(texts: string[]): MappingPlace {
  // A mapping where RealTimeX does not look still shows that somebody paused it. Any other
  // one may hold settings that a new mapping would override.
  const others = texts.flatMap((_line, index) => (looksLikeMapping(texts, index) ? [index] : []));
  if (others.some((index) => saysOff(texts, index))) return { state: "off" };
  if (others.length > 0) return { state: "unclear" };
  if (frontMatterClose(texts) !== null) {
    const open = texts.findIndex((line) => line.trim() !== "");
    return { state: "missing", insertAt: open + 1, asFrontMatter: false };
  }
  const start = texts.findIndex((line) => LOOSE_START_PATTERN.test(line.trim()));
  // Above `main-task:` as well: with front matter of its own RealTimeX's scheduler would read the
  // list below line by line, without skills and options.
  const isList = start >= 0 && (start === locateTaskSection(texts).header || /^main-?[tT]ask/.test(texts[start]));
  return { state: "missing", insertAt: isList ? start : 0, asFrontMatter: !isList };
}

/** A zone RealTimeX accepts in the mapping, or null. An invalid one would void the whole file. */
export function heartbeatTimeZone(
  timeZone: string | undefined = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string | null {
  if (!timeZone || !/^[A-Za-z][\w+-]*(\/[\w+-]+)*$/.test(timeZone)) return null;
  try {
    return new Intl.DateTimeFormat("en", { timeZone }) && timeZone;
  } catch {
    return null;
  }
}

export interface HeartbeatDeployEdit {
  content: string;
  /** `switched_on` when this edit added the mapping; otherwise what the file says. */
  state: "switched_on" | Exclude<HeartbeatSwitch, "missing">;
  /** Other scheduled tasks that the added mapping switches on as well. */
  alsoSwitchedOn: string[];
}

/**
 * What makes RealTimeX find a scheduled task that it doesn't find now, or null when that can't be
 * told. Each way is tried on the text first.
 */
export function adviseOnMissingTask(content: string, task: HeartbeatShellTask): string | null {
  if (content.length > LARGE_FILE) return null;
  const helps = (text: string) => {
    try {
      return deployHeartbeatShellTask(text, task).state !== "no_task";
    } catch {
      return false;
    }
  };
  if (helps(content)) return "Deploy the scout again to add it.";
  const lines = splitKeepingEols(content);
  const key = lines.findIndex((line) => /^\uFEFF?tasks\s*:/.test(line));
  if (key < 0) return null;
  const { mark, text } = splitMark(lines[key]);
  lines[key] = `${mark}${detectEol(content)}${text}`;
  return helps(lines.join("")) ? "Put an empty line above `tasks:` in the file, then deploy the scout again." : null;
}

/** Read-only view of the switch and the task, for a page that shows an existing deployment. */
export function readHeartbeatSwitch(content: string, name: string): HeartbeatSwitch {
  const file = readHeartbeat(content);
  if (!isKnown(file) || file.mistakes.length > 0 || findDoubtfulClose(content) !== null) return "unreadable";
  const { reading } = file;
  if (reading.settings !== "") {
    if (!isScheduled(content, reading, name)) return "no_task";
    return reading.enabled ? "on" : "off";
  }
  const { state } = locateMapping(splitKeepingEols(splitMark(content).text).map(lineText));
  // Without a mapping RealTimeX can find the task by its older reader.
  const isMaybeFound = state !== "off" && content.includes(name);
  if (!isScheduled(content, reading, name) && !isMaybeFound) return "no_task";
  return state === "unclear" ? "unreadable" : state;
}

/** The file with a heartbeat setting that says on, or null when none can be added. */
function addSwitch(content: string, timeZone: string | null): string | null {
  const { mark, text } = splitMark(content);
  const lines = splitKeepingEols(text);
  const texts = lines.map(lineText);
  const place = locateMapping(texts);
  if (place.state !== "missing") return null;
  const { insertAt, asFrontMatter } = place;
  const mapping = [
    "heartbeat:",
    "  enabled: true",
    ...(timeZone ? [`  timezone: ${timeZone}`] : []),
  ];
  const added = asFrontMatter
    ? ["---", ...mapping, "---", ""]
    : [...mapping, ...(texts[insertAt]?.trim() === "---" ? [] : [""])];
  const eol = detectEol(content);
  lines.splice(insertAt, 0, ...added.map((line) => line + eol));
  return mark + lines.join("");
}

/**
 * Upsert the task and switch the workspace's heartbeat on when the file has no
 * mapping yet. Call it only for a deploy or a settings save: a mapping makes the
 * file win over settings RealTimeX may still hold in its database.
 *
 * Throws like `upsertHeartbeatShellTask`, but looks at the file with both changes in it. It also
 * throws beside a task block that is indented as a whole, even when the task is in the file
 * already: RealTimeX would not read it, or no longer read the tasks in the block.
 *
 * An existing mapping is never changed, whatever its key looks like. Where none can be added, the
 * task is written all the same and `state` says so.
 */
export function deployHeartbeatShellTask(
  content: string,
  task: HeartbeatShellTask,
  timeZone: string | null = heartbeatTimeZone(),
): HeartbeatDeployEdit {
  return withAdvice(content, task, (one) => deployTask(one, task, timeZone));
}

function deployTask(original: string, task: HeartbeatShellTask, timeZone: string | null): HeartbeatDeployEdit {
  const before = readEditable(original, task.name);
  if (placeBesideIndentedList(original, before.reading, task.name)) throw refusalFor(before, task.name);
  const isMended = (mistake: HeartbeatMistake) => Boolean(mistake.isEmptyFrontMatter);
  if (before.reading.settings === "") {
    for (const edit of findEdits(original, before, task, isMended)) {
      const content = addSwitch(edit.content, timeZone);
      if (content === null) continue;
      const after = readHeartbeat(content);
      if (!isKnown(after) || after.mistakes.length > 0 || !isSafeEdit(before.reading, after.reading, task)) continue;
      if (!after.reading.enabled || !after.reading.tasks.some((one) => one.name === task.name && one.scheduled)) continue;
      const schedule = readNamed(content, after.reading);
      if (findHarm(before, schedule, task.name)) continue;
      const running = (schedule ?? []).filter((one) => isDue(one.task));
      if (!running.some(isNamed(task.name))) continue;
      const others = running.filter((one) => !isNamed(task.name)(one));
      return { content, state: "switched_on", alsoSwitchedOn: others.map((one) => one.task.name) };
    }
  }
  const content = placeTask(original, before, task, isMended);
  // Without the switch, empty front matter stays the mistake it is.
  const written = readHeartbeat(content);
  if (!written || written.mistakes.length > 0) throw refusalFor(before, task.name);
  const isFound = written.reading?.tasks.some((one) => one.name === task.name);
  const state = isFound ? readHeartbeatSwitch(content, task.name) : "no_task";
  return { content, state: state === "missing" ? "unreadable" : state, alsoSwitchedOn: [] };
}

export function defaultHeartbeatSkeleton(): string {
  return [
    "# Heartbeat Instructions",
    "",
    "## Mission",
    "",
    "Signals Snowball Seed Scout harvests candidate post URLs and queues Network Snowball runs on the calendar.",
    "",
    TASKS_HEADER,
  ].join("\n");
}
