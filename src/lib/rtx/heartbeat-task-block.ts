import {
  HEADING_PATTERN,
  LOOSE_START_PATTERN,
  readHeartbeatDocument,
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
   * anything below the `barrier` outside front matter.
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
   * Index of the first heading or unindented comment. The scout goes above it, also
   * in front matter, where RealTimeX's older task list can stop there too.
   */
  barrier: number;
  /** Index of the line where RealTimeX stops reading the block. */
  end: number;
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

/**
 * Whether the item that starts at `start` goes on below the unindented `#` line
 * at `index`. Its lines stand deeper than its dash. A deeper dash can also begin
 * another list, so it needs a list or an open key of this item above it.
 */
function itemContinuesBelow(
  texts: string[],
  start: number,
  index: number,
  inFrontMatter: boolean,
): boolean {
  const next = texts.slice(index).find((line) => !isBlankOrComment(line));
  if (next === undefined || indentOf(next) <= indentOf(texts[start])) return false;
  // Outside front matter a heading ends the block: only a key looks like the rest of a task.
  if (!inFrontMatter && HEADING_PATTERN.test(texts[index])) {
    return KEY_LINE.test(next);
  }
  if (!isDash(next)) return true;
  const owner = texts
    .slice(start, index)
    .findLast((line) => !isBlankOrComment(line) && indentOf(line) <= indentOf(next));
  if (owner === undefined) return false;
  return (isDash(owner) && indentOf(owner) === indentOf(next)) || /[:-]\s*(#.*)?$/.test(owner);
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
function locateTaskSection(texts: string[]): HeartbeatTaskSection {
  const header = texts.findIndex((line) => {
    const match = line.match(TASKS_KEY_PATTERN);
    return match ? isExpandableTasksValue(match[1]) : false;
  });
  const items: HeartbeatTaskItem[] = [];
  const last = texts.length;
  if (header < 0) return { header, items, indent: "", barrier: last, end: last };

  const close = frontMatterClose(texts) ?? -1;
  const inFrontMatter = header < close;
  const heading = texts.findIndex((line, index) => index > header && HEADING_PATTERN.test(line));
  const barrier = heading < 0 ? last : heading;

  // Anchor to the exact list indentation so a `- ` inside a multiline block
  // scalar does not look like a new task.
  let indent: number | null = null;
  let open: HeartbeatTaskItem | null = null;
  for (let index = header + 1; index < (inFrontMatter ? close : last); index += 1) {
    const line = texts[index];
    if (line.trim() === "") continue;
    if (line.startsWith("#")) {
      if (open && itemContinuesBelow(texts, open.start, index, inFrontMatter)) continue;
      const next = texts.slice(index).find((text) => !isBlankOrComment(text));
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
      // Text there ends the item; a comment can stand between two of its lines.
      if (!line.trimStart().startsWith("#")) open = null;
    } else if (open) {
      open.tail = index + 1;
      if (line.trimStart().startsWith("#")) continue;
      if (!inFrontMatter && open.start < barrier && index > barrier) continue;
      if (open.end === index || KEY_LINE.test(line)) open.end = index + 1;
    }
  }
  return { header, items, indent: " ".repeat(indent ?? 0), barrier, end: inFrontMatter ? close : barrier };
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

/**
 * Whether RealTimeX reads the task in `after` as it was written, and every other
 * one as in `before`, in the same order.
 */
function isSafeEdit(
  before: HeartbeatReading | null,
  after: HeartbeatReading | null,
  task: HeartbeatShellTask,
): boolean {
  // Lines that stood below the list can become part of the task.
  const [written] = readHeartbeatDocument(`${TASKS_HEADER}\n${serializeTask(task)}\n`)?.tasks ?? [];
  const own = after?.tasks.filter((one) => one.name === task.name) ?? [];
  if (own.some((one) => one.source !== written?.source)) return false;
  // A file that can't be read as a whole gives nothing to compare, and an example
  // counts as a task only as long as there is no real list.
  if (!before || before.fromExample) return true;
  const others = (reading: HeartbeatReading) =>
    JSON.stringify(reading.tasks.filter((one) => one.name !== task.name).map((one) => one.source));
  return after !== null && others(after) === others(before);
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
  const unsupported = findUnsupportedTasksRepresentation(content);
  if (unsupported) {
    throw new Error(unsupported);
  }

  const before = readHeartbeatDocument(content);
  // Directly below the key no item can be split, wherever the last one ends. In a
  // file that can't be read nothing can be compared, so only that place is safe.
  for (const place of before ? (["last", "first"] as const) : (["first"] as const)) {
    const next = writeTask(content, task, place);
    if (next !== null && isSafeEdit(before, readHeartbeatDocument(next), task)) return next;
  }
  throw new Error(
    `Signals did not change HEARTBEAT.md, because with the task "${task.name}" in it RealTimeX would reject the file or read a task in it differently. Check that no other task uses "${task.name}" as its id, and that all tasks stand under one \`tasks:\` key at the start of a line, each as its own \`- name:\` item. Then try again.`,
  );
}

/** The file with the task in it, or null when it would run into the text below. */
function writeTask(
  content: string,
  task: HeartbeatShellTask,
  place: "first" | "last",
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
  const { header, items, indent, barrier, end } = locateTaskSection(texts);
  const serialized = serializeTask(task, indent).split("\n");

  if (header < 0) {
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
    (item) => taskItemName(texts.slice(item.start, item.end)) === task.name,
  );
  const kept = own.find((item) => item.start < barrier);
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
    const last = place === "first" ? undefined : items.filter((item) => item.start < barrier).at(-1);
    const at = !last ? header + 1 : last.tail > barrier ? last.start : last.tail;
    // Deeper text that begins no item would become part of the task.
    const follows = texts.slice(at, end).find((line) => !isBlankOrComment(line)) ?? "";
    if (indentOf(follows) >= Math.max(indent.length, 1) && !isDash(follows)) return null;
    if (!lines[at - 1].endsWith("\n")) lines[at - 1] += eol;
    const next = texts[at];
    const separate = next !== undefined && next.trim() !== "" && next.trim() !== "---";
    lines.splice(
      at,
      0,
      ...["", ...serialized, ...(separate ? [""] : [])].map((line) => line + eol),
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
 * - `unreadable`: RealTimeX rejects the file, does not find the task in it, or
 *   this module can't tell. Nothing may be said to run then.
 */
export type HeartbeatSwitch = "on" | "off" | "missing" | "unreadable";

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

/** Where the mapping stands or goes. */
interface HeartbeatMappingPlace {
  state: "on" | "off" | "missing";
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
      return { ...place(enabled === "true" ? "on" : "off"), paused: enabled === "false" };
    }
  }
  // A mapping where RealTimeX does not look still shows that somebody paused it.
  const pausedElsewhere = texts.some(
    (line, index) =>
      /^heartbeat\s*:/.test(line) && mappingEnabled(texts, index, texts.length) === "false",
  );
  if (pausedElsewhere) return { ...place("off"), paused: true };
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
  state: "switched_on" | "on" | "off" | "unreadable";
  /** Other scheduled tasks that the added mapping switches on as well. */
  alsoSwitchedOn: string[];
}

/** Read-only view of the switch, for a page that shows an existing deployment. */
export function readHeartbeatSwitch(content: string): HeartbeatSwitch {
  const { state, paused } = locateMapping(splitKeepingEols(content.replace(/^\uFEFF/, "")).map(lineText));
  // The sentence for `off` names one thing to do. In a broken file that is not enough.
  return (state !== "off" || paused) && !readHeartbeatDocument(content) ? "unreadable" : state;
}

/**
 * Upsert the task and switch the workspace's heartbeat on when the file has no
 * mapping yet. Call it only for a deploy or a settings save: a mapping makes the
 * file win over settings RealTimeX may still hold in its database.
 *
 * An existing mapping is never changed. Where the mapping can't be added, the
 * task is written all the same and `state` says so.
 */
export function deployHeartbeatShellTask(
  original: string,
  task: HeartbeatShellTask,
  timeZone: string | null = heartbeatTimeZone(),
): HeartbeatDeployEdit {
  // A byte-order mark hides a key on the first line from the matchers here. An
  // inline list behind one is not refused today, so leave that file as it is read.
  const marked = original.startsWith("\uFEFF");
  const bom = marked && !findUnsupportedTasksRepresentation(original.slice(1)) ? "\uFEFF" : "";
  const source = original.slice(bom.length);
  const content = upsertHeartbeatShellTask(source, task);
  const lines = splitKeepingEols(content);
  const texts = lines.map(lineText);
  const { state, insertAt, asFrontMatter } = locateMapping(texts);
  const reading = readHeartbeatDocument(content);
  const found = (read: HeartbeatReading | null) =>
    read !== null && read.enabled && read.tasks.some((one) => one.name === task.name);
  const unchanged = (value: HeartbeatDeployEdit["state"]) => ({
    content: bom + content,
    state: value,
    alsoSwitchedOn: [],
  });
  if (state === "off") return unchanged(readHeartbeatSwitch(content) === "off" ? "off" : "unreadable");
  if (state === "on") return unchanged(found(reading) ? "on" : "unreadable");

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
  const switched = lines.join("");
  // Front matter that holds only a comment is readable once the mapping stands in it.
  const after = readHeartbeatDocument(switched);
  if (!after || !found(after) || !isSafeEdit(reading, after, task)) {
    return unchanged("unreadable");
  }
  return {
    content: bom + switched,
    state: "switched_on",
    alsoSwitchedOn: after.tasks
      .filter((one) => one.scheduled && one.name !== task.name)
      .map((one) => one.name),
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
