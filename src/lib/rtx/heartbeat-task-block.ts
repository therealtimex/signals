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

/**
 * RealTimeX ends a block outside front matter at such a line, also when it is
 * meant as a YAML comment.
 */
const HEADING_PATTERN = /^#{1,6}\s+/;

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
  /** Index after the item's last own line; trailing blanks and outer comments are not its own. */
  end: number;
}

interface HeartbeatTaskSection {
  /** Index of the `tasks:` line this module edits, or -1. */
  header: number;
  /** Every item, also those behind `cut`. */
  items: HeartbeatTaskItem[];
  /** Indentation of the list items, so new lines match the file. */
  indent: string;
  /** Index of the line where RealTimeX stops reading the tasks. Items behind it never run. */
  cut: number;
  /**
   * Index of the first heading or unindented comment. The scout goes above it, also
   * in front matter, where RealTimeX's older task list can stop there too.
   */
  barrier: number;
}

/** A key of a task, on a line of its own: what follows a comment inside an item. */
const TASK_KEY_LINE =
  /^\s+(id|name|default|interval|cron|executor|command|cwd|timeout|agent|agent-?type|agent-?provider|provider|model|runtime-?options|skills|preferred-?skills|prompt)\s*:(\s|$)/i;

/** Whether an item goes on below the unindented `#` line at `index`. */
function itemContinuesBelow(lines: string[], index: number): boolean {
  const next = lines.slice(index).find((line) => !line.trimStart().startsWith("#"));
  return next !== undefined && TASK_KEY_LINE.test(next);
}

/** Index of the line that closes the front matter; -1 when it is not closed, null without any. */
function frontMatterClose(texts: string[]): number | null {
  const open = texts.findIndex((line) => line.trim() !== "");
  if (open < 0 || !texts[open].trim().startsWith("---")) return null;
  return texts.findIndex((line, index) => index > open && line.trim() === "---");
}

/**
 * Whether this line ends the tasks section.
 *
 * `#` is ambiguous in a HEARTBEAT.md: it opens a YAML comment inside the block
 * and a markdown heading after it. Treat it as a comment only when another task
 * item still follows, or right below it another key of the same item. Ending the
 * section early would strand later tasks in the trailing content and let the
 * upsert append a duplicate, or write into the middle of an item.
 */
function endsTaskSection(lines: string[], index: number): boolean {
  const line = lines[index];
  if (line.trim() === "") return false;
  // Indented lines and list items are part of the block.
  if (/^\s/.test(line) || /^-(\s|$)/.test(line)) return false;

  if (line.startsWith("#")) {
    if (itemContinuesBelow(lines, index)) return false;
    for (let probe = index + 1; probe < lines.length; probe += 1) {
      const next = lines[probe];
      if (next.trim() === "" || next.trimStart().startsWith("#")) continue;
      return !/^\s*-(\s|$)/.test(next);
    }
    return true;
  }

  // Any other unindented content is a new top-level key or prose.
  return true;
}

/**
 * Locate the tasks section and its items by line.
 *
 * Items are located rather than parsed: HEARTBEAT.md holds agent tasks,
 * multiline prompts, and provider/model options this module does not model, and
 * rebuilding the section from a shell-task parse would delete all of it. Only
 * the lines of the task being upserted are ever rewritten.
 */
function locateTaskSection(texts: string[]): HeartbeatTaskSection {
  const header = texts.findIndex((line) => {
    const match = line.match(TASKS_KEY_PATTERN);
    return match ? isExpandableTasksValue(match[1]) : false;
  });
  if (header < 0) {
    return { header, items: [], indent: "", cut: texts.length, barrier: texts.length };
  }

  let sectionEnd = header + 1;
  while (sectionEnd < texts.length && !endsTaskSection(texts, sectionEnd)) {
    sectionEnd += 1;
  }

  const firstItem = texts
    .slice(header + 1, sectionEnd)
    .find((line) => /^\s*-(\s|$)/.test(line));
  const indent = firstItem?.match(/^\s*/)?.[0] ?? "";
  // Anchor to the exact list indentation so a `- ` inside a multiline block
  // scalar does not look like a new task.
  const itemPattern = new RegExp(`^${indent}-(\\s|$)`);

  const items: HeartbeatTaskItem[] = [];
  let open = false;
  for (let index = header + 1; index < sectionEnd; index += 1) {
    if (itemPattern.test(texts[index])) {
      items.push({ start: index, end: index + 1 });
      open = true;
    } else if (texts[index].startsWith("#")) {
      // Deeper lines below it can be another list, not this item's own.
      open = open && itemContinuesBelow(texts, index);
    } else if (
      open &&
      texts[index].trim() !== "" &&
      indentOf(texts[index]) > indent.length
    ) {
      items[items.length - 1].end = index + 1;
    }
  }

  // Inside front matter a `#` line is only a comment.
  const inFrontMatter = header < (frontMatterClose(texts) ?? -1);
  const heading = texts.findIndex((line, index) => index > header && HEADING_PATTERN.test(line));
  const barrier = heading < 0 ? texts.length : heading;
  return { header, items, indent, cut: inFrontMatter ? texts.length : barrier, barrier };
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

/** The value of one of a raw task item's own keys, or null. Reads `- name:` in any key order. */
function taskItemValue(item: string[], key: string): string | null {
  const first = item[0].match(/^(\s*-)(\s+|$)(.*)$/);
  if (!first) return null;
  const flow = first[3].match(/^\{(.*)\}\s*(?:#.*)?$/);
  if (flow) {
    const scalar = `"(?:[^"\\\\]|\\\\.)*"|'(?:[^']|'')*'|[^,]*`;
    const match = flow[1].match(new RegExp(`(?:^|,)\\s*${key}\\s*:\\s*(${scalar})`));
    return match ? readScalar(match[1]) : null;
  }
  // The keys may start on the line below the dash.
  const below = item
    .slice(1)
    .find((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
  const alone = first[3] === "" || first[3].startsWith("#");
  const keyIndent = alone ? indentOf(below ?? "") : first[1].length + first[2].length;
  const keys = [first[3], ...item.slice(1).filter((line) => indentOf(line) === keyIndent)];
  for (const line of keys) {
    const match = line.trim().match(new RegExp(`^${key}\\s*:(?:\\s+(.*))?$`));
    if (match) return readScalar(match[1] ?? "");
  }
  return null;
}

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

  const eol = detectEol(content);
  const lines = splitKeepingEols(content);
  const texts = lines.map(lineText);
  const { header, items, indent, barrier } = locateTaskSection(texts);
  const serialized = serializeTask(task, indent).split("\n");

  if (header < 0) {
    // Append the key after the existing document rather than guessing a spot
    // inside it; nothing follows, so the block cannot be cut short by a heading.
    const added = [TASKS_HEADER, "", ...serialized].map((line) => line + eol).join("");
    if (content.trim() === "") return content + added;
    const terminated = content.endsWith("\n") ? content : content + eol;
    const separated = texts[texts.length - 1].trim() === "";
    return terminated + (separated ? "" : eol) + added;
  }

  // Replace the first item with this name in place so ordering — and every
  // sibling — is preserved, and drop any further items sharing the name. A file
  // can already hold duplicates (an earlier revision of this function produced
  // them), and leaving the extras behind keeps them scheduled. RealTimeX does
  // not read a copy behind a heading or an unindented comment, so it moves above.
  const own = items.filter(
    (item) => taskItemValue(texts.slice(item.start, item.end), "name") === task.name,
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
    const last = items.filter((item) => item.start < barrier).at(-1);
    const at = !last ? header + 1 : last.end > barrier ? last.start : last.end;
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
 * - `unreadable`: a form RealTimeX rejects or this module can't edit safely.
 */
export type HeartbeatSwitch = "on" | "off" | "missing" | "unreadable";

const ROOT_KEYS = new Set(["heartbeat", "main-task", "mainTask", "tasks"]);
const LOOSE_START_PATTERN = /^(heartbeat|main-task|mainTask|tasks)\s*:/;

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
 * Root keys of a YAML region with their line, or null when a line at the root is
 * something RealTimeX rejects: prose, an unknown or repeated key, a list that
 * belongs to no `tasks:`.
 */
function rootKeys(
  texts: string[],
  start: number,
  end: number,
  allowed: Set<string> = ROOT_KEYS,
): Map<string, number> | null {
  const keys = new Map<string, number>();
  let root: number | null = null;
  let last: string | null = null;
  for (let index = start; index < end; index += 1) {
    const text = texts[index];
    if (text.trim() === "" || text.trimStart().startsWith("#")) continue;
    const indent = indentOf(text);
    root ??= indent;
    if (indent > root) continue;
    if (indent < root) return null;
    if (/^-(\s|$)/.test(text.trim())) {
      if (last !== "tasks") return null;
      continue;
    }
    const key = text.trim().match(/^([\w-]+)\s*:(\s|$)/)?.[1];
    if (!key || !allowed.has(key) || keys.has(key)) return null;
    keys.set(key, index);
    last = key;
  }
  return keys;
}

/**
 * Read the switch the way RealTimeX does (`parseHeartbeatDesiredState`), and
 * find where a missing one goes.
 *
 * With front matter only the front matter counts for the switch, and tasks come
 * from it or else from a `tasks:` key in the text. Without it RealTimeX reads
 * one block: from the first line that looks like a known key, indented or not,
 * to the next heading. `insertAt` is a line index; `asFrontMatter` asks for new
 * front matter, for a file whose first such line is not its `tasks:` key.
 */
function inspectHeartbeatSwitch(
  texts: string[],
): { state: HeartbeatSwitch; insertAt: number; asFrontMatter: boolean } {
  const result = (state: HeartbeatSwitch, insertAt = 0, asFrontMatter = false) => ({
    state,
    insertAt,
    asFrontMatter,
  });
  const regionEnd = (start: number) => {
    const heading = texts.findIndex((line, index) => index > start && HEADING_PATTERN.test(line));
    return heading < 0 ? texts.length : heading;
  };
  /** The text's own `tasks:` block is readable when it is the only one and holds nothing else. */
  const bodyTasksReadable = (from: number) => {
    const found = texts.flatMap((line, index) =>
      index >= from && /^tasks\s*:/.test(line) ? [index] : [],
    );
    if (found.length === 0) return true;
    return (
      found.length === 1 &&
      rootKeys(texts, found[0], regionEnd(found[0]), new Set(["tasks"])) !== null
    );
  };
  // A mapping where RealTimeX does not look still shows that somebody paused it.
  const pausedElsewhere = texts.some(
    (line, index) =>
      /^heartbeat\s*:/.test(line) && mappingEnabled(texts, index, texts.length) === "false",
  );
  const { header: edited, items, cut } = locateTaskSection(texts);
  // RealTimeX gets only the first half of such a task, and may reject the file for it.
  const torn = items.some((item) => item.start < cut && item.end > cut);

  const close = frontMatterClose(texts);
  if (close !== null) {
    if (close < 0) return result("unreadable");
    const open = texts.findIndex((line) => line.trim() !== "");
    const keys = rootKeys(texts, open + 1, close);
    if (!keys) return result("unreadable");
    const mapping = keys.get("heartbeat");
    const enabled = mapping === undefined ? null : mappingEnabled(texts, mapping, close);
    if (mapping !== undefined && enabled !== "true") return result("off");
    const tasks = keys.get("tasks");
    // The task has to stand where RealTimeX looks for it.
    const readable = tasks === undefined ? bodyTasksReadable(close + 1) : tasks === edited;
    if (!readable || torn) return result("unreadable");
    if (enabled === "true") return result("on");
    // New lines go at column 0, so an indented document can't take them.
    const first = keys.values().next().value;
    if (first !== undefined && indentOf(texts[first]) > 0) return result("unreadable");
    return pausedElsewhere ? result("off") : result("missing", open + 1);
  }

  const start = texts.findIndex((line) => LOOSE_START_PATTERN.test(line.trim()));
  if (start < 0) return result(pausedElsewhere ? "off" : "missing", 0, true);
  const end = regionEnd(start);
  const keys = rootKeys(texts, start, end);
  const mapping = keys?.get("heartbeat") ?? (/^\s*heartbeat/.test(texts[start]) ? start : undefined);
  if (mapping !== undefined) {
    const enabled = mappingEnabled(texts, mapping, end);
    if (enabled !== "true") return result("off");
    const tasks = keys?.get("tasks");
    // Without tasks of its own the block leaves them to the text after it.
    const readable = tasks === undefined ? bodyTasksReadable(end) : tasks === edited;
    return result(keys && readable && !torn ? "on" : "unreadable");
  }
  if (pausedElsewhere) return result("off");
  if (torn) return result("unreadable");
  if (start === edited) return keys ? result("missing", start) : result("unreadable");
  // Four spaces make a markdown example. Less than that is a real list, which new
  // front matter would hide from the schedule.
  const indent = indentOf(texts[start]);
  if (indent > 0 && indent < 4) return result("unreadable");
  return bodyTasksReadable(0) ? result("missing", 0, true) : result("unreadable");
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

/** Names of the scheduled tasks that RealTimeX reads in the edited section, without `exclude`. */
function scheduledTaskNames(texts: string[], exclude: string): string[] {
  const { items, cut } = locateTaskSection(texts);
  const names = items.flatMap(({ start, end }) => {
    if (start >= cut) return [];
    const item = texts.slice(start, end);
    const name = taskItemValue(item, "name");
    const interval = taskItemValue(item, "interval");
    const scheduled =
      interval?.toLowerCase() !== "disabled" && Boolean(interval || taskItemValue(item, "cron"));
    return name && name !== exclude && scheduled ? [name] : [];
  });
  return [...new Set(names)];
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
  return inspectHeartbeatSwitch(splitKeepingEols(content.replace(/^\uFEFF/, "")).map(lineText)).state;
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
  const { state, insertAt, asFrontMatter } = inspectHeartbeatSwitch(texts);
  const unchanged = (value: HeartbeatDeployEdit["state"]) => ({
    content: bom + content,
    state: value,
    alsoSwitchedOn: [],
  });
  if (state !== "missing") return unchanged(state);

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
  return {
    content: bom + lines.join(""),
    state: "switched_on",
    alsoSwitchedOn: scheduledTaskNames(texts, task.name),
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
