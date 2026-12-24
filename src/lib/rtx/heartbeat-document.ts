import {
  describeYaml,
  isYamlMap,
  lineOfEntry,
  readYaml,
  YamlRejected,
  YamlUnknown,
  type YamlMap,
  type YamlValue,
} from "@/lib/rtx/heartbeat-yaml";

/**
 * Reads HEARTBEAT.md as a whole, the way RealTimeX does before it runs anything in it on schedule
 * (`parseHeartbeatDesiredState`): one mistake voids the file. The steps and rules follow that
 * function, oddities included, such as a date that counts as an empty mapping.
 * `npm run contract:heartbeat` compares the two on generated files.
 *
 * It shares no code with the line editor in `heartbeat-task-block.ts`, because it is what checks
 * that editor. A file may have 1 MB, so every line is gone over a fixed number of times.
 */

export interface HeartbeatTaskReading {
  name: string;
  id: string;
  /** Whether it runs on a schedule, not only when somebody starts it. */
  scheduled: boolean;
  /** Everything the file says about the task, to compare two readings. */
  source: string;
  /** Where it begins in the file, from 1 on. */
  line: number;
}

export interface HeartbeatReading {
  enabled: boolean;
  /** Everything the file says about the heartbeat itself; empty when it has no such setting. */
  settings: string;
  /** Everything the block says besides its tasks, the setting included. */
  besides: string;
  tasks: HeartbeatTaskReading[];
}

/** Something for which RealTimeX rejects the file. */
export interface HeartbeatMistake {
  /** Where and what, as a sentence for the user. */
  text: string;
  /** The name of the task it is in, when it is in one. */
  task?: string;
  /** The front matter is empty, which any setting in it mends. */
  isEmptyFrontMatter?: boolean;
}

export interface HeartbeatFile {
  /** Null when a mistake hides what the file says. */
  reading: HeartbeatReading | null;
  /** RealTimeX accepts the file when there is none. */
  mistakes: HeartbeatMistake[];
}

/** RealTimeX ends a block outside front matter at such a line, also when it is meant as a comment. */
export const HEADING_PATTERN = /^#{1,6}\s+/;

/** The first line RealTimeX takes for the block when there is no front matter, trimmed. */
export const LOOSE_START_PATTERN = /^(heartbeat|main-task|mainTask|tasks)\s*:/;

const TASKS_START = /^tasks\s*:/;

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
  String(ALIASES[key] ?? key.replace(/-([a-z])/g, (_match, char: string) => char.toUpperCase()));

const fields = (names: string) => new Set(names.split(" "));
const ROOT_FIELDS = fields("heartbeat mainTask tasks");
const HOUR_FIELDS = fields("start end");
const HEARTBEAT_FIELDS = fields(
  "enabled every checkInterval timezone activeHours agent llmProvider llmModel autoPilotEnabled " +
    "resumeSession autoCloseTerminalOnStop customInstructions executor shell",
);
const TASK_FIELDS = fields(
  "id name default interval cron executor command cwd timeout agent agentType agentProvider " +
    "provider model runtimeOptions runtimeOptionValues preferredSkills skills prompt threadId " +
    "threadSlug useProvidedThreadSlug directPrompt resumeSession autoCloseTerminalOnStop owner " +
    "promptArtifactCategory promptArtifactRetention",
);
const HEARTBEAT_SWITCHES = ["enabled", "autoPilotEnabled", "resumeSession", "autoCloseTerminalOnStop"];
const TASK_SWITCHES = ["default", "useProvidedThreadSlug", "directPrompt", "resumeSession", "autoCloseTerminalOnStop"];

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
    return spend(isYamlMap(one) ? "[object Object]" : String(one));
  };
  return typeof value === "string" ? value : visit(value);
}

/** A field as text, `otherwise` when RealTimeX takes it for not set. */
const orText = (value: YamlValue | undefined, otherwise = "") => asText(value || otherwise).trim();
const text = (value: YamlValue | undefined) => (value === undefined || value === null ? "" : asText(value).trim());

function isDuration(value: string): boolean {
  return /^(?:\d+d)?(?:\d+h)?(?:\d+m)?$/i.test(value) && /[1-9]/.test(value);
}

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
const DAYS = "sun mon tue wed thu fri sat".split(" ");
/** Second, minute, hour, day of the month, month, day of the week. */
const CRON_FIELDS: Array<{ min: number; max: number; allowed: RegExp; last?: boolean; names?: string[] }> = [
  { min: 0, max: 59, allowed: /^[,*\d/-]+$/ },
  { min: 0, max: 59, allowed: /^[,*\d/-]+$/ },
  { min: 0, max: 23, allowed: /^[,*\d/-]+$/ },
  { min: 1, max: 31, allowed: /^[?,*\dL/-]+$/, last: true },
  { min: 1, max: 12, allowed: /^[,*\d/-]+$/, names: MONTHS },
  { min: 0, max: 7, allowed: /^[?,*\dL#/-]+$/, last: true, names: DAYS },
];
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** The lowest number each part of a cron field stands for, or null when the field is wrong. */
function cronParts(field: (typeof CRON_FIELDS)[number], value: string): { low: number; size: number }[] | null {
  const { min, max, names } = field;
  let isKnown = true;
  let part = !names
    ? value
    : value.replace(/[a-z]{3}/gi, (name) => {
        const at = names.indexOf(name.toLowerCase());
        isKnown &&= at >= 0;
        return String(at + min);
      });
  if (!isKnown || !field.allowed.test(part)) return null;
  part = part.replace(part.includes("*") ? /\*/g : /\?/g, `${min}-${max}`);
  const parts = part.split(",").map((one) => {
    const [start, step, ...more] = one.split("/");
    if (one === "" || more.length > 0) return null;
    const range = step !== undefined && !Number.isNaN(Number(start)) ? `${start}-${max}` : start;
    const [from, to] = range.split("-");
    if (to === undefined || from === "") {
      if (field.last && to === undefined && range.includes("L")) return { low: Infinity, size: 1 };
      const number = Number(range);
      return number >= min && number <= max ? { low: number, size: 1 } : null;
    }
    const [low, high, by] = [Number(from), Number(to), Number(step ?? 1)];
    const isRange = low >= min && high <= max && low <= high && by > 0;
    return isRange ? { low, size: Math.floor((high - low) / by) + 1 } : null;
  });
  return parts.every((one) => one !== null) ? parts : null;
}

/** Whether RealTimeX takes this for a cron expression; its parser is an older one than Signals has. */
export function isCronExpression(value: string): boolean {
  if (/^@(?:yearly|monthly|weekly|daily|hourly)$/.test(value)) return true;
  const values = value.trim().split(/\s+/);
  if (values.length > CRON_FIELDS.length) return false;
  const day = values.at(-1) ?? "";
  if (day.includes("#")) {
    const [name, count, ...more] = day.split("#");
    if (/[,/-]/.test(day) || more.length > 0 || !(Number(count) >= 1 && Number(count) <= 5)) return false;
    values[values.length - 1] = name;
  }
  const first = CRON_FIELDS.length - values.length;
  const read = values.map((one, index) => cronParts(CRON_FIELDS[first + index], one));
  if (read.some((parts) => parts === null)) return false;
  const [days, months] = [read[3 - first], read[4 - first]];
  if (!days || months?.length !== 1 || months[0].size !== 1) return true;
  const lowest = Math.min(...days.map((one) => one.low));
  return lowest === Infinity || lowest <= DAYS_IN_MONTH[months[0].low - 1];
}

function isTimeZone(name: string): boolean {
  // RealTimeX's date library knows these besides the names of zones.
  if (/^(?:default|local|system|gmt|utc(?:[-+]\d{1,2}(?::\d{2})?)?)$/i.test(name)) return true;
  try {
    return Boolean(new Intl.DateTimeFormat("en", { timeZone: name }));
  } catch {
    return false;
  }
}

/** A mistake for which nothing else in the file can be told. */
class Unreadable extends Error {}

/** Goes through the values as RealTimeX does and notes every mistake with its line. */
class HeartbeatChecker {
  readonly mistakes: HeartbeatMistake[] = [];
  /** The line of a quote that was perhaps left open. The mistakes then show up further down. */
  private oddQuote: number | null = null;
  /** The line with a `#` at which RealTimeX stops, in the middle of the task that is looked at. */
  cut: number | undefined;
  /** Where each field stands in the file, and how its key is written there. */
  private readonly places = new WeakMap<object, Map<string, { line: number; key: string }>>();

  /** Values as RealTimeX sees them: with the names it gives to keys, and no dates. */
  normalize(value: YamlValue, toFileLine: (line: number) => number): YamlValue {
    if (value === null || typeof value !== "object") return value;
    const places = new Map<string, { line: number; key: string }>();
    const lineOf = (key: string | number) => toFileLine(lineOfEntry(value, key) ?? 0);
    if (Array.isArray(value)) {
      const list = value.map((entry, index) => {
        places.set(String(index), { line: lineOf(index), key: "" });
        return this.normalize(entry, toFileLine);
      });
      this.places.set(list, places);
      return list;
    }
    const map: YamlMap = {};
    for (const [key, entry] of isYamlMap(value) ? Object.entries(value) : []) {
      const name = fieldName(key);
      if (Object.hasOwn(map, name)) {
        this.note(lineOf(key), `\`${places.get(name)?.key}\` and \`${key}\` are the same field for RealTimeX`);
        continue;
      }
      places.set(name, { line: lineOf(key), key });
      map[name] = this.normalize(entry, toFileLine);
    }
    this.places.set(map, places);
    return map;
  }

  note(line: number | undefined, text: string, more: Partial<HeartbeatMistake> = {}): void {
    this.add(line, `${line === undefined ? "in it" : `on line ${line}`}: ${text}`, more);
  }

  noteOddQuote(line: number): void {
    this.oddQuote ??= line;
  }

  add(line: number | undefined, text: string, more: Partial<HeartbeatMistake> = {}): void {
    const { oddQuote } = this;
    const isAbove = oddQuote !== null && line !== undefined && oddQuote < line;
    const hint = `Look at line ${oddQuote} first: a quote opens there, and the text in it looks like other fields.`;
    this.mistakes.push({ text: `There is a mistake ${text}.${isAbove ? ` ${hint}` : ""}`, ...more });
  }

  /** Note a mistake in the field `key`, or where its owner stands when there is no such field. */
  private noteField(owner: YamlMap, key: string, otherwise: number | undefined, text: string, task?: string): void {
    const place = this.places.get(owner)?.get(key);
    this.note(place?.line ?? otherwise, text.replace("FIELD", `\`${place?.key ?? key}\``), { task });
  }

  /** Whether it is a mapping, whose fields are then checked. */
  onlyFields(value: YamlValue, known: Set<string>, where: string, task?: string): value is YamlMap {
    if (!isYamlMap(value)) return false;
    for (const key of Object.keys(value)) {
      if (!known.has(key)) this.noteField(value, key, undefined, `RealTimeX doesn't know the field FIELD ${where}`, task);
    }
    return true;
  }

  private switches(map: YamlMap, keys: string[], task?: string): void {
    for (const key of keys) {
      if (map[key] === undefined || typeof map[key] === "boolean") continue;
      this.noteField(map, key, undefined, "FIELD must be `true` or `false`", task);
    }
  }

  settings(root: YamlMap): boolean {
    const { heartbeat } = root;
    if (heartbeat === undefined || heartbeat === null) return false;
    const wrong = (owner: YamlMap, key: string, text: string) => this.noteField(owner, key, undefined, text);
    if (!this.onlyFields(heartbeat, HEARTBEAT_FIELDS, "under `heartbeat:`")) {
      wrong(root, "heartbeat", "FIELD must have fields such as `enabled: true` below it");
      return false;
    }
    this.switches(heartbeat, HEARTBEAT_SWITCHES);
    if (!isTimeZone(orText(heartbeat.timezone, "UTC") || "UTC")) {
      wrong(heartbeat, "timezone", "FIELD is not a time zone that RealTimeX knows, such as `Europe/Berlin`");
    }
    for (const key of ["every", "checkInterval"]) {
      const value = text(heartbeat[key]);
      if (value && !isDuration(value)) wrong(heartbeat, key, "FIELD must be a time such as `30m`, `4h` or `1d`");
    }
    const { activeHours } = heartbeat;
    if (activeHours === undefined || activeHours === null) return heartbeat.enabled === true;
    if (this.onlyFields(activeHours, HOUR_FIELDS, "under `active-hours:`")) {
      for (const key of ["start", "end"]) {
        const value = activeHours[key];
        if (value === undefined || value === null || value === "") continue;
        if (key === "end" && text(value) === "24:00") continue;
        if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text(value))) {
          wrong(activeHours, key, "FIELD must be a time of day such as `08:00`");
        }
      }
    } else wrong(heartbeat, "activeHours", "FIELD must have `start:` and `end:` below it");
    return heartbeat.enabled === true;
  }

  task(value: YamlValue, list: YamlValue[], index: number, source: string): HeartbeatTaskReading {
    const line = this.places.get(list)?.get(String(index))?.line ?? 0;
    if (!isYamlMap(value)) {
      this.note(line, "a task must be a list of fields such as `name: …` and `prompt: …`");
      return { name: "", id: "", scheduled: false, source, line };
    }
    const name = orText(value.name);
    const id = orText(value.id);
    const ofTask = name ? `of the task "${name}"` : "of a task without a name";
    const wrong = (key: string, text: string) => this.noteField(value, key, line, text, name);
    this.onlyFields(value, TASK_FIELDS, ofTask, name);
    if (!name) wrong("name", "a task has no name");
    const executor = orText(value.executor, "agent").toLowerCase();
    if (executor !== "agent" && executor !== "shell") wrong("executor", `FIELD ${ofTask} must be \`agent\` or \`shell\``);
    const { cut } = this;
    const stop = cut ? `, because RealTimeX stops reading the tasks at line ${cut}, which begins with \`#\`. Indent that line` : "";
    const interval = text(value.interval);
    const cron = text(value.cron);
    const isDisabled = interval.toLowerCase() === "disabled";
    if (interval && cron) wrong("cron", `both \`interval\` and \`cron\` are set. Only one of them may stand in the task "${name}"`);
    if (interval && !isDisabled && !isDuration(interval)) {
      wrong("interval", `FIELD ${ofTask} must be \`disabled\` or a time such as \`30m\`, \`4h\` or \`1d\``);
    }
    if (cron && !isCronExpression(cron)) wrong("cron", `FIELD ${ofTask} is not a schedule that RealTimeX can read`);
    if (executor === "shell" && !text(value.command)) wrong("command", `the task "${name}" has no \`command\`${stop}`);
    if (executor !== "shell" && (value.prompt === undefined || value.prompt === null || asText(value.prompt) === "")) {
      wrong("prompt", `the task "${name}" has no \`prompt\`${stop}`);
    }
    this.switches(value, TASK_SWITCHES, name);
    const { owner, promptArtifactRetention: retention } = value;
    if (owner !== undefined && !(isYamlMap(owner) && typeof owner.pluginId === "string" && owner.pluginId.trim())) {
      wrong("owner", `FIELD ${ofTask} must have a \`pluginId\` below it`);
    }
    if (retention !== undefined && retention !== "ephemeral" && retention !== "durable") {
      wrong("promptArtifactRetention", `FIELD ${ofTask} must be \`ephemeral\` or \`durable\``);
    }
    return { name, id, scheduled: Boolean(cron || (interval && !isDisabled)), source, line };
  }

  /** RealTimeX tells tasks apart by their id, or their name when they have none. */
  duplicates(tasks: HeartbeatTaskReading[]): void {
    const seen = new Map<string, string>();
    tasks.forEach(({ id, name, line }) => {
      const key = id || name;
      const other = seen.get(key);
      if (key && other !== undefined) {
        const text = `a second task has the ${id ? "id" : "name"} "${key}", and RealTimeX can't tell the two apart`;
        this.note(line, text, other === name ? { task: name } : {});
      }
      seen.set(key, name);
    });
  }
}

/**
 * The line, from 1 on, that RealTimeX takes for the end of the front matter in one place and not in
 * another; null when there is none. Its strict reader, which `readHeartbeat` follows, ends it at a
 * line with nothing but `---` and blanks. The older one that picks the due tasks (`parseTaskBlock`)
 * ends it at a line that begins with `---`, whatever comes behind.
 */
export function findDoubtfulClose(content: string): number | null {
  const lines = content.split("\n");
  const open = findFrontMatter(lines);
  if (open === null) return null;
  const ends = [(line: string) => line.trim() === "---", (line: string) => line.startsWith("---")];
  const first = lines.findIndex((line, index) => index > open && ends.some((isEnd) => isEnd(line)));
  return first < 0 || ends.every((isEnd) => isEnd(lines[first])) ? null : first + 1;
}

/** Index of the line that opens the front matter, or null. */
function findFrontMatter(lines: string[]): number | null {
  const open = lines.findIndex((line) => line.trim() !== "");
  return open >= 0 && lines[open].trim().startsWith("---") ? open : null;
}

/** With one of these the older reader prefers its YAML reading to its line by line one, as with a heartbeat setting. */
const YAML_ONLY = /^\s+(?:runtime-options|runtimeOptions|runtime-option-values|runtimeOptionValues|skills)\s*:\s*(?:$|[[{])/m;

/**
 * The tasks that RealTimeX's scheduler finds, of those that `readHeartbeat` does. Its older reader
 * can't read front matter as YAML when `agent: @name` stands in it without quotes. It then reads
 * the block as if there were no front matter, so it stops at a line with `#` when it can read the
 * part above and finds a whole task there. One that the line cuts before its prompt is none.
 */
export function listScheduledTasks(content: string, { tasks }: HeartbeatReading): HeartbeatTaskReading[] {
  const lines = content.split("\n");
  const open = findFrontMatter(lines);
  if (open === null) return tasks;
  const close = lines.findIndex((line, index) => index > open && line.trim() === "---");
  const inside = lines.slice(open + 1, close);
  const start = inside.findIndex((line) => /^(?:heartbeat|main-task|tasks)\s*:/.test(line));
  const stop = inside.findIndex((line, index) => index > start && HEADING_PATTERN.test(line));
  const handle = quoteAgentHandles(inside).findIndex((line, index) => line !== inside[index]);
  if (start < 0 || stop < 0 || handle < stop) return tasks;
  if (!inside.slice(start, stop).some((line) => /^heartbeat\s*:/.test(line)) && !YAML_ONLY.test(content)) return tasks;
  const part = readHeartbeat(inside.slice(start, stop).join("\n"));
  const above = part?.reading?.tasks.filter(({ name }) => !part.mistakes.some(({ task }) => task === name)) ?? [];
  return above.length > 0 ? above : tasks;
}

/** Lines RealTimeX reads as one YAML text, and where each stands in the file, from 1 on. */
interface Block {
  lines: string[];
  toFileLine: (line: number) => number;
  /** The line with a `#` that ends the block in the middle of a task. */
  cut?: number;
}

/** Whether a block ends at a comment although an indented line below goes on with it. */
function isCut(lines: string[], end: number): boolean {
  const next = lines.slice(end).find((line) => line.trim() !== "" && !HEADING_PATTERN.test(line));
  return next !== undefined && /^\s/.test(next);
}

const lineIn = (first: number, lines: string[]) => (line: number) => first + Math.max(Math.min(line, lines.length - 1), 0);

function blockEnd(lines: string[], start: number): number {
  const heading = lines.findIndex((line, index) => index > start && HEADING_PATTERN.test(line));
  return heading < 0 ? lines.length : heading;
}

/** The block, null when there is none, and all other lines. */
function splitFile(content: string, checker: HeartbeatChecker): { block: Block | null; rest: Block } {
  const trimmed = content.trimStart();
  if (trimmed.startsWith("---")) {
    const leading = content.slice(0, content.length - trimmed.length);
    const above = leading.split("\n").length;
    const lines = trimmed.split("\n");
    const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (close < 0) {
      checker.note(above, "a part begins with `---`, and no second line with `---` closes it");
      throw new Unreadable();
    }
    // What stands before the opening `---`, such as a byte-order mark, comes before
    // the first line below the closing one, and can hide a key there.
    const rest = (leading + lines.slice(close + 1).join("\n")).split("\n");
    const inside = lines.slice(1, close);
    return {
      block: { lines: inside, toFileLine: lineIn(above + 1, inside) },
      rest: { lines: rest, toFileLine: lineIn(close + 2, rest) },
    };
  }
  const lines = content.split("\n");
  const start = lines.findIndex((line) => LOOSE_START_PATTERN.test(line.trim()));
  if (start < 0) return { block: null, rest: { lines, toFileLine: lineIn(1, lines) } };
  const end = blockEnd(lines, start);
  const inside = lines.slice(start, end);
  return {
    block: { lines: inside, toFileLine: lineIn(start + 1, inside), cut: isCut(lines, end) ? end + 1 : undefined },
    rest: {
      lines: [...lines.slice(0, start), ...lines.slice(end)],
      toFileLine: (line) => (line < start ? line : line + end - start) + 1,
    },
  };
}

/** The lines with the tasks when the block has no `tasks`; null when there are none. */
function findListBelow({ lines, toFileLine }: Block, checker: HeartbeatChecker): Block | null {
  const starts = lines.flatMap((line, index) => (TASKS_START.test(line) ? [index] : []));
  if (starts.length > 1) {
    checker.note(toFileLine(starts[1]), "a second `tasks:` list begins. RealTimeX reads only one");
    throw new Unreadable();
  }
  if (starts.length === 0) return null;
  const end = blockEnd(lines, starts[0]);
  const inside = lines.slice(starts[0], end);
  return {
    lines: inside,
    toFileLine: (line) => toFileLine(starts[0] + Math.min(line, inside.length - 1)),
    cut: isCut(lines, end) ? toFileLine(end) : undefined,
  };
}

/** A block as it is written and as RealTimeX sees it. */
function readBlock({ lines, toFileLine }: Block, known: Set<string>, checker: HeartbeatChecker): { raw: YamlMap; root: YamlMap } {
  let value: YamlValue;
  try {
    value = readYaml(quoteAgentHandles(lines).join("\n"), (line) => checker.noteOddQuote(toFileLine(line)));
  } catch (error) {
    if (!(error instanceof YamlRejected)) throw error;
    const begin = error.begin === null ? "" : `. That text begins on line ${toFileLine(error.begin)}`;
    checker.add(toFileLine(error.line), `at or above line ${toFileLine(error.line)}: ${error.message}${begin}`);
    throw new Unreadable();
  }
  if (value === null) {
    // The setting that Signals adds mends this, so go on and read the rest.
    checker.note(toFileLine(0) - 1, "a part begins with `---` that has no settings in it", { isEmptyFrontMatter: true });
    return { raw: {}, root: {} };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    checker.note(toFileLine(0), "RealTimeX expects fields such as `heartbeat:` or `tasks:` with a blank or a new line behind the colon");
    throw new Unreadable();
  }
  // Refuses what stands for too much, before anything else goes through it.
  describeYaml(value);
  const root = checker.normalize(value, toFileLine);
  checker.onlyFields(root, known, "there. Only `heartbeat:`, `main-task:` and `tasks:` may stand at the top level");
  return { raw: isYamlMap(value) ? value : {}, root: isYamlMap(root) ? root : {} };
}

function read(content: string, checker: HeartbeatChecker): HeartbeatReading {
  if (Buffer.byteLength(content) > 1024 * 1024) {
    checker.note(undefined, "the file is larger than 1 MB");
    throw new Unreadable();
  }
  const { block, rest } = splitFile(content, checker);
  const { raw, root } = block ? readBlock(block, ROOT_FIELDS, checker) : { raw: {}, root: {} };
  const enabled = checker.settings(root);
  let [rawList, list] = [raw.tasks, root.tasks];
  let cut = block?.cut;
  if (list === undefined) {
    const below = findListBelow(rest, checker);
    if (below) {
      const supplement = readBlock(below, new Set(["tasks"]), checker);
      [rawList, list] = [supplement.raw.tasks, supplement.root.tasks];
      cut = below.cut;
    }
  }
  list ??= [];
  if (!Array.isArray(list)) {
    checker.note(undefined, "below `tasks:` RealTimeX expects a list, with a line such as `- name: …` for each task");
    throw new Unreadable();
  }
  const sources = Array.isArray(rawList) ? rawList : [];
  const values = list;
  const tasks = values.map((task, index) => {
    checker.cut = index === values.length - 1 ? cut : undefined;
    return checker.task(task, values, index, describeYaml(sources[index]));
  });
  checker.duplicates(tasks);
  const besides = { ...raw };
  delete besides.tasks;
  return {
    enabled,
    settings: raw.heartbeat === undefined ? "" : describeYaml(raw.heartbeat),
    besides: describeYaml(besides),
    tasks,
  };
}

/** What RealTimeX reads in the file and for which mistakes it rejects it; null when this can't tell. */
export function readHeartbeat(content: string): HeartbeatFile | null {
  const checker = new HeartbeatChecker();
  try {
    return { reading: read(content, checker), mistakes: checker.mistakes };
  } catch (error) {
    if (error instanceof Unreadable) return { reading: null, mistakes: checker.mistakes };
    if (error instanceof YamlUnknown || error instanceof RangeError) return null;
    throw error;
  }
}
