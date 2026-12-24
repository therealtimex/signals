import {
  HEADING_PATTERN,
  LOOSE_START_PATTERN,
  outlineHeartbeat,
  readHeartbeatDocument,
  type HeartbeatOutline,
  type HeartbeatReading,
} from "@/lib/rtx/heartbeat-document";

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
   * below it are not its own, nor is text below them that is not another key, nor
   * anything below the `barrier`.
   */
  end: number;
  /** It has a doubtful long value, so it is never replaced. */
  doubtful: boolean;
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

/** Where the quotes or brackets that open at `at` close, and whether anything stands behind them. */
function findClosing(
  texts: string[],
  start: number,
  at: number,
  to: number,
): { line: number; clean: boolean } | null {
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
      if (!quote && depth === 0) return { line: index, clean: /^\s*(#|$)/.test(text.slice(at + 1)) };
    }
  }
  return null;
}

/** The indentation and dashes, the key, and the anchors or tags before a value. */
const VALUE_START =
  /^(\s*)((?:[-?](?:\s+|$))*)((?:"[^"]*"|'[^']*'|[^\s"'#:{[][^"'#:]*)?:(?:\s+|$))?(?:[&!]\S*(?:\s+|$))*/;

/** Where a value in quotes or brackets ends that goes on below the line it begins on. */
interface LongValue {
  /** Index of its last line. */
  line: number;
  /**
   * Whether a line in it looks like something of its own: a list item, a top-level key,
   * a comment or a new paragraph. The quote may just have been left open then.
   */
  doubtful: boolean;
}

/**
 * The long values of the items, by the line on which they begin. Such a value may go on
 * at the start of a line, where text looks like the end of the task. Where one does not
 * end properly the rest can't be told, so stop there.
 *
 * The items called `name` get replaced. A doubtful value in one is passed over, because
 * it could take the user's next task along.
 */
function findLongValues(
  texts: string[],
  { header, barrier, end, indent, inFrontMatter }: HeartbeatTaskSection,
  name: string,
): Map<number, LongValue> {
  const to = inFrontMatter ? end : barrier;
  const values = new Map<number, LongValue>();
  const isOutside = (line: string) => line.trim() !== "" && indentOf(line) <= indent.length;
  const isItem = (line: string) => isDash(line) && indentOf(line) === indent.length;
  /** Index after the lines of the item at `start`, as far as they are indented. */
  const endOfLines = (start: number) => {
    let next = start + 1;
    while (next < to && (isBlankOrComment(texts[next]) || !isOutside(texts[next]))) next += 1;
    return next;
  };
  const isNamed = (start: number) =>
    taskItemName(texts.slice(start, endOfLines(start))) === name;
  /** Index after the lines of the last item called `name`. */
  let ownEnd = 0;
  /** Lines deeper than this one are plain or block text, in which quotes mean nothing. */
  let textIndent: number | null = null;
  for (let index = header + 1; index < to; index += 1) {
    const line = texts[index];
    if (isBlankOrComment(line)) continue;
    if (isItem(line) && isNamed(index)) ownEnd = endOfLines(index);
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
    if (closing?.line === index) continue;
    const doubtful = texts.slice(index + 1, (closing?.line ?? index) + 1).some(
      (one, at) =>
        isOutside(one) &&
        (isDash(one) || /^(#|(heartbeat|tasks)\s*:)/.test(one) || texts[index + at].trim() === ""),
    );
    if (index < ownEnd && (!closing?.clean || doubtful)) {
      index = ownEnd - 1;
      continue;
    }
    if (!closing?.clean) break;
    if (doubtful) {
      // A copy of the scout in it is more likely an item behind a quote left open.
      let copy = index + 1;
      while (copy <= closing.line && !(isItem(texts[copy]) && isNamed(copy))) copy += 1;
      if (copy <= closing.line) break;
    }
    values.set(index, { line: closing.line, doubtful });
    index = closing.line;
  }
  return values;
}

/** A line of an item that lines below can belong to. */
interface OwnerLine {
  indent: number;
  dash: boolean;
  /** It ends with its key or dash, so its value stands below. */
  open: boolean;
}

/** Add a line to those of its item. Lines at its indentation or deeper own nothing any more. */
function addOwner(owners: OwnerLine[], line: string): void {
  const indent = indentOf(line);
  while (owners.length > 0 && owners[owners.length - 1].indent >= indent) owners.pop();
  owners.push({ indent, dash: isDash(line), open: /[:-]\s*(#.*)?$/.test(line) });
}

/**
 * Whether the item with these `owners` goes on below an unindented `#` line, given
 * the `next` line with content. The lines of an item stand deeper than its dash. A
 * deeper dash can also begin another list, so it needs a list or an open key above it.
 */
function itemContinuesBelow(
  owners: OwnerLine[],
  comment: string,
  next: string | undefined,
  inFrontMatter: boolean,
): boolean {
  if (next === undefined || indentOf(next) <= owners[0].indent) return false;
  // Outside front matter a heading ends the block: only a key looks like the rest of a task.
  if (!inFrontMatter && HEADING_PATTERN.test(comment)) return KEY_LINE.test(next);
  if (!isDash(next)) return true;
  const owner = owners.findLast((line) => line.indent <= indentOf(next));
  return owner !== undefined && (owner.open || (owner.dash && owner.indent === indentOf(next)));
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
 */
function locateTaskSection(
  texts: string[],
  longValues: Map<number, LongValue> = new Map(),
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
  let owners: OwnerLine[] = [];
  /** Text at the list's own indentation or less ends the item, but may be a slip inside it. */
  let ended = false;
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
      if (open && itemContinuesBelow(owners, line, next, inFrontMatter)) continue;
      if (next === undefined || !isDash(next)) break;
      open = null;
    } else if (isDash(line) && indentOf(line) === (indent ?? indentOf(line))) {
      indent = indentOf(line);
      open = { start: index, end: index + 1, tail: index + 1, doubtful: false };
      items.push(open);
      owners = [];
      ended = false;
      addOwner(owners, line);
    } else if (indentOf(line) === 0) {
      // Another unindented line is a new top-level key or prose.
      break;
    } else if (indentOf(line) <= (indent ?? 0)) {
      // A comment there can stand between two of the item's lines.
      if (!open || line.trimStart().startsWith("#")) continue;
      open.tail = index + 1;
      ended = true;
    } else if (open) {
      open.tail = index + 1;
      if (ended || line.trimStart().startsWith("#")) continue;
      addOwner(owners, line);
      if (open.start < barrier && index > barrier) continue;
      if (open.end === index || KEY_LINE.test(line)) open.end = index + 1;
    }
    const value = longValues.get(index);
    if (open && value) {
      index = value.line;
      open.tail = index + 1;
      open.end = index + 1;
      open.doubtful ||= value.doubtful;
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

/** Whether the name stands anywhere but in the task's own entries, also in a text or a comment. */
function isNamedElsewhere(content: string, name: string): boolean {
  const texts = splitKeepingEols(splitMark(content).text).map(lineText);
  const own = locateTaskSection(texts).items.filter(
    ({ start, end }) => taskItemName(texts.slice(start, end)) === name,
  );
  const isOwn = (index: number) => own.some(({ start, tail }) => start <= index && index < tail);
  return texts.some((line, index) => line.includes(name) && !isOwn(index));
}

/** Two readings of one kind are comparable; those of two kinds are not. */
type HeartbeatReader = (content: string) => HeartbeatOutline | "rejected" | "unknown";

/** The reader for an edit of this file: the strict one, or the one that knows every form. */
function readerFor(content: string): HeartbeatReader {
  return readHeartbeatDocument(content)
    ? (text) => readHeartbeatDocument(text) ?? "unknown"
    : outlineHeartbeat;
}

/**
 * Whether RealTimeX reads the task in `after` as it was written, and every other
 * one as in `before`, in the same order, none of them with the task's name as its id.
 */
function isSafeEdit(
  before: HeartbeatOutline | "rejected",
  after: HeartbeatOutline | "rejected" | "unknown",
  task: HeartbeatShellTask,
  read: HeartbeatReader,
): boolean {
  if (after === "unknown") return false;
  // RealTimeX runs nothing in a file with a mistake, so there is nothing to compare.
  if (after === "rejected") return before === "rejected";
  const alone = read(`${TASKS_HEADER}\n${serializeTask(task)}\n`);
  const written = typeof alone === "string" ? undefined : alone.tasks[0];
  const isOwn = (one: { name: string }) => one.name === task.name;
  const own = after.tasks.filter(isOwn);
  // Lines that stood below the list can become part of the task.
  if (own.length > 1 || own.some((one) => one.source !== written?.source)) return false;
  if (after.tasks.some((one) => !isOwn(one) && one.id === task.name)) return false;
  if (before === "rejected") return true;
  const others = ({ tasks }: HeartbeatOutline) =>
    JSON.stringify(tasks.flatMap((one) => (isOwn(one) ? [] : [one.source])));
  return others(after) === others(before);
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
function placeBesideIndentedList(content: string, name: string): "inside" | "below" | "none" | null {
  const texts = splitKeepingEols(splitMark(content).text).map(lineText);
  const block = findIndentedList(texts);
  if (!block) return null;
  const { items } = locateTaskSection(texts);
  // The name can be written in many ways. In a file with a mistake any mention counts.
  const reading = outlineHeartbeat(content);
  if (reading === "unknown") return "inside";
  const isInside = reading !== "rejected"
    ? reading.tasks.some((one) => one.name === name)
    : texts.slice(block.start, block.end).some((line, at) => {
        const index = block.start + at;
        const isInItem = items.some((item) => index >= item.start && index < item.end);
        return line.includes(name) && !isInItem;
      });
  if (isInside) return "inside";
  const isBelow = items.some((item) => taskItemName(texts.slice(item.start, item.end)) === name);
  return isBelow ? "below" : "none";
}

function refusal(name: string): Error {
  return new Error(
    `Signals did not change HEARTBEAT.md, because with the task "${name}" in it RealTimeX would reject the file or read a task in it differently. Check that no other task uses "${name}" as its id, and that all tasks stand under one \`tasks:\` key at the start of a line, each as its own \`- name:\` item. Then try again.`,
  );
}

/** For a file with a mistake, or a form Signals doesn't know, in which it can't compare the tasks. */
function unreadableRefusal(): Error {
  return new Error(
    "Signals did not change HEARTBEAT.md, because it can't read the file for certain and could change another task without noticing. If RealTimeX shows an error for the file, correct that first. Often a quote or bracket isn't closed, or a text begins with `*` or `!`; put such a text in quotes. Then try again.",
  );
}

/**
 * Write the task into the file's `tasks:` list and leave every other line alone.
 * Throws, with a message for the user, instead of returning a file in which
 * another task is changed or no longer runs.
 */
export function upsertHeartbeatShellTask(
  content: string,
  task: HeartbeatShellTask,
): string {
  // Guard here as well as at the caller: silently appending a second `tasks:`
  // key is worse than refusing, so no caller may reach that path by accident.
  const { mark, text } = splitMark(content);
  const unsupported = findUnsupportedTasksRepresentation(text);
  if (unsupported) {
    throw new Error(unsupported);
  }

  // The one that RealTimeX runs can't be changed there, so don't say that it was.
  if (placeBesideIndentedList(content, task.name) === "inside") {
    throw typeof outlineHeartbeat(content) === "string" ? unreadableRefusal() : refusal(task.name);
  }

  const read = readerFor(content);
  const before = read(content);
  if (before === "unknown") throw unreadableRefusal();
  // The id of another task is easy to miss in a file with a mistake.
  if (before === "rejected" && isNamedElsewhere(content, task.name)) throw unreadableRefusal();
  // The scout goes last, because RealTimeX takes the first task for its default one.
  // Only when that would change another task it goes on top, where it can split none.
  // A task that a comment line cuts before it says what to do has to stay the first one.
  const isBroken = before === "rejected";
  const isCut = isBroken ? !isLastTaskWhole(text) : !before.isWhole;
  const texts = splitKeepingEols(text).map(lineText);
  // Where RealTimeX doesn't look, the task may only stand when Signals reads the file for certain
  // and RealTimeX finds no task at all, which the user is then told, or when an old entry below
  // an indented block is replaced.
  const isEmpty = !isBroken && read !== outlineHeartbeat && before.tasks.length === 0;
  const mayBeUnseen = isEmpty || findIndentedList(texts) !== null;
  let unseen: string | null = null;
  const places: Place[] = [
    ...(isCut ? (["below"] as const) : []),
    "last",
    "close",
    "closer",
    "first",
  ];
  for (const place of places) {
    const next = writeTask(text, task, place, isBroken);
    if (next === null) continue;
    const after = read(mark + next);
    if (!isSafeEdit(before, after, task, read)) continue;
    // A `tasks:` line in a long text of the setting is not the list.
    if (typeof before !== "string" && typeof after !== "string" && after.besides !== before.besides) continue;
    const isSeen = typeof after === "string" || after.tasks.some((one) => one.name === task.name);
    if (isSeen || isCut) return mark + next;
    unseen ??= mark + next;
  }
  if (unseen !== null && mayBeUnseen) return unseen;
  throw isBroken ? unreadableRefusal() : refusal(task.name);
}

/**
 * Write the paused task for a removal. Where it can't be added, for example beside an indented
 * block, and RealTimeX reads no task of its name, there is nothing to pause and the file stays
 * as it is.
 */
export function retireHeartbeatShellTask(content: string, task: HeartbeatShellTask): string {
  if (placeBesideIndentedList(content, task.name) === "none") return content;
  try {
    return upsertHeartbeatShellTask(content, task);
  } catch (error) {
    const reading = outlineHeartbeat(content);
    const isGone =
      typeof reading !== "string" &&
      !reading.tasks.some((one) => one.name === task.name || one.id === task.name);
    if (isGone) return content;
    throw error;
  }
}

/**
 * Where the last item ends when lines of it stand below a `#` line that cuts it, or null.
 * Every deeper line is one, up to a heading outside front matter. RealTimeX stops there,
 * so a scout below is not read before the item is mended. That is only right for the
 * first item, which must stay the first, or when the line above it would split a list,
 * as `#  - beta` does between two skills. Any other text there may be a new section.
 */
function endOfCutItem(texts: string[], last: HeartbeatTaskItem, section: HeartbeatTaskSection) {
  const { items, barrier, end, inFrontMatter } = section;
  const indent = section.indent.length;
  const { tail } = last;
  if (!inFrontMatter && tail > barrier) return last === items[0] ? tail : null;
  const isCutByHeading = !inFrontMatter && tail === barrier;
  if (isCutByHeading) {
    const above = texts[tail - 1];
    const below = texts[barrier + 1] ?? "";
    const goesOn = isDash(above) && isDash(below) && indentOf(above) === indentOf(below);
    if (!goesOn || indentOf(below) <= indent) return null;
  }
  let cutEnd: number | null = null;
  for (let index = tail; index < (isCutByHeading ? texts.length : end); index += 1) {
    if (index > barrier && HEADING_PATTERN.test(texts[index])) break;
    if (isBlankOrComment(texts[index])) continue;
    if (indentOf(texts[index]) <= indent) break;
    cutEnd = index + 1;
  }
  return cutEnd;
}

/**
 * Whether words that belong to the task above slipped to the start of a line: `goesOn` when
 * more of that task follows them, `maybe` when they stand right below it. After a blank line
 * they are a paragraph of their own.
 */
function findSlip(texts: string[], at: number): "goesOn" | "maybe" | null {
  const isText = (line: string) => line.trim() !== "";
  const index = texts.findIndex((line, one) => one >= at && isText(line));
  if (index < 0 || /^(?:\s|#|-(?:\s|$)|---|[\w-]+\s*:)/.test(texts[index])) return null;
  const next = texts.slice(index + 1).find(isText) ?? "";
  if (/^\s/.test(next) && !isDash(next)) return "goesOn";
  return index === at ? "maybe" : null;
}

/**
 * Where a new task goes: `last` with a blank line above it. A text that keeps its
 * blank lines (`|+`) at the end of the list would get that one too, so `close` goes
 * below the blank lines that are there, and `closer` above the last of them. `below`
 * goes behind a last item that a comment line cuts, if there is one.
 */
type Place = "below" | "last" | "close" | "closer" | "first";

/** Whether the last task RealTimeX can see says what to do above a comment line that cuts it. */
function isLastTaskWhole(content: string): boolean {
  const texts = splitKeepingEols(content).map(lineText);
  const { items, barrier, inFrontMatter } = locateTaskSection(texts);
  const last = items.filter((item) => item.start < barrier).at(-1);
  if (!last) return true;
  // RealTimeX goes on below the comment line in front matter, and when it is no heading.
  if (inFrontMatter || last.tail < barrier) return false;
  return texts
    .slice(last.start, Math.min(last.tail, barrier))
    .some((line) => /^\s*(?:-\s+)?(?:prompt|command)\s*:/.test(line));
}

/**
 * The file with the task in it, or null when it would run into other text there. In a file
 * with a mistake (`isBroken`) the task also has to stand right once the mistake is corrected.
 */
function writeTask(
  content: string,
  task: HeartbeatShellTask,
  place: Place,
  isBroken: boolean,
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
  const longValues = findLongValues(texts, locateTaskSection(texts), task.name);
  const section = locateTaskSection(texts, longValues);
  const { header, items, indent, barrier, end } = section;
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
  const own = items.filter(
    (item) => !item.doubtful && taskItemName(texts.slice(item.start, item.end)) === task.name,
  );
  // Lines below a comment inside the old entry would be left behind. In a file that can be read
  // the comparison notices that.
  const isRest = ({ end: from, tail }: HeartbeatTaskItem) =>
    texts.slice(from, tail).some((line) => !isBlankOrComment(line));
  if (isBroken && own.some(isRest)) return null;
  const last = items.filter((item) => item.start < barrier).at(-1);
  const cutEnd =
    place === "below" && last ? endOfCutItem(texts, last, section) : null;
  if (place === "below" && cutEnd === null) return null;
  const kept =
    own.find((item) => item.start < barrier) ??
    own.find(({ start }) => cutEnd !== null && !texts.slice(cutEnd, start).join("").trim()) ??
    (canAdd ? undefined : own[0]);
  if (!kept && !canAdd) return null;
  for (const duplicate of own.filter((item) => item !== kept).reverse()) {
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
    if (isBroken && findSlip(texts, end) === "goesOn") return null;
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
    if (cutEnd !== null) at = cutEnd;
    else if (last && place !== "first") at = last.tail > barrier ? last.start : last.tail;
    const isClose = place === "close" || place === "closer";
    if (isClose) {
      const tail = at;
      while (at < end && texts[at].trim() === "") at += 1;
      if (place === "closer") at -= 1;
      if (at < tail) return null;
    }
    // Deeper text that begins no item would become part of the task, and below the last
    // item a deeper dash belongs to that one.
    const follows = texts.slice(at, end).find((line) => !isBlankOrComment(line)) ?? "";
    if (indentOf(follows) >= Math.max(indent.length, 1) && !isDash(follows)) return null;
    if (place !== "first" && isDash(follows) && indentOf(follows) > indent.length) return null;
    if (place !== "first" && isBroken && findSlip(texts, at)) return null;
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

  // `tasks: []` hides the list from RealTimeX, and so does a comment after the
  // colon in its older reader. The comment moves to a line of its own.
  const value = texts[header].match(TASKS_KEY_PATTERN)?.[1].trim() ?? "";
  if (value !== "") {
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

/** Whether a `heartbeat:` key at `index` has exactly one `enabled` with the given value. */
function mappingEnabled(texts: string[], index: number, end: number): "true" | "false" | null {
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
    for (let line = index + 1; line < end; line += 1) {
      const text = texts[line];
      if (text.trim() === "" || text.trimStart().startsWith("#")) continue;
      const indent = indentOf(text);
      if (indent <= root) break;
      childIndent ??= indent;
      const match = indent === childIndent && text.trim().match(/^enabled\s*:(?:\s+(.*))?$/);
      if (match) values.push(stripInlineComment(match[1] ?? ""));
    }
  }
  if (values.length !== 1) return null;
  if (/^(true|True|TRUE)$/.test(values[0])) return "true";
  return /^(false|False|FALSE)$/.test(values[0]) ? "false" : null;
}

/**
 * A key that can be `heartbeat` in a form RealTimeX or `locateMapping` doesn't know: in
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

/** Where the mapping stands or goes. */
interface HeartbeatMappingPlace {
  /** `unclear` when a setting stands where RealTimeX may not look for it, or under another key. */
  state: "on" | "off" | "missing" | "unclear";
  /** Whether RealTimeX looks for it there. */
  isFound: boolean;
  /** `off` because the file says so, not because the mapping is unclear. */
  paused: boolean;
  /** Line index for a missing mapping. */
  insertAt: number;
  /** Whether a missing mapping needs front matter of its own. */
  asFrontMatter: boolean;
}

/**
 * Find the mapping where RealTimeX looks for it (`parseHeartbeatDesiredState`),
 * or the place for a missing one.
 *
 * With front matter only the front matter counts for the switch, and tasks come
 * from it or else from a `tasks:` key in the text. Without it RealTimeX reads
 * one block: from the first line that looks like a known key, indented or not,
 * to the next heading. A file whose first such line is not its `tasks:` key gets
 * new front matter.
 *
 * This only looks for lines. Whether RealTimeX accepts the file, and finds the
 * task in it, is for `readHeartbeatDocument` to say.
 */
function locateMapping(texts: string[]): HeartbeatMappingPlace {
  const place = (state: HeartbeatMappingPlace["state"], insertAt = 0, asFrontMatter = false) => ({
    state,
    isFound: false,
    paused: false,
    insertAt,
    asFrontMatter,
  });
  const close = frontMatterClose(texts);
  const start =
    close === null
      ? texts.findIndex((line) => LOOSE_START_PATTERN.test(line.trim()))
      : texts.findIndex((line) => line.trim() !== "") + 1;
  const heading = texts.findIndex((line, index) => index > start && HEADING_PATTERN.test(line));
  const end = close !== null && close >= 0 ? close : heading < 0 ? texts.length : heading;

  if (start >= 0) {
    const block = texts.slice(start, end);
    const root = indentOf(block.find((line) => !isBlankOrComment(line)) ?? "");
    const mapping = block.findIndex(
      (line) => indentOf(line) === root && /^\s*heartbeat\s*:/.test(line),
    );
    if (mapping >= 0) {
      const enabled = mappingEnabled(texts, start + mapping, end);
      const state = enabled === "true" ? "on" : "off";
      return { ...place(state), isFound: true, paused: enabled === "false" };
    }
  }
  // A mapping where RealTimeX does not look still shows that somebody paused it. Any other
  // one may hold settings that a new mapping would override.
  const others = texts.flatMap((_line, index) => (looksLikeMapping(texts, index) ? [index] : []));
  if (others.some((index) => mappingEnabled(texts, index, texts.length) === "false")) {
    return { ...place("off"), paused: true };
  }
  if (others.length > 0) return place("unclear");
  if (close !== null) return place("missing", start);
  return start >= 0 && start === locateTaskSection(texts).header
    ? place("missing", start)
    : place("missing", 0, true);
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

const isScheduled = (reading: HeartbeatReading, name: string) =>
  reading.tasks.some((task) => task.name === name && task.scheduled);

function describeSwitch(
  { state, isFound, paused }: HeartbeatMappingPlace,
  reading: HeartbeatReading | null,
  content: string,
  name: string,
): HeartbeatSwitch {
  // The sentence for `off` names one thing to do. In a broken file that is not enough.
  if (!reading) return state === "off" && !paused ? "off" : "unreadable";
  // RealTimeX can know a key that `locateMapping` doesn't, such as one in quotes.
  const isRead = !isFound && reading.settings !== "";
  const says = isRead ? (reading.enabled ? "on" : "off") : state;
  // Without a mapping RealTimeX can find the task by its older reader.
  const isMaybeFound = !isRead && state !== "off" && content.includes(name);
  if (!isScheduled(reading, name) && (isFound || !isMaybeFound)) return "no_task";
  return says === "unclear" ? "unreadable" : says;
}

/** Read-only view of the switch and the task, for a page that shows an existing deployment. */
export function readHeartbeatSwitch(content: string, name: string): HeartbeatSwitch {
  const place = locateMapping(splitKeepingEols(splitMark(content).text).map(lineText));
  return describeSwitch(place, readHeartbeatDocument(content), content, name);
}

/**
 * Upsert the task and switch the workspace's heartbeat on when the file has no
 * mapping yet. Call it only for a deploy or a settings save: a mapping makes the
 * file win over settings RealTimeX may still hold in its database.
 *
 * Throws beside a task block that is indented as a whole, even when the task is in the
 * file already: RealTimeX would not read it, or no longer read the tasks in the block.
 *
 * An existing mapping is never changed, whatever its key looks like. Where none can be added, the
 * task is written all the same and `state` says so.
 */
export function deployHeartbeatShellTask(
  original: string,
  task: HeartbeatShellTask,
  timeZone: string | null = heartbeatTimeZone(),
): HeartbeatDeployEdit {
  if (placeBesideIndentedList(original, task.name)) throw refusal(task.name);
  const content = upsertHeartbeatShellTask(original, task);
  const { mark, text } = splitMark(content);
  const lines = splitKeepingEols(text);
  const texts = lines.map(lineText);
  const place = locateMapping(texts);
  const { insertAt, asFrontMatter } = place;
  const reading = readHeartbeatDocument(content);
  const unchanged = (value: HeartbeatDeployEdit["state"]) => ({
    content,
    state: value,
    alsoSwitchedOn: [],
  });
  const now = describeSwitch(place, reading, content, task.name);
  if (place.state !== "missing" && now !== "missing") return unchanged(now);
  // New front matter would hide a mapping in the block, so nothing in it may be unknown.
  const read = readerFor(content);
  const known = read(content);
  if (known === "unknown" || (known === "rejected" ? asFrontMatter : known.settings)) {
    return unchanged(now === "missing" ? "unreadable" : now);
  }

  const eol = detectEol(original);
  const mapping = [
    "heartbeat:",
    "  enabled: true",
    ...(timeZone ? [`  timezone: ${timeZone}`] : []),
  ];
  const added = asFrontMatter
    ? ["---", ...mapping, "---", ""]
    : [...mapping, ...(texts[insertAt]?.trim() === "---" ? [] : [""])];
  lines.splice(insertAt, 0, ...added.map((line) => line + eol));
  let switched = mark + lines.join("");
  let after = readHeartbeatDocument(switched);
  if (!reading && after && !isScheduled(after, task.name)) {
    // Front matter that holds only a comment is readable once the mapping stands in it.
    // Then the place for the scout can be chosen for what RealTimeX reads.
    switched = upsertHeartbeatShellTask(switched, task);
    after = readHeartbeatDocument(switched);
  }
  if (after && !isScheduled(after, task.name)) return unchanged(reading ? "no_task" : "unreadable");
  if (!after?.enabled || !isSafeEdit(known, read(switched), task, read)) {
    return unchanged("unreadable");
  }
  return {
    content: switched,
    state: "switched_on",
    alsoSwitchedOn: after.tasks.flatMap((one) =>
      one.scheduled && one.name !== task.name ? [one.name] : [],
    ),
  };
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
