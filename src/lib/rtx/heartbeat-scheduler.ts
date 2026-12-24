import { asText, HEADING_PATTERN, isCronExpression, renameFields, type HeartbeatReading } from "@/lib/rtx/heartbeat-document";
import { describeYaml, isYamlMap, readYaml, YamlRejected, YamlUnknown, type YamlMap, type YamlValue } from "@/lib/rtx/heartbeat-yaml";

/**
 * Reads the tasks in HEARTBEAT.md the way RealTimeX's scheduler does (`parseTaskBlock`), with every
 * field it gives them. It is an older reader than the one that `readHeartbeat` follows: when it can't
 * use the YAML it goes line by line, and then misses fields, and tasks that don't begin with `name`.
 * An edit elsewhere in the file can bring that about, so both readings are compared before a write.
 * The steps follow that function, oddities included; `npm run contract:heartbeat` compares the two.
 */

type Fields = Record<string, unknown>;

export interface ScheduledTask extends Fields {
  name: string;
  interval: string | null;
  cron: string | null;
}

const LINE_START = /^(heartbeat|main-task|tasks)\s*:/;

/** The name comes before the look back, so that long runs of blanks are gone over once. */
const YAML_NAMES = "(?:runtime-options|runtimeOptions|runtime-option-values|runtimeOptionValues|skills)";
const YAML_ONLY = new RegExp(`${YAML_NAMES}(?<=^\\s+${YAML_NAMES})\\s*:\\s*(?:$|[[{])`, "m");

const asString = (value: unknown) => asText(value as YamlValue);
const trimmed = (value: unknown) => asString(value || "").trim() || null;

function unquote(value: string): string {
  const text = value.trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text) as string;
    } catch {
      return text.slice(1, -1);
    }
  }
  return text.startsWith("'") && text.endsWith("'") ? text.slice(1, -1).replace(/''/g, "'") : text;
}

function readSwitch(value: unknown): boolean | null {
  const text = asString((value ?? "") as YamlValue).trim().toLowerCase();
  return text === "true" ? true : text === "false" ? false : null;
}

function readSkills(value: unknown): Fields[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry: YamlValue) => {
      if (typeof entry === "string") return readSkills(entry);
      if (!isYamlMap(entry)) return [];
      const skillId = trimmed(entry.skillId || entry.id || entry.name);
      return skillId ? [{ skillId, version: trimmed(entry.version) ?? "latest", mode: trimmed(entry.mode) ?? "prefer" }] : [];
    });
  }
  return asString(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [skill, mode] = entry.split(":");
      const [skillId, version] = skill.split("@");
      return { skillId: skillId.trim(), version: (version || "latest").trim() || "latest", mode: (mode || "prefer").trim() || "prefer" };
    })
    .filter(({ skillId }) => skillId);
}

function readOptions(value: unknown): Record<string, string> {
  if (!value) return {};
  if (typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value).map(([key, one]) => [key.trim(), asString(one ?? "").trim()]);
    return Object.fromEntries(entries.filter(([key, one]) => key && one));
  }
  const text = asString(value).trim();
  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      return readOptions(JSON.parse(text));
    } catch {
      return {};
    }
  }
  const entries = text.split(",").map((entry) => {
    const at = entry.indexOf("=");
    return at < 0 ? ["", ""] : [entry.slice(0, at).trim(), entry.slice(at + 1).trim()];
  });
  return Object.fromEntries(entries.filter(([key, one]) => key && one));
}

/** A task as the scheduler holds it, or null when it is none for it (`normalizeParsedTask`). */
function toTask(task: Fields): ScheduledTask | null {
  if (!task.name) return null;
  const cron = trimmed(task.cron);
  const written = trimmed(task.interval);
  const interval = written?.toLowerCase() === "disabled" ? "disabled" : written;
  const executor = trimmed(task.executor)?.toLowerCase() ?? null;
  const command = trimmed(task.command);
  const prompt = task.prompt || null;
  if (executor === "shell" ? !command : !prompt) return null;
  const read: ScheduledTask = { name: task.name as string, executor, command, prompt, interval, cron: null };
  for (const key of ["cwd", "timeout", "agent", "agentType", "agentProvider", "provider", "model"]) read[key] = trimmed(task[key]);
  if (task.id) read.id = task.id;
  if (Number.isFinite(task.threadId)) read.threadId = task.threadId;
  for (const key of ["threadSlug", "promptArtifactCategory", "promptArtifactRetention"]) {
    if (task[key]) read[key] = task[key];
  }
  for (const key of ["useProvidedThreadSlug", "directPrompt", "resumeSession", "autoCloseTerminalOnStop", "default"]) {
    const value = readSwitch(task[key]);
    if (value !== null) read[key] = value;
  }
  if (isYamlMap(task.owner as YamlValue)) read.owner = task.owner;
  const options = readOptions(task.runtimeOptionValues || task.runtimeOptions);
  if (Object.keys(options).length > 0) read.runtimeOptionValues = options;
  const skills = readSkills(Array.isArray(task.preferredSkills) ? task.preferredSkills : task.skills);
  if (skills.length > 0) read.preferredSkills = skills;
  if (interval === "disabled" || !cron) return read;
  return isCronExpression(cron) ? { ...read, cron } : null;
}

const TEXT_FIELDS =
  "interval cron executor command cwd timeout agent agentType agentProvider provider model id threadSlug " +
  "promptArtifactCategory promptArtifactRetention";

/** A task of the YAML (`normalizeYamlTask`). */
function fromYaml(task: YamlValue): ScheduledTask | null {
  if (!isYamlMap(task)) return null;
  const read: Fields = { ...task, name: asText(task.name || "").trim() };
  for (const key of TEXT_FIELDS.split(" ")) read[key] = asText(task[key] ?? "").trim();
  read.prompt = asText(task.prompt ?? "");
  read.threadId = (task.threadId ?? null) === null ? null : Number(asText(task.threadId));
  return toTask(read);
}

const isTask = (task: ScheduledTask | null): task is ScheduledTask => task !== null;

/** Where an entry stands that was read line by line, and what the YAML on that line calls it. */
interface EntryPlace {
  /** From 1 on. */
  line: number;
  name: string;
}
const PLACES = new WeakMap<ScheduledTask, EntryPlace>();

/** Undefined for a task that comes from the YAML of the whole block; its name is right. */
export const placeOf = (task: ScheduledTask): EntryPlace | undefined => PLACES.get(task);

/** A name without its comment, anchor or quotes, all of which can be a part of it line by line. */
function nameInYaml(written: string): string {
  try {
    return asText(readYaml(written) || "").trim();
  } catch (error) {
    if (error instanceof YamlRejected || error instanceof YamlUnknown) return unquote(written);
    throw error;
  }
}

/** The tasks of a list, line by line (`parseTaskItems`). `first` is the number of its first line. */
function fromLines(lines: string[], first: number): ScheduledTask[] {
  const tasks: Fields[] = [];
  const places: EntryPlace[] = [];
  let current: Fields | null = null;
  let long: { key: string; isFolded: boolean; lines: string[]; indent: number | null; blanks: number } | null = null;
  const finish = (isFollowed: boolean) => {
    if (long && current) {
      const blanks = Math.max(long.blanks - (isFollowed ? 1 : 0), 0);
      const all = [...long.lines, ...new Array<string>(blanks).fill("")];
      current[long.key] = (long.isFolded ? all.join(" ").trim() : all.join("\n")) || null;
    }
    long = null;
  };
  for (const [index, raw] of lines.entries()) {
    const line = raw.trimEnd();
    const name = line.match(/^\s*-\s+name\s*:\s*(.+)/)?.[1];
    if (name !== undefined) {
      finish(true);
      current = { name: unquote(name) };
      places.push({ line: first + index, name: nameInYaml(name) });
      tasks.push(current);
      continue;
    }
    if (!current) continue;
    if (long) {
      if (line === "") {
        long.blanks += 1;
        continue;
      }
      const indent = raw.length - raw.trimStart().length;
      long.indent ??= indent;
      if (indent >= long.indent) {
        for (; long.blanks > 0; long.blanks -= 1) long.lines.push("");
        long.lines.push(raw.slice(long.indent));
        continue;
      }
      finish(true);
    }
    const field = line.match(
      /^\s+(default|interval|cron|executor|command|cwd|timeout|agent|agentType|agentProvider|provider|model|runtimeOptions|skills|prompt)\s*:\s*(.*)/,
    );
    if (!field) continue;
    const value = field[2].trim();
    const mark = value.match(/^([|>])[+-]?$/)?.[1];
    if (mark) long = { key: field[1], isFolded: mark === ">", lines: [], indent: null, blanks: 0 };
    else current[field[1]] = unquote(value) || null;
  }
  finish(false);
  return tasks.flatMap((fields, index) => {
    const task = toTask(fields);
    if (task) PLACES.set(task, places[index]);
    return task ? [task] : [];
  });
}

/** What stands in front matter: to the next line that begins with `---`, whatever comes behind. */
function findFrontMatter(content: string): string | null {
  const text = content.trimStart();
  if (!text.startsWith("---")) return null;
  const close = text.indexOf("\n---", 3);
  return close < 0 ? null : text.slice(3, close);
}

/** The lines from `start` to the next heading. */
function toHeading(lines: string[], start: number): string[] {
  const end = lines.findIndex((line, index) => index > start && HEADING_PATTERN.test(line));
  return lines.slice(start, end < 0 ? lines.length : end);
}

function readMap(text: string | null): YamlMap | null {
  if (text === null) return null;
  try {
    const value = readYaml(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    // Refuses what stands for too much, before anything else goes through it.
    describeYaml(value);
    return renameFields(value) as YamlMap;
  } catch (error) {
    if (error instanceof YamlRejected) return null;
    throw error;
  }
}

function read(content: string): ScheduledTask[] {
  const frontMatter = findFrontMatter(content);
  const lines = content.split("\n");
  const start = lines.findIndex((line) => LINE_START.test(line));
  const map = readMap(frontMatter) ?? readMap(start < 0 ? null : toHeading(lines, start).join("\n"));
  const exact = Array.isArray(map?.tasks) ? map.tasks.map(fromYaml).filter(isTask) : null;
  if (exact?.length && (map?.heartbeat || YAML_ONLY.test(content))) return exact;
  const inside = frontMatter?.split("\n") ?? [];
  const above = inside.findIndex((line) => /^tasks\s*:/.test(line));
  const top = content.slice(0, content.length - content.trimStart().length).split("\n").length;
  if (above >= 0) return fromLines(inside.slice(above + 1), top + above + 1);
  const below = lines.findIndex((line) => /^tasks\s*:\s*$/.test(line));
  return below >= 0 ? fromLines(toHeading(lines, below).slice(1), below + 2) : exact ?? [];
}

function unlessUnknown<T>(run: () => T): T | null {
  try {
    return run();
  } catch (error) {
    if (error instanceof YamlUnknown || error instanceof RangeError) return null;
    throw error;
  }
}

/** The tasks that the scheduler finds in the file; null when this can't tell. */
export const readSchedule = (content: string): ScheduledTask[] | null => unlessUnknown(() => read(content));

/** The tasks as the file means them, in the form in which the scheduler holds them; null as above. */
export const toSchedule = ({ tasks }: HeartbeatReading): ScheduledTask[] | null =>
  unlessUnknown(() => tasks.map(({ fields }) => fromYaml(fields)).filter(isTask));

/** Whether it runs on a schedule, not only when somebody starts it. */
export const isDue = ({ cron, interval }: ScheduledTask) => Boolean(cron || (interval && interval !== "disabled"));
