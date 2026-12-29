import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  deployHeartbeatShellTask,
  retireHeartbeatShellTask,
  readHeartbeatSwitch,
  upsertHeartbeatShellTask,
} from "@/lib/rtx/heartbeat-task-block";
import { findDoubtfulClose, isCronExpression, readHeartbeat } from "@/lib/rtx/heartbeat-document";
import { readSchedule } from "@/lib/rtx/heartbeat-scheduler";
import { describeYaml, readYaml, YamlRejected, YamlUnknown } from "@/lib/rtx/heartbeat-yaml";
import { ENTRY_FORMS, RARE_FORMS, generateCronTexts, generateRareFiles, generateYamlTexts, RARE_LINES } from "@/test/heartbeat-files";
import { spawnSync } from "../../../scripts/lib/child-with-limit.mjs";

/**
 * Assert the emitted HEARTBEAT.md against RealTimeX's *real* task parser.
 *
 * Four P1s shipped from this writer, all the same shape: the file looked correct
 * and the runtime disagreed. A unit test that inspects our own output cannot
 * catch that — only the parser that actually schedules the task can. See #301.
 *
 * This asserts against a sibling repo's runtime code, so it lives in its own
 * `contract` vitest project and is excluded from `unit`: the default gate must
 * never depend on whether that checkout exists or what state it is in. Run it
 * with `npm run contract:heartbeat`.
 *
 * It skips when the repo is absent, and fails when `RTX_APP_REPO` is set but
 * unusable, so an intentional run cannot silently degrade into a skip.
 */
const PARSER_REL = "server/utils/heartbeat/taskBlock.js";
const SELECTION_REL = "server/utils/heartbeat/taskSelection.js";
/** Decides since RealTimeX 1.1.600-dev whether the workspace runs, from the file alone (#330). */
const DESIRED_STATE_REL = "server/utils/heartbeat/desiredState.js";

function resolveAppRepo(): { path: string | null; explicit: boolean } {
  const explicit = process.env.RTX_APP_REPO?.trim();
  if (explicit) return { path: resolve(explicit), explicit: true };

  for (const candidate of [
    resolve(process.cwd(), "../realtimex-ai-app"),
    resolve(process.cwd(), "../../rtgit/realtimex-ai-app"),
    resolve(process.cwd(), "../../realtimex-ai-app"),
  ]) {
    if (existsSync(join(candidate, PARSER_REL))) {
      return { path: candidate, explicit: false };
    }
  }
  return { path: null, explicit: false };
}

const SCOUT = {
  name: "snowball-seed-scout",
  executor: "shell" as const,
  command: "bash ./scripts/snowball-seed-scout/scout.sh",
  interval: "4h",
  timeout: 900,
};

const EXISTING = "morning-brief";

/** `null` expectation means: the writer must refuse and leave the file untouched. */
const SHAPES: Array<{ name: string; content: string; expect: string[] | null }> = [
  {
    name: "block list",
    content: `# H\n\ntasks:\n\n- name: ${EXISTING}\n  agent: claude\n  prompt: keep-me\n  interval: 24h\n`,
    expect: [EXISTING, SCOUT.name],
  },
  {
    name: "empty inline (provisioned starter)",
    content: `# H\n\ntasks: []\n\n## Check\n`,
    expect: [SCOUT.name],
  },
  {
    name: "empty inline, spaced with comment",
    content: `# H\n\ntasks: [ ]   # none yet\n`,
    expect: [SCOUT.name],
  },
  {
    name: "populated inline, loose markdown",
    content: `# H\n\ntasks: [{ name: ${EXISTING}, agent: claude }]\n\n## Check\n`,
    expect: null,
  },
  {
    name: "populated inline, YAML front matter",
    content: `---\ntasks: [{ name: ${EXISTING}, agent: claude }]\n---\n\n# H\n`,
    expect: null,
  },
  {
    name: "front-matter block list",
    content: `---\ntasks:\n  - name: ${EXISTING}\n    agent: claude\n    prompt: p\n---\n\n# H\n`,
    expect: [EXISTING, SCOUT.name],
  },
  {
    name: "no tasks key",
    content: `# H\n\nNothing scheduled.\n`,
    expect: [SCOUT.name],
  },
  {
    name: "heartbeat document",
    content: `# H\n\nheartbeat:\n  enabled: true\ntasks:\n  - name: ${EXISTING}\n    agent: claude\n    prompt: p\n`,
    expect: [EXISTING, SCOUT.name],
  },
  {
    name: "indented example (RealTimeX reads it as the list, so refused)",
    content: `# H\n\nExample:\n\n    tasks: [{ name: ex }]\n\ntasks:\n\n- name: ${EXISTING}\n  agent: claude\n  prompt: p\n`,
    expect: null,
  },
  {
    name: "fenced example (live to the parser, so refused)",
    content: "# H\n\n```yaml\ntasks: [{ name: ex }]\n```\n\ntasks:\n\n- name: " + EXISTING + "\n  agent: claude\n  prompt: p\n",
    expect: null,
  },
];

/** Parse each file with RealTimeX's parser, in its own repo so its deps resolve. */
function parseWithRealtimeX(appRepo: string, files: string[]): Array<string[] | null> {
  const script = `
    const fs = require("fs");
    const { parseTaskBlock } = require("./${PARSER_REL}");
    const out = JSON.parse(process.argv[1]).map((file) => {
      const content = fs.readFileSync(file, "utf8");
      if (content === "__REFUSED__") return null;
      const tasks = parseTaskBlock(content) || [];
      return tasks.map((task) => task.name);
    });
    process.stdout.write(JSON.stringify(out));
  `;
  const result = spawnSync("node", ["-e", script, JSON.stringify(files)], {
    cwd: appRepo,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(
      `RealTimeX parser invocation failed: ${result.stderr || result.stdout}`,
    );
  }
  return JSON.parse(result.stdout) as Array<string[] | null>;
}

const { path: appRepo, explicit } = resolveAppRepo();
const parserPath = appRepo ? join(appRepo, PARSER_REL) : null;
const usable = Boolean(parserPath && existsSync(parserPath));

const misconfigured = explicit && !usable;

describe("HEARTBEAT.md runtime contract", () => {
  // Report misconfiguration as a failing test rather than a module-load throw: a
  // top-level throw takes the whole file's suite down with a cryptic error, and
  // would do the same to any project that happened to include this file.
  it.runIf(misconfigured)("rejects an unusable RTX_APP_REPO", () => {
    expect.fail(
      `RTX_APP_REPO is set to "${process.env.RTX_APP_REPO}" but ${PARSER_REL} was not found there. ` +
        "Point it at a realtimex-ai-app checkout, or unset it to auto-discover one.",
    );
  });
});

describe.skipIf(!usable || misconfigured)("HEARTBEAT.md runtime contract", () => {
  it("emits tasks RealTimeX actually schedules, in both line endings", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-contract-"));
    const cases: Array<{ label: string; file: string; expect: string[] | null }> = [];

    for (const shape of SHAPES) {
      for (const eol of ["lf", "crlf"] as const) {
        const content =
          eol === "lf" ? shape.content : shape.content.replace(/\n/g, "\r\n");
        const label = `${shape.name} [${eol}]`;

        let after: string;
        try {
          after = upsertHeartbeatShellTask(content, SCOUT);
        } catch {
          after = "__REFUSED__";
        }

        const file = join(dir, `${cases.length}.md`);
        writeFileSync(file, after);
        cases.push({ label, file, expect: shape.expect });
      }
    }

    const parsed = parseWithRealtimeX(appRepo as string, cases.map((c) => c.file));

    // Collect every mismatch rather than aborting on the first: the value of a
    // matrix is seeing which shapes broke together, not just the earliest one.
    const failures: string[] = [];
    cases.forEach((testCase, index) => {
      const actual = parsed[index];
      if (testCase.expect === null) {
        if (actual !== null) {
          failures.push(
            `${testCase.label}: expected a refusal, but the writer wrote a file RealTimeX reads as [${actual.join(", ") || "none"}]`,
          );
        }
        return;
      }
      if (actual === null) {
        failures.push(`${testCase.label}: refused, expected ${testCase.expect.join(", ")}`);
        return;
      }
      for (const name of testCase.expect) {
        if (!actual.includes(name)) {
          failures.push(
            `${testCase.label}: RealTimeX sees [${actual.join(", ") || "none"}], missing "${name}"`,
          );
        }
      }
    });

    expect(failures, failures.join("\n")).toEqual([]);
  });

  it("emits the scout as an executable shell task", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-contract-exec-"));
    const file = join(dir, "HEARTBEAT.md");
    writeFileSync(file, upsertHeartbeatShellTask("# H\n\ntasks: []\n", SCOUT));

    const script = `
      const fs = require("fs");
      const { parseTaskBlock } = require("./${PARSER_REL}");
      const tasks = parseTaskBlock(fs.readFileSync(process.argv[1], "utf8")) || [];
      process.stdout.write(JSON.stringify(tasks.find((t) => t.name === ${JSON.stringify(SCOUT.name)}) || null));
    `;
    const result = spawnSync("node", ["-e", script, file], {
      cwd: appRepo as string,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);

    // Visible to the runtime is not enough — it has to be runnable.
    const task = JSON.parse(result.stdout) as Record<string, unknown> | null;
    expect(task).not.toBeNull();
    expect(task?.executor).toBe("shell");
    expect(task?.command).toBe(SCOUT.command);
    expect(task?.interval).toBe("4h");
  });
});

interface RuntimeView {
  status: string;
  enabled: boolean | null;
  timezone: string | null;
  /** All of the heartbeat setting. */
  settings: string;
  /** The settings its older reader takes from the file, also where the other one finds none. */
  older: string;
  /** Whether the heartbeat setting comes from the file. */
  isSet: boolean;
  tasks: string[];
  scheduled: string[];
  /** Every task with all RealTimeX knows about it. */
  full: string[];
  /** What the older task reader sees; approval of shell tasks uses it. */
  listed: string[];
  /** Every task with all that the older task reader knows about it. */
  listedFull: string[];
  /** The task of a run that names none; undefined when RealTimeX finds no tasks for it. */
  defaultTask?: string;
}

/** Read each file with the reader that decides whether RealTimeX runs the workspace. */
function readWithRealtimeX(repo: string, dir: string, contents: string[]): RuntimeView[] {
  const script = `
    const fs = require("fs");
    console.warn = () => {};
    const { parseHeartbeatDesiredState } = require("./${DESIRED_STATE_REL}");
    const { parseTaskBlock, parseHeartbeatSettingsBlock } = require("./${PARSER_REL}");
    const { resolveDefaultHeartbeatTask } = require("./${SELECTION_REL}");
    const out = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).map((content) => {
      const { status, snapshot } = parseHeartbeatDesiredState(content);
      const tasks = snapshot ? snapshot.tasks : [];
      return {
        status,
        enabled: snapshot ? snapshot.config.enabled : null,
        timezone: snapshot ? snapshot.config.timezone : null,
        settings: JSON.stringify(snapshot ? snapshot.config : null),
        older: JSON.stringify(parseHeartbeatSettingsBlock(content)),
        isSet: Boolean(snapshot && snapshot.hasConfiguration),
        tasks: tasks.map((task) => task.name),
        full: tasks.map((task) => JSON.stringify(task)),
        scheduled: tasks
          .filter((task) => task.cron || (task.interval && task.interval !== "disabled"))
          .map((task) => task.name),
        listed: (parseTaskBlock(content) || []).map((task) => task.name),
        listedFull: (parseTaskBlock(content) || []).map((task) => JSON.stringify(task)),
        defaultTask: resolveDefaultHeartbeatTask(content).task?.name,
      };
    });
    fs.writeFileSync(process.argv[2], JSON.stringify(out));
  `;
  const input = join(dir, "in.json");
  const output = join(dir, "out.json");
  writeFileSync(input, JSON.stringify(contents));
  const result = spawnSync("node", ["-e", script, input, output], { cwd: repo, encoding: "utf8", timeout: 3 * 60_000 });
  if (result.status !== 0) {
    throw new Error(`RealTimeX reader failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(readFileSync(output, "utf8")) as RuntimeView[];
}

const AGENT_TASK = "- name: brief\n  agent: claude\n  prompt: p\n  interval: 24h\n";
const TASK_LISTS: Record<string, string> = {
  "no key": "",
  empty: "tasks: []\n",
  "empty with comment": "tasks: [ ]   # none yet\n",
  "bare key": "tasks:\n",
  one: `tasks:\n\n${AGENT_TASK}`,
  "comment above": `tasks: # mine\n  # first\n${AGENT_TASK}`,
  several:
    "tasks:\n- id: x1\n  name: 'by id'\n  agent: claude\n  cron: 0 8 * * *\n  prompt: |\n    heartbeat:\n      enabled: false\n    tasks: [no]\n\n    end\n" +
    "- name: off\n  executor: shell\n  command: echo a # note\n  interval: disabled\n" +
    "- name: manual\n  agent: '@claude'\n  prompt: p\n  skills:\n    - alpha\n",
  "comment at the line start": `tasks:\n# mine, keep\n${AGENT_TASK}`,
  "comment between tasks": `tasks:\n${AGENT_TASK}\n# second\n${AGENT_TASK.replace("brief", "later")}`,
  "bare # between tasks": `tasks:\n${AGENT_TASK}#\n${AGENT_TASK.replace("brief", "later")}`,
  "comment before the scout": `tasks:\n${AGENT_TASK}# scout\n- name: ${SCOUT.name}\n  executor: shell\n  command: bash old.sh\n  interval: 1h\n`,
  "comment, then a task by id": `tasks:\n# mine\n- id: x1\n  name: later\n  agent: claude\n  prompt: p\n  interval: 2h\n- name: ${SCOUT.name}\n  executor: shell\n  command: bash old.sh\n  interval: 1h\n`,
  "comment, then an indented list": `tasks:\n# mine\n${AGENT_TASK.replace(/^/gm, "  ").trimEnd()}\n`,
  "comment inside a task": "tasks:\n- name: torn\n  agent: claude\n# why\n  prompt: p\n  interval: 24h\n",
  "names in quotes": `tasks:\n${AGENT_TASK.replace("brief", '"Brief #1"')}${AGENT_TASK.replace("brief", '"a \\"b\\" # c"')}${AGENT_TASK.replace("brief", "'it''s # 2'")}- { name: "x, # y", executor: shell, command: echo, interval: 1h }\n`,
  "dash on its own line": "tasks:\n  -\n    name: alone\n    agent: claude\n    prompt: p\n    interval: 24h\n  - # note\n    agent: claude\n    name: second\n    prompt: p\n",
  indented: `tasks:\n${AGENT_TASK.replace(/^/gm, "  ").trimEnd()}\n`,
  "scout already there": `tasks:\n- name: ${SCOUT.name}\n  executor: shell\n  command: bash old.sh\n  interval: 1h\n${AGENT_TASK}`,
};
const MAPPINGS: Record<string, string> = {
  none: "",
  on: "heartbeat:\n  # mine\n  every: 30m\n  enabled: true # yes\n",
  "on, capital": "heartbeat:\n    enabled: True\n",
  "on, flow": "heartbeat: { timezone: UTC, enabled: true }\n",
  off: "heartbeat:\n  enabled: false\n  active-hours:\n    start: 08:00\n",
  "off, flow": "heartbeat: {enabled: false}\n",
  yes: "heartbeat:\n  enabled: yes\n",
  quoted: 'heartbeat:\n  enabled: "true"\n',
  "not said": "heartbeat:\n  timezone: UTC\n",
  empty: "heartbeat:\n",
};
/** Where the mapping stands relative to the tasks; `m` and `t` each end with a line end or are empty. */
const LAYOUTS: Record<string, (m: string, t: string) => string> = {
  "loose, mapping first": (m, t) => `# H\n\nText.\n\n${m}${t}`,
  "loose, tasks first": (m, t) => `# H\n\n${t}${m}`,
  "loose, heading between": (m, t) => `# H\n\n${m}\n## Tasks\n\n${t}`,
  "loose, mapping after a heading": (m, t) => `${t}\n## Later\n\n${m}`,
  "front matter, both": (m, t) => `---\n${m}${t}---\n\n# H\n`,
  "front matter, tasks first": (m, t) => `---\n${t}${m}---\n# H\n`,
  "front matter, tasks in the text": (m, t) => `---\n${m}---\n\n# H\n\n${t}`,
  "front matter, mapping in the text": (m, t) => `---\n${t}---\n\n${m}`,
  "front matter, comment only": (m, t) => `---\n# c\n---\n\n${m}${t}`,
  "front matter, unknown key": (m, t) => `---\ntitle: x\n${m}---\n\n${t}`,
  "front matter, not closed": (m, t) => `---\n\n${m}${t}`,
  "example first": (m, t) => `# H\n\n    tasks: [{ name: ex }]\n\n${m}${t}`,
  "complete example under its own heading": (m, t) =>
    `# H\n\n    tasks:\n      - name: ex\n        agent: claude\n        prompt: p\n\n## T\n\n${m}${t}`,
  "real list, indented": (m, t) =>
    `# H\n\n  tasks:\n    - name: kept\n      agent: claude\n      prompt: p\n\n## T\n\n${m}${t}`,
  "main task first": (m, t) => `main-task:\n  prompt: x\n\n${m}${t}`,
};
const ENDINGS: Record<string, string> = {
  end: "",
  heading: "\n## Notes\n\nText.\n",
  "heading, no last line end": "## Notes\n\nText.",
  prose: "\nText right below.\n",
};

interface GeneratedFile {
  label: string;
  content: string;
  hasMapping: boolean;
}

function generateFiles(): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  for (const [layout, build] of Object.entries(LAYOUTS)) {
    for (const [mapping, m] of Object.entries(MAPPINGS)) {
      for (const [list, t] of Object.entries(TASK_LISTS)) {
        for (const [ending, tail] of Object.entries(ENDINGS)) {
          const lf = build(m, t) + tail;
          for (const eol of ["lf", "crlf"]) {
            files.push({
              label: [layout, mapping, list, ending, eol].join(" | "),
              content: eol === "lf" ? lf : lf.replace(/\n/g, "\r\n"),
              hasMapping: m !== "",
            });
          }
        }
      }
    }
  }
  return files;
}

type Task = Record<string, unknown> & { name: string };

/**
 * A task with every field; what isn't set is as RealTimeX takes it. The scheduler keeps or drops a
 * line end at the end of a prompt depending on what comes below it, and `\r` depending on how it reads.
 */
const wholeTask = (task: Task): Task => ({
  id: null, threadId: null, threadSlug: null, useProvidedThreadSlug: false, directPrompt: false, resumeSession: false,
  autoCloseTerminalOnStop: true, promptArtifactCategory: null, promptArtifactRetention: "ephemeral", default: null,
  runtimeOptionValues: null, preferredSkills: null, owner: null,
  ...task, taskKey: null, executor: task.executor ?? "agent", agent: task.agent === null ? null : String(task.agent),
  prompt: String(task.prompt ?? "").replace(/\r/g, "").trimEnd(),
});

/** A name as the file means it: line by line, the scheduler leaves a comment and then the quotes on it. */
const bareName = (name: string) => name.replace(/\s+#.*$/, "").replace(/^(["'])(.*)\1$/, "$2");

/** Each other task by its name, or by its place among those of that name. */
function othersOf(tasks: string[], names: string[]): Map<string, Task> {
  const map = new Map<string, Task>();
  for (const task of tasks.map((one) => JSON.parse(one) as Task)) {
    // Another task can really be called `snowball-seed-scout # x`, in quotes.
    if (task.name === SCOUT.name || (bareName(task.name) === SCOUT.name && !names.includes(task.name))) continue;
    let key = task.name;
    while (map.has(key)) key += "+";
    map.set(key, wholeTask(task));
  }
  return map;
}

const isRunOnSchedule = ({ cron, interval }: Task) => Boolean(cron || (interval && interval !== "disabled"));

/**
 * What a write did to another task in the eyes of the scheduler, or null. It has to hold every task
 * with every field as before; only a field that it read wrongly it may read as the exact reader does.
 * One that it didn't find before it has to read as that reader does, but for a comment behind a text.
 */
function harmDone(was: RuntimeView, is: RuntimeView): string | null {
  const [old, now, right] = [was.listedFull, is.listedFull, was.full].map((tasks) => othersOf(tasks, was.tasks));
  const bare = (text: unknown) => String(text).replace(/\s+#.*$/, "");
  // First of all, and without looking at the other reader: the scheduler can have a task from a list
  // that the other one doesn't read. Only a line in a text that looks like a task is none.
  for (const key of old.keys()) {
    // The quote that ends such a text can stand behind it.
    const name = bareName(key).replace(/["']$/, "");
    const isText = !right.has(name) && was.full.some((task) => Object.values(JSON.parse(task)).some((text) => String(text).includes(`- name: ${name}`)));
    if (!isText && !now.has(key) && !now.has(name)) return `loses the task ${key} for the scheduler`;
  }
  for (const [key, task] of now) {
    const [before, meant] = [old.get(key), right.get(key) ?? right.get(bare(key))];
    // It finds this one only now, and nobody but a person can start it.
    if (!before && !isRunOnSchedule(task)) continue;
    for (const [field, value] of Object.entries(task)) {
      const text = JSON.stringify(value);
      if (text === JSON.stringify(meant?.[field]) || (before && text === JSON.stringify(before[field]))) continue;
      if (!before && field !== "interval" && field !== "cron" && bare(value) === String(meant?.[field])) continue;
      return `${before ? `changes ${field} of` : `starts with a wrong ${field}`} the task ${key} for the scheduler: ${text}`;
    }
  }
  return null;
}

/**
 * The first line that a write took from the user, or null. Told by the lines alone, with nothing of
 * the code under test. The files here write the scout's entry with these fields; it ends at the first
 * line that has none of them at its own indentation. Blank lines don't count. A comment behind an
 * empty `tasks:` may stand below it, `[]` may go, and the setting that a deploy adds may be there.
 */
function lineTaken(before: string, after: string): string | null {
  const linesOf = (text: string) => {
    const lines = text.replace(/^\uFEFF/, "").replace(/\r/g, "").split("\n");
    const kept: string[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const dash = lines[index].match(/^( *)- (?=\S)/);
      let end = index;
      if (dash) {
        const isField = (line: string) =>
          line.startsWith(`${dash[1]}  `) && /^(?:name|executor|command|interval|cron|timeout|skills|id|cwd):(?: |$)/.test(line.slice(dash[1].length + 2));
        const isOpen = (line: string) => /^ *skills:$/.test(line);
        end = index + 1;
        while (end < lines.length && (isField(lines[end]) || (/^ +- \w+$/.test(lines[end]) && (isOpen(lines[end - 1]) || / - \w+$/.test(lines[end - 1]))))) end += 1;
        if (!lines.slice(index, end).some((line) => /^ *(?:- )?name: (["']?)snowball-seed-scout\1(?:\s+#.*)?$/.test(line))) end = index;
      }
      if (end > index) index = end - 1;
      else if (lines[index].trim() !== "") kept.push(lines[index]);
    }
    return kept;
  };
  const isAdded = !/^heartbeat:/m.test(before);
  const now = linesOf(isAdded ? after.replace(/^(?:heartbeat:\r?\n {2}enabled: true\r?\n {2}timezone: .*\r?\n)/m, "") : after);
  let at = 0;
  for (const line of linesOf(before)) {
    if (now[at] === line) at += 1;
    else {
      const key = line.match(/^tasks: *(?:\[\])? *(#.*)?$/);
      if (!key || now[at] !== "tasks:") return line;
      at += 1;
      if (key[1] && now[at]?.trim() !== key[1]) return line;
      if (key[1]) at += 1;
    }
  }
  return now.slice(at).filter((line) => line !== "tasks:")[0] ?? null;
}

/** The other tasks that the scheduler runs on schedule. */
const dueOthers = ({ listedFull }: RuntimeView) =>
  listedFull
    .map((task) => JSON.parse(task) as Task)
    .filter((task) => task.name !== SCOUT.name && isRunOnSchedule(task))
    .map(({ name }) => name);

/** Whether the scheduler has the tasks that Signals says it has, with the same fields. */
function scheduleDisagreement(content: string, view: RuntimeView): string | null {
  const text = (tasks: Task[]) => JSON.stringify(tasks.map((task) => Object.entries(task).sort(([a], [b]) => (a < b ? -1 : 1))));
  const mine = readSchedule(content);
  const theirs = view.listedFull.map((task) => JSON.parse(task) as Task);
  if (!mine) return "Signals can't tell what the scheduler reads";
  // react-doctor-disable-next-line react-doctor/no-json-parse-stringify-clone -- not a copy: it drops the fields without a value, as the scheduler's own output does
  return text(JSON.parse(JSON.stringify(mine)) as Task[]) === text(theirs)
    ? null
    : `the scheduler has ${JSON.stringify(theirs)}, Signals says ${JSON.stringify(mine)}`;
}

/** Signals must accept exactly the files that RealTimeX accepts, and see the same in them. */
function disagreement(content: string, view: RuntimeView): string | null {
  const file = readHeartbeat(content);
  if (!file) return "Signals can't tell";
  const isAccepted = file.mistakes.length === 0;
  if (isAccepted !== (view.status !== "invalid")) {
    return `Signals ${isAccepted ? "accepts" : `rejects it (${file.mistakes[0].text})`}, RealTimeX reads ${view.status}`;
  }
  const { reading } = file;
  if (!isAccepted || !reading) return null;
  const mine = [
    reading.enabled,
    reading.tasks.map((task) => task.name),
    reading.tasks.filter((task) => task.scheduled).map((task) => task.name),
  ];
  const theirs = [view.enabled, view.tasks, view.scheduled];
  return JSON.stringify(mine) === JSON.stringify(theirs)
    ? scheduleDisagreement(content, view)
    : `Signals reads ${JSON.stringify(mine)}, RealTimeX ${JSON.stringify(theirs)}`;
}

/** Lines of `before` that are missing from `after`, in order, with their line ends. */
function lostLines(before: string, after: string): string[] {
  const rest = after.split(/(?<=\n)/);
  let from = 0;
  return before.split(/(?<=\n)/).filter((line) => {
    const at = rest.findIndex(
      (candidate, index) =>
        // A last line without a line end gets one when something follows it.
        index >= from && (candidate === line || candidate.replace(/\r?\n$/, "") === line),
    );
    if (at < 0) return line !== "";
    from = at + 1;
    return false;
  });
}

describe.skipIf(!usable || misconfigured)("HEARTBEAT.md switch contract", () => {
  it("says on exactly when RealTimeX reads on, and loses no task or line", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-switch-"));
    try {
      const all = generateFiles();
      const views = readWithRealtimeX(appRepo as string, dir, all.map((file) => file.content));
      const refused = new Set<GeneratedFile>();
      all.forEach((file, index) => {
        // RealTimeX takes an indented block for the tasks, and then no list below it.
        const isBelow = /^(?:example first|complete example under its own heading|real list, indented) \| /.test(file.label);
        const isRejected = views[index].status === "invalid";
        try {
          deployHeartbeatShellTask(file.content, SCOUT, null);
          expect(isBelow, file.label).toBe(false);
        } catch (error) {
          expect(String(error)).toContain("did not change HEARTBEAT.md");
          expect(isBelow || isRejected, file.label).toBe(true);
          refused.add(file);
        }
      });
      const files = all.filter((file) => !refused.has(file));
      const edits = files.map(({ content }) =>
        deployHeartbeatShellTask(content, SCOUT, "Asia/Ho_Chi_Minh"),
      );
      const before = readWithRealtimeX(appRepo as string, dir, files.map((f) => f.content));
      const after = readWithRealtimeX(appRepo as string, dir, edits.map((e) => e.content));
      // Without the switch, empty front matter stays a mistake.
      const taskOnly = files.map(({ content }) => {
        try {
          return upsertHeartbeatShellTask(content, SCOUT);
        } catch {
          return content;
        }
      });
      const withTaskOnly = readWithRealtimeX(appRepo as string, dir, taskOnly);
      const states: Record<string, number> = {};
      const failures: string[] = [];

      files.forEach(({ label, content, hasMapping }, index) => {
        const fail = (reason: string) => failures.push(`${label}: ${reason}`);
        const edit = edits[index];
        const was = before[index];
        const is = after[index];
        states[edit.state] = (states[edit.state] ?? 0) + 1;

        for (const [text, view] of [[content, was], [edit.content, is]] as const) {
          const reason = disagreement(text, view);
          if (reason) fail(reason);
        }
        if (is.status === "invalid") fail("written, and RealTimeX rejects it");
        const harm = harmDone(was, is);
        if (harm) fail(harm);

        const runs = is.status === "valid" && is.enabled === true;
        const saysOn = edit.state === "switched_on" || edit.state === "on";
        if (saysOn !== runs) fail(`says ${edit.state}, RealTimeX reads ${is.status}/${is.enabled}`);
        if (runs) {
          const expected = [...was.tasks, ...was.listed, SCOUT.name];
          for (const name of expected) {
            if (!is.tasks.includes(name)) fail(`lost task ${name}`);
          }
          // RealTimeX's task list reads tasks below front matter line by line and
          // knows only items that begin with their name. The schedule has them all.
          const byLine = /^---/.test(edit.content) && !/^---[^]*?\ntasks:[^]*?\n---/.test(edit.content);
          for (const name of [...was.listed, SCOUT.name]) {
            if (byLine && ["by id", "x, # y", "alone", "second"].includes(name)) continue;
            if (!is.listed.includes(name)) fail(`task ${name} left the task list`);
          }
        }
        if (edit.state === "switched_on") {
          if (is.timezone !== "Asia/Ho_Chi_Minh") fail(`time zone ${is.timezone}`);
          const also = dueOthers(is);
          if (JSON.stringify(also) !== JSON.stringify(edit.alsoSwitchedOn)) {
            fail(`names [${edit.alsoSwitchedOn}], RealTimeX schedules [${also}]`);
          }
          if (was.enabled === true) fail("was on already");
        } else if (edit.content !== taskOnly[index]) {
          fail(`${edit.state}, but more than the task was written`);
        }
        // Where RealTimeX finds the scout and there is no mapping, only the switch is missing.
        const found = withTaskOnly[index];
        const findable = found.status === "absent" && found.tasks.includes(SCOUT.name);
        if (findable && !hasMapping && !saysOn) fail("not switched on");

        const again = deployHeartbeatShellTask(edit.content, SCOUT, "Asia/Ho_Chi_Minh");
        if (again.content !== edit.content) fail("a second deploy changes the file");
        if (again.state !== (saysOn ? "on" : edit.state)) fail(`second deploy says ${again.state}`);

        // The scout's own old lines are replaced, and may move.
        const others = content.replace(/^- name: snowball-seed-scout\r?\n(?: {2}.*\r?\n)+/gm, "");
        const lost = lostLines(others, edit.content).filter(
          (line) => !/^tasks\s*:.*\S/.test(line),
        );
        if (lost.length > 0) fail(`lost ${JSON.stringify(lost)}`);
      });

      expect(all.length).toBe(
        2 *
          [LAYOUTS, MAPPINGS, TASK_LISTS, ENDINGS].reduce((n, set) => n * Object.keys(set).length, 1),
      );
      for (const state of ["switched_on", "on", "off", "unreadable"]) {
        expect(states[state], state).toBeGreaterThan(0);
      }
      expect(failures.length, `${JSON.stringify(states)}\n${failures.slice(0, 60).join("\n")}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});

/** A task that uses every kind of value, one line each, so a comment can go between any two. */
const RICH_TASK = [
  "- name: rich",
  "  agent: '@claude'",
  "  thread-slug: daily",
  "  owner:",
  "    pluginId: x",
  "    note: two words",
  "  runtime-option-values:",
  "    level: high",
  "  skills:",
  "    - alpha",
  "    - beta@latest:prefer",
  "  preferred-skills:",
  "  - gamma",
  "  prompt: |",
  "    One: two",
  "",
  "    - three # four",
  "  timeout: 1h30m",
  "  model: \"a: b\"",
  "  cron: 0 8 * * 1-5",
  "  direct-prompt: true",
];
const COMMENTS = ["# c", "#c", "#", "  # c", "      # c", "# c\n", "#    - old", "#  cron: x", "# c\n# d"];
/** One mistake each that makes RealTimeX reject the whole file, or a form it accepts. */
const TASK_LINES = [
  "prompt: Check this: the inbox",
  "prompt: 'Check this: the inbox'",
  "prompt: see http://x.test/a#b",
  "prompt: one\n    two\n    three",
  "prompt: one\n    two: three",
  "prompt: one\n  # c\n    two",
  "prompt: \"one\n    two\"",
  "prompt: >-\n    one\n    two",
  "prompt: |2\n    one",
  "prompt: |+\n    one",
  "prompt: |+\n    one\n\n",
  "prompt: see:\u00a0two",
  "prompt: \u00a0one",
  "prompt: \"one \n    two\"",
  "prompt: \"one\\\n    two\"",
  "prompt: \"one\ttwo\"",
  "prompt: \"caf\\xe9\"",
  "prompt: \"caf\\u00e9\"",
  "prompt: \"one\n\n    two\"",
  "prompt:\n    one\n    two",
  "prompt: [a",
  "prompt: 'a' b",
  "prompt:",
  "prompt: p\n  cron: 0 8 * * *\n  interval: 1h",
  "prompt: p\n  interval: daily",
  "prompt: p\n  interval: 1h30m",
  "prompt: p\n  interval: 30",
  "prompt: p\n  interval: 0m",
  "prompt: p\n  interval: Disabled",
  "prompt: p\n  interval: 1h # c",
  "prompt: p\n  interval: |\n    1h",
  "prompt: p\n  cron: 0 25 * * *",
  "prompt: p\n  cron: '@daily'",
  "prompt: p\n  cron: H 8 * * *",
  "prompt: p\n  cron: 0 8 * * MON,THU",
  "prompt: p\n  cron: \"*/5 * * * *\"",
  "prompt: p\n  cron: */5 * * * *",
  "prompt: p\n  description: x",
  "prompt: p\n  prompt: q",
  "prompt: p\n  thread-slug: a\n  threadSlug: b",
  "prompt: p\n  name: b",
  "prompt: p\n  default: yes",
  "prompt: p\n  default: true",
  "prompt: p\n  owner: me",
  "prompt: p\n  owner: { pluginId: x, tags: [a, b] }",
  "prompt: p\n  prompt-artifact-retention: forever",
  "prompt: p\n  prompt-artifact-retention: durable",
  "prompt: p\n  executor: python",
  "prompt: p\n  executor: shell",
  "prompt: p\n  thread-id: 0x10",
  "prompt: p\n  model: 4.5",
  "prompt: p\n  model: 01",
  "prompt: p\n  model: +1",
  "prompt: p\n  model: 1e3",
  "prompt: p\n  model: 12345678901234567",
  "prompt: p\n  cron: 0 8 L * *",
  "prompt: p\n  cron: 0 8 *,1 * *",
  "prompt: p\n zzz: 1\n  model: m",
  "prompt: p\n  model: 2026-12-23",
  "prompt: p\n   model: m",
  "prompt: p\n model: m",
  "prompt: p\n\tmodel: m",
  "prompt: &p text",
  "prompt: p\n  agent: @claude",
  "prompt: |\n    p\n  agent: @claude",
  "prompt: p\n- name: a",
  "prompt: p\n- id: a\n  name: b\n  prompt: p",
  "prompt: p\n- just text",
  "prompt: p\n  skills: alpha, beta",
  "prompt: p\n  skills:\n   - alpha\n   - beta",
  "prompt: p\n  skills:\n   - alpha\n    - beta",
];
/** Values that go on at the start of a line, where text usually ends the task. */
const LONG_VALUES = [
  'prompt: "one\ntwo"',
  'prompt: "one\nkey: two"',
  'prompt: "one\n\n- name: two"',
  "prompt: 'one\nit''s two' # c",
  'prompt: &p "one\ntwo"',
  "prompt: p\n  owner: {\npluginId: x\n}",
  'prompt: p\n  owner: { pluginId: "}",\ntags: [a,\nb] }',
  "prompt: p\n  skills: [\nalpha, it's,\n]",
  "prompt: p\n  skills:\n    - 'alpha\nbeta'",
];
/** A quote or bracket left open in the scout's entry, and a task in which it would close. */
const UNCLOSED = [
  ['model: "m', 'prompt: "\n    text"'],
  ["model: 'm", "prompt: '\n    text'"],
  ["skills: [a", "prompt: see b ]"],
  ["owner: { pluginId: x", "prompt: see b }"],
];
const SETTING_LINES = [
  "every: 30m",
  "every: daily",
  "check-interval: 0m",
  "timezone: Asia/Ho_Chi_Minh",
  "timezone: Mars/Base",
  "timezone: UTC+3",
  "timezone: utc-03:30",
  "timezone: UTC+3:3",
  "timezone: local",
  "timezone: System",
  "active-hours:\n    start: 08:00\n    end: 24:00",
  "active-hours:\n    start: 24:00",
  "active-hours: 08:00-17:00",
  "auto-pilot: true",
  "auto-pilot: on",
  "color: red",
  "enabled: true",
  // `agent: name` is left out: RealTimeX opens its database to resolve it.
  "agent:\n    terminal: { provider: claude }",
];
const PLACES: Record<string, (list: string) => string> = {
  loose: (list) => `# H\n\ntasks:\n${list}`,
  "loose, on": (list) => `heartbeat:\n  enabled: true\ntasks:\n${list}\n## Notes\n\nText.\n`,
  "front matter": (list) => `---\ntasks:\n${list}---\n\n# H\n`,
  "front matter, on": (list) => `---\nheartbeat:\n  enabled: true\ntasks:\n${list}---\n`,
  "front matter, comment only": (list) => `---\n# c\n---\n\ntasks:\n${list}`,
  "mark, tasks first": (list) => `\uFEFFtasks:\n${list}heartbeat:\n  enabled: true\n`,
  "mark, front matter, on": (list) => `\uFEFF---\nheartbeat:\n  enabled: true\ntasks:\n${list}---\n`,
  "mark, tasks right below the front matter": (list) => `\uFEFF---\nheartbeat:\n  enabled: true\n---\ntasks:\n${list}`,
  "front matter, tasks in the text": (list) => `---\nheartbeat:\n  enabled: true\n---\n\ntasks:\n${list}`,
};
const OLD_SCOUT = `- name: ${SCOUT.name}\n  executor: shell\n  command: bash old.sh\n  interval: 1h\n`;

/** Every comment at every place in a task, and every form above, around a scout or without one. */
function generateTaskFiles(): Array<{ label: string; content: string }> {
  const lists: Array<[string, string]> = [];
  for (const comment of COMMENTS) {
    for (let at = 0; at <= RICH_TASK.length; at += 1) {
      const rich = [...RICH_TASK.slice(0, at), comment, ...RICH_TASK.slice(at)].join("\n") + "\n";
      const label = `${JSON.stringify(comment)} at ${at}`;
      lists.push([label, rich], [`${label}, scout above`, OLD_SCOUT + rich], [`${label}, scout below`, rich + OLD_SCOUT]);
    }
  }
  for (const line of TASK_LINES) {
    lists.push([JSON.stringify(line), `- name: a\n  agent: claude\n  ${line}\n`]);
  }
  for (const text of LONG_VALUES) {
    for (const model of ["m", "&m x", "2026-12-23"]) {
      const first = `- name: a\n  agent: claude\n  model: ${model}\n  prompt: p\n`;
      const last = `- name: b\n  agent: claude\n  ${text}\n  interval: 1h\n`;
      const label = `${JSON.stringify(text)}, model ${model}`;
      lists.push([label, first + last], [`${label}, scout below`, first + last + OLD_SCOUT], [`${label}, first`, last + first]);
    }
  }
  for (const model of ["m", "&m x"]) {
    const braces = `- { name: a, agent: claude, model: ${model}, # c\nprompt: "}", interval: 1h }\n`;
    lists.push([`braces, model ${model}`, braces], [`braces, model ${model}, scout below`, braces + OLD_SCOUT]);
  }
  for (const [open, closes] of UNCLOSED) {
    const scout = `${OLD_SCOUT}  ${open}\n`;
    const user = `- name: b\n  agent: claude\n  ${closes}\n  interval: 1h\n`;
    const label = `scout with ${JSON.stringify(open)}`;
    lists.push([label, scout + user], [`${label}, below`, user + scout], [`${label}, between`, user.replace("name: b", "name: a") + scout + user]);
  }
  const files = lists.flatMap(([label, list]) =>
    Object.entries(PLACES).map(([place, build]) => ({ label: `${place} | ${label}`, content: build(list) })),
  );
  for (const line of SETTING_LINES) {
    files.push({ label: line, content: `heartbeat:\n  enabled: true\n  ${line}\ntasks:\n${AGENT_TASK}` });
    files.push({ label: `${line}, alone`, content: `heartbeat:\n  ${line}\ntasks:\n${AGENT_TASK}` });
  }
  const text = `# H \u0007\n\nheartbeat:\n  enabled: true\ntasks:\n${AGENT_TASK}`;
  files.push({ label: "control character in the text", content: text });
  files.push({ label: "control character in the list", content: text.replace("prompt: p", "prompt: p\u0007") });
  return files.flatMap(({ label, content }) => [
    { label: `${label} | lf`, content },
    { label: `${label} | crlf`, content: content.replace(/\n/g, "\r\n") },
  ]);
}

/** RealTimeX also reads a block that is indented as a whole, but only that one. */
function generateIndentedFiles(): string[] {
  const models = ["m", "&a m", "2026-12-23", "!!str m", "0x10", "1e3", "{{X}}"];
  const texts = ["", "# H\n\n", "# H\n\n## Mission\n\nDo it.\n\n", "\uFEFF"];
  const switches = ["", "heartbeat:\n  enabled: true\n", "heartbeat:\n  enabled: false\n"];
  const ends = ["", "\n## Notes\n\nText.\n", "\n## N\n\ntasks:\n- name: c\n  agent: claude\n  prompt: p\n", `\n## N\n\ntasks:\n${OLD_SCOUT}`];
  return models.flatMap((model) =>
    ["", "- name: a2\n  agent: claude\n  prompt: p\n", OLD_SCOUT].flatMap((more) =>
      switches.flatMap((mapping) =>
        [" ", "  ", "    "].flatMap((pad) => {
          const item = `- name: a\n  agent: claude\n  model: ${model}\n  prompt: p\n`;
          const block = `${mapping}tasks:\n${item}${more}`.replace(/^(?=.)/gm, pad);
          return texts.flatMap((text) =>
            ends.flatMap((end) => {
              const content = text + block + end;
              return [content, content.replace(/\n/g, "\r\n")];
            }),
          );
        }),
      ),
    ),
  );
}

/** Forms of a prompt: the first is plain, the last a mistake, and only the exact reader knows those between. */
const PROMPT_FORMS = [
  "p", "&p do", '"caf\\xe9"', "{{X}}", "p\n  model: 2026-12-23", "p\n  ? model\n  : m", "p\n  skills: [ name: a ]", "Check this: x",
];
/** An id in every way it can be written; `NAME` is the scout's name, another text or part of one. */
const ID_FORMS = [
  "", "id: NAME", "id: NAME # c", "id: 'NAME'", 'id: "NAME"', "id: &i NAME", "id: !!str NAME", "id: !<tag:yaml.org,2002:str> NAME",
  "id:\n    NAME", "id: # c\n    NAME", 'id: "\n    NAME"', "id: >-\n    NAME", "id: |\n    NAME", "id: &i\n    NAME", "id: [NAME]", "id:\n  - NAME", '"id": NAME', "'id' : NAME",
  "&k id: NAME", "!!str id: NAME", "? id\n  : NAME", '? "id"\n  : NAME', '"\\x69d": NAME', 'id: "\\x73nowball-seed-scout"',
  'id: "snowball-\\\n    seed-scout"', "id: *n", "<<: *m", "<<: [*o, *m]", "<<: { id: NAME }", "cwd: NAME", "model: |\n    id: NAME", "id: my NAME",
];
const ID_PLACES: Record<string, (list: string) => string> = {
  loose: (list) => `# H\n\ntasks:\n${list}`,
  "loose, on": (list) => `heartbeat:\n  enabled: true\ntasks:\n${list}\n## Notes\n\nText.\n`,
  "front matter": (list) => `---\ntasks:\n${list}---\n\n# H\n`,
  "mark, front matter, on": (list) => `\uFEFF---\nheartbeat:\n  enabled: true\ntasks:\n${list}---\n`,
  "front matter, tasks in the text": (list) => `---\nheartbeat:\n  enabled: true\n---\n\ntasks:\n${list}`,
  "tasks indented": (list) => `tasks:\n${list.replace(/^(?=.)/gm, "  ")}`,
};

/**
 * Every form of an id, with the scout's name in it or another, beside every form of a prompt.
 * The twin has no scout and no mistake, so RealTimeX can say which ids it holds.
 */
function generateIdFiles(): Array<{ content: string; twin: string }> {
  const base = `- name: a\n  prompt: Run ${SCOUT.name}\n  cwd: &n NAME\n  runtime-option-values: &m\n    id: NAME\n  runtime-options: &o { cwd: y }\n`;
  return Object.values(ID_PLACES).flatMap((build) =>
    ID_FORMS.flatMap((id) =>
      [SCOUT.name, `${SCOUT.name}-2`].flatMap((name) =>
        ["", "# c\n"].flatMap((comment) =>
          [["", ""], [OLD_SCOUT, ""], ["", OLD_SCOUT]].flatMap(([above, below]) =>
            PROMPT_FORMS.flatMap((prompt) => {
              const file = (text: string, before = above, after = below) => {
                const item = `- name: x\n  ${id}${id && "\n  "}prompt: ${text}\n  interval: 1h\n`;
                const list = before + base + comment + item + after;
                return build(list.replaceAll("NAME", name));
              };
              const [content, twin] = [file(prompt), file(PROMPT_FORMS[0], "", "")];
              return [
                { content, twin },
                { content: content.replace(/\n/g, "\r\n"), twin },
              ];
            }),
          ),
        ),
      ),
    ),
  );
}

/** Lists, keys and settings in forms Signals can't read, or can't edit without breaking something. */
function generateOddFiles(): string[] {
  const user = "- name: b\n  agent: claude\n  prompt: p\n";
  const lists = [
    user,
    `${user}  model: &a m\n`,
    "- name: b\n  model: 2026-12-23\n  prompt: |+\n    keep\n\n\n",
    `${user}  model: 2026-12-23\n${OLD_SCOUT}`,
    `${OLD_SCOUT}  cwd: &c x\n${user}  cwd: *c\n`,
    `${OLD_SCOUT}  cwd: &c x\n${user}`,
    `- &s\n${OLD_SCOUT.replace("-", " ")}${user}  <<: *s\n`,
    `${user}- { name: ${SCOUT.name}, prompt: p }\n`,
    ...["&n NAME", "!!str NAME", ">-\n    NAME", '"snowball\\x2dseed-scout"', "[NAME]"].map(
      (name) => user + OLD_SCOUT.replace(SCOUT.name, name.replace("NAME", SCOUT.name)),
    ),
    `- &m\n  <<: *m\n  name: b\n  prompt: p\n`,
    `- &m { name: b, prompt: p, # c\n    cwd: &c x }\n- { <<: *m, name: d }\n`,
  ];
  const keys = ["tasks:", "tasks: # c", "tasks: &l", "tasks: !!seq", '"tasks":', "'tasks' :", "? tasks\n:", "&t tasks:", "!!str tasks:"];
  const settings = [
    "",
    "main-task: x\n",
    "heartbeat: &h\n  enabled: true\n",
    "heartbeat:\n  enabled: false\n  every: &e 30m\n",
    'heartbeat:\n  enabled: true\n  custom-instructions: "a\ntasks:\nb"\n',
    'main-task: x\n"heartbeat":\n  enabled: false\n',
    `heartbeat:\n  enabled: true\n  custom-instructions: &i ${SCOUT.name}\n`,
  ];
  const places: Array<(setting: string, block: string) => string> = [
    (setting, block) => `# H\n\n${setting}${block}`,
    (setting, block) => `${setting}${block}\n## Notes\n\nText.\n`,
    (setting, block) => `---\n${setting}${block}---\n\n# H\n`,
    (setting, block) => `---\n${setting || "{}\n"}---\n\n${block}`,
  ];
  return places.flatMap((build) =>
    settings.flatMap((setting) =>
      keys.flatMap((key) =>
        lists.flatMap((list) => {
          const content = build(setting, `${key}\n${list}`);
          return [content, content.replace(/\n/g, "\r\n")];
        }),
      ),
    ),
  );
}

/** A heartbeat setting under its key in every form, with values that say off, on or nothing. */
const SETTING_KEYS = [
  "heartbeat:", '"heartbeat":', "'heartbeat' :", "&h heartbeat:", "!!str heartbeat:", '!!str "heartbeat":', "? heartbeat\n:",
  "Heartbeat:", '? "heartbeat"\n:', "? |-\n  heartbeat\n:", "? &h heartbeat\n:", '"heart\\x62eat":', '&h "heart\\x62eat":',
];
const SETTING_VALUES = [
  "\n  enabled: false\n", " { enabled: false }\n", ' { "enabled": false }\n', '\n  "enabled": false\n', "\n  enabled: &e false\n",
  "\n  enabled: !!bool false\n", " &m\n  enabled: false\n", "\n  <<: { enabled: false }\n", "\n  enabled: false\n  every: [30m]\n",
  "\n  enabled: false\n  timezone: [UTC]\n", '\n  enabled: true\n  active-hours: { start: "08:00", end: "18:00" }\n', "\n  every: 30m\n",
];
const indented = (text: string) => text.replace(/^(?=.)/gm, "  ");
const SETTING_PLACES: Array<(setting: string, list: string) => string> = [
  (setting, list) => `${setting}${list}`,
  (setting, list) => `${list}${setting}`,
  (setting, list) => `main-task: x\n${setting}${list}`,
  (setting, list) => `mainTask: x\n${list}${setting}`,
  (setting, list) => `# H\n\n${setting}\n## T\n\n${list}`,
  (setting, list) => `${list}\n## Later\n\n${setting}`,
  (setting, list) => `${indented(`main-task: x\n${setting}`)}\n## T\n\n${list}`,
  (setting, list) => `---\n${setting}${list}---\n`,
  (setting, list) => `---\nmain-task: x\n${setting}${list}---\n# H\n`,
  (setting, list) => `---\n${indented(`main-task: x\n${setting}${list}`)}---\n`,
  (setting, list) => `---\n${setting}---\n\n${list}`,
  (setting, list) => `---\n${list}---\n\n${setting}`,
  (setting, list) => `---\n# c\n---\n\n${setting}${list}`,
];

function generateSettingFiles(): Array<{ content: string; saysOff: boolean }> {
  const list = "tasks:\n- name: b\n  prompt: p\n  interval: 1h\n";
  return SETTING_PLACES.flatMap((build) =>
    SETTING_KEYS.flatMap((key) =>
      SETTING_VALUES.flatMap((value) =>
        [list, `${list}  skills: [ name: a ]\n`, ""].flatMap((tasks) => {
          const content = build(key + value, tasks);
          const saysOff = value.includes("false");
          return [
            { content, saysOff },
            { content: content.replace(/\n/g, "\r\n"), saysOff },
          ];
        }),
      ),
    ),
  );
}

/** What js-yaml makes of each text in RealTimeX: a description, or the line at which it rejects the text. */
function readYamlWithRealtimeX(repo: string, dir: string, texts: string[]): Array<string | number> {
  const script = `
    const fs = require("fs");
    const yaml = require("module").createRequire(process.cwd() + "/${DESIRED_STATE_REL}")("js-yaml");
    const describe = (value) => {
      if (typeof value === "string") return JSON.stringify(value);
      if (value instanceof Date) return "date " + value.getTime();
      if (Array.isArray(value)) return "[" + value.map((one) => describe(one) + ",").join("") + "]";
      if (value !== null && typeof value === "object") {
        return "{" + Object.keys(value).map((key) => JSON.stringify(key) + ":" + describe(value[key]) + ",").join("") + "}";
      }
      return Object.is(value, -0) ? "-0" : String(value);
    };
    const out = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).map((text) => {
      let value;
      try {
        value = yaml.load(text, { json: false });
      } catch (error) {
        return error.mark ? error.mark.line : Number.MAX_SAFE_INTEGER;
      }
      try {
        return describe(value ?? null);
      } catch {
        return "endless";
      }
    });
    fs.writeFileSync(process.argv[2], JSON.stringify(out));
  `;
  const input = join(dir, "yaml-in.json");
  const output = join(dir, "yaml-out.json");
  writeFileSync(input, JSON.stringify(texts));
  const result = spawnSync("node", ["-e", script, input, output], { cwd: repo, encoding: "utf8", timeout: 3 * 60_000 });
  if (result.status !== 0) throw new Error(`js-yaml failed: ${result.stderr || result.stdout}`);
  return JSON.parse(readFileSync(output, "utf8")) as Array<string | number>;
}

/** Vitest reports an error when a test leaves it no turn for a minute. */
const giveVitestATurn = () => new Promise((resolve) => setTimeout(resolve, 20));

describe.skipIf(!usable || misconfigured)("HEARTBEAT.md tasks contract", () => {
  it("reads every YAML text as RealTimeX does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-yaml-"));
    try {
      const seen = { same: 0, rejected: 0, above: 0, leftOut: 0, endless: 0 };
      const failures: string[] = [];
      for (let part = 0; part < 10; part += 1) {
        await giveVitestATurn();
        const texts = generateYamlTexts(20_000, 330 + part);
        const theirs = readYamlWithRealtimeX(appRepo as string, dir, texts);
        texts.forEach((text, index) => {
          let mine: string | number | null = null;
          let isUnknown = false;
          try {
            mine = describeYaml(readYaml(text));
          } catch (error) {
            isUnknown = error instanceof YamlUnknown;
            if (error instanceof YamlRejected) mine = error.line;
          }
          const their = theirs[index];
          if (their === "endless") seen.endless += 1;
          else if (typeof their === "number" && typeof mine === "number") {
            seen.rejected += 1;
            // The user is told that the mistake is at or above that line.
            if (mine > their) failures.push(`${JSON.stringify(text)}: Signals names line ${mine}, RealTimeX ${their}`);
            if (mine < their) seen.above += 1;
          }
          else if (mine === their) seen.same += 1;
          // The forms that are left out on purpose. Signals then refuses to edit the file.
          else if (isUnknown && /%|!!binary|__proto__/.test(text)) seen.leftOut += 1;
          else failures.push(`${JSON.stringify(text)}: Signals ${mine}, RealTimeX ${their}`);
        });
      }
      expect(failures.length, `${JSON.stringify(seen)}\n${failures.slice(0, 5).join("\n")}`).toBe(0);
      expect(seen.same).toBeGreaterThan(20_000);
      expect(seen.rejected).toBeGreaterThan(5_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("is never worse for a file that RealTimeX accepts, whatever rare forms stand in it together", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-rare-"));
    try {
      const all = generateRareFiles(SCOUT.name, 330);
      const readings = readWithRealtimeX(appRepo as string, dir, all);
      const files = all.filter((_content, index) => readings[index].status !== "invalid");
      const before = readings.filter((view) => view.status !== "invalid");
      const paused = { ...SCOUT, interval: "disabled" };
      const actions: Record<string, (content: string) => { content: string; state?: string }> = {
        deploy: (content) => deployHeartbeatShellTask(content, SCOUT, "Asia/Ho_Chi_Minh"),
        pause: (content) => ({ content: upsertHeartbeatShellTask(content, paused) }),
        remove: (content) => ({ content: retireHeartbeatShellTask(content, paused) }),
      };
      const isScout = (task: string) => JSON.parse(task).name === SCOUT.name;
      const others = (view: RuntimeView) => JSON.stringify(view.full.filter((task) => !isScout(task)));
      const seen = { refused: 0, written: 0 };
      const failures: string[] = [];
      all.forEach((content, index) => {
        const reason = disagreement(content, readings[index]);
        if (reason && !/__proto__/.test(content)) failures.push(`${reason}: ${JSON.stringify(content)}`);
      });
      for (const [action, run] of Object.entries(actions)) {
        await giveVitestATurn();
        const edits = files.map((content) => {
          try {
            return run(content);
          } catch (error) {
            // Anything but a refusal is a fault of its own.
            if (!(error instanceof Error && error.message.includes("HEARTBEAT.md"))) throw error;
            return null;
          }
        });
        await giveVitestATurn();
        const after = readWithRealtimeX(appRepo as string, dir, edits.map((edit, index) => edit?.content ?? files[index]));
        files.forEach((content, index) => {
          const edit = edits[index];
          const [was, is] = [before[index], after[index]];
          seen[edit ? "written" : "refused"] += 1;
          if (!edit) return;
          const fail = (reason: string) => failures.push(`${action} ${reason}: ${JSON.stringify(content)}`);
          if (is.status === "invalid") return fail("makes RealTimeX reject the file");
          if (others(is) !== others(was)) fail("changes another task");
          const harm = harmDone(was, is);
          if (harm) fail(harm);
          if (is.full.filter(isScout).length > 1) fail("leaves two scouts");
          if (action === "deploy" && edit.state !== "no_task" && !is.full.some(isScout)) {
            fail("doesn't say that RealTimeX finds no scout");
          }
          if (action !== "deploy" && is.scheduled.includes(SCOUT.name)) fail("leaves a scout that still runs");
          if (edit.state === "switched_on" ? was.isSet || !is.enabled : is.settings !== was.settings) fail("changes the setting");
          if (["on", "switched_on"].includes(edit.state ?? "") && !(is.enabled && is.scheduled.includes(SCOUT.name))) {
            fail("says on for a scout that doesn't run");
          }
        });
      }
      expect(failures.length, `${JSON.stringify(seen)}\n${failures.slice(0, 5).join("\n")}`).toBe(0);
      expect(all).toHaveLength(ENTRY_FORMS.length * RARE_LINES.length * 3 * 2);
      expect(files.length).toBeGreaterThan(all.length / 3);
      expect(seen.written).toBeGreaterThan(files.length);
      expect(seen.refused).toBeGreaterThan(files.length / 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("writes no file that RealTimeX rejects, and says on which line a mistake is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-mistakes-"));
    try {
      const plain = generateTaskFiles().map(({ content }) => content).filter((_content, index) => index % 2 === 0);
      const whole = [...plain, ...generateRareFiles(SCOUT.name, 331).filter((_content, index) => index % 4 === 0)];
      const mistakes = [
        { right: "prompt: zq zq", wrong: "prompt: zq: zq", below: 1, says: "at or above line" },
        { right: "prompt: zq zq", wrong: "prompt zq zq", below: 1, says: "at or above line" },
        { right: "  model: zq", wrong: " model: zq", below: 2, says: "at or above line" },
        { right: "model: zq", wrong: "color: zq", below: 2, says: "on line" },
        { right: "model: zq", wrong: "timeout: zq\n  default: zq", below: 3, says: "on line" },
        // It closes at the next quote, so the message has to name the line where it opens.
        { right: "model: zq", wrong: 'model: "zq', below: 2, says: "at or above line", isQuote: true },
      ];
      const files = whole.flatMap((content, index) => {
        const at = content.search(/^- /m);
        const mistake = mistakes[index % mistakes.length];
        const eol = content.includes("\r\n") ? "\r\n" : "\n";
        const item = ["- name: zz", "  prompt: zq zq", "  model: zq", ""].join(eol);
        // Signals can't tell anything about `__proto__`, and says that instead.
        if (at < 0 || /zq|__proto__/.test(content)) return [];
        const right = content.slice(0, at) + item + content.slice(at);
        const line = content.slice(0, at).split("\n").length + mistake.below;
        const spoiled = right.replace(mistake.right, () => mistake.wrong.replace("\n", eol));
        return [{ right, spoiled, line, mistake }];
      });
      const views = readWithRealtimeX(appRepo as string, dir, files.map((file) => file.right));
      // A comment right below `tasks:` hides the list, and then the mistake is none.
      const spoiled = readWithRealtimeX(appRepo as string, dir, files.map((file) => file.spoiled));
      const paused = { ...SCOUT, interval: "disabled" };
      const actions: Record<string, (content: string) => string> = {
        deploy: (content) => deployHeartbeatShellTask(content, SCOUT, "Asia/Ho_Chi_Minh").content,
        pause: (content) => upsertHeartbeatShellTask(content, paused),
        remove: (content) => retireHeartbeatShellTask(content, paused),
      };
      const seen = { refused: 0, wrongLine: 0 };
      const failures: string[] = [];
      for (const [action, run] of Object.entries(actions)) {
        await giveVitestATurn();
        files.forEach((file, index) => {
          if (views[index].status === "invalid" || spoiled[index].status !== "invalid") return;
          let message = "";
          try {
            // Nothing is there to remove, so nothing is written.
            if (run(file.spoiled) === file.spoiled && action === "remove") return;
          } catch (error) {
            message = String(error);
          }
          seen.refused += 1;
          const { mistake, line } = file;
          if (message.includes(`There is a mistake ${mistake.says} ${line}: `)) return;
          if (mistake.isQuote && message.includes(` Look at line ${line} first: a quote opens there`)) return;
          seen.wrongLine += 1;
          failures.push(`${action}, mistake on line ${line}, ${message || "written"}: ${JSON.stringify(file.spoiled)}`);
        });
      }
      expect(failures.length, `${JSON.stringify(seen)}\n${failures.slice(0, 5).join("\n")}`).toBe(0);
      expect(seen.refused).toBeGreaterThan(5_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("takes every value of every field as RealTimeX does", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-fields-"));
    try {
      const values = [
        "", "~", '""', '" "', "0", "-1", "1", "4.5", ".nan", "true", "false", "yes", "x", "shell", " Shell", "agent", "disabled", "DISABLED",
        "[]", "[x]", "[~]", "[[x]]", "[a, b]", "{}", "{ a: b }", "{ pluginId: x }", "{ pluginId: ' ' }", "{ pluginId: 1 }", "{ start: 08:00 }",
        "2026-12-23", "30m", "1D2h", "0m", "[30m]", "h", "1h 2m", "08:00", "24:00", "[24:00]", "8:00", "UTC", "[UTC]", "gmt", "UTC+3", "utc-14:00",
        "Asia/Ho_Chi_Minh", "asia/tokyo", "Mars/Base", "+02:00", "local", "0 8 * * *", "@daily", "durable", "ephemeral", "[durable]",
      ];
      const taskFields =
        "id name default interval cron executor command cwd timeout agent agent-type agent-provider provider model runtime-options " +
        "runtime-option-values preferred-skills skills prompt thread-id thread-slug use-provided-thread-slug direct-prompt resume-session " +
        "auto-close-terminal-on-stop owner prompt-artifact-category prompt-artifact-retention unknown constructor autoPilot auto-pilot";
      const settingFields =
        "enabled every check-interval timezone active-hours llm-provider llm-model auto-pilot auto-pilot-enabled resume-session " +
        "auto-close-terminal-on-stop custom-instructions executor shell unknown start";
      const others: Record<string, string> = { name: "prompt: p\n  executor: agent", prompt: "name: a", command: "name: a\n  executor: shell", executor: "name: a\n  command: c\n  prompt: p" };
      const files = values.flatMap((value) => [
        ...taskFields.split(" ").map((field) => `tasks:\n- ${others[field] ?? "name: a\n  prompt: p"}\n  ${field}: ${value}\n`),
        ...settingFields.split(" ").map((field) => `heartbeat:\n  ${field}: ${value}\n`),
        ...["start", "end", "other"].map((field) => `heartbeat:\n  active-hours:\n    ${field}: ${value}\n`),
        ...["heartbeat", "main-task", "tasks", "Tasks"].map((field) => `main-task: x\n${field === "main-task" ? "tasks" : field}: ${value}\n`),
        `---\n${value}\n---\n`,
        `---\n{}\n---\n\ntasks: ${value}\n`,
        `tasks:\n- ${value}\n`,
      ]);
      for (const form of Object.values(RARE_FORMS)) files.push(/^-/.test(form) ? `tasks:\n${form}` : form);
      const views = readWithRealtimeX(appRepo as string, dir, files);
      const failures = files.flatMap((content, index) => {
        const reason = disagreement(content, views[index]);
        return reason ? [`${reason}: ${JSON.stringify(content)}`] : [];
      });
      expect(failures.length, failures.slice(0, 20).join("\n")).toBe(0);
      const accepted = views.filter((view) => view.status !== "invalid").length;
      expect(accepted).toBeGreaterThan(500);
      expect(files.length - accepted).toBeGreaterThan(500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("takes the same texts for a cron expression", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-cron-"));
    try {
      const texts = generateCronTexts(60_000, 330);
      const script = `
        const fs = require("fs");
        const { isCronExpression } = require("./${PARSER_REL}");
        fs.writeFileSync(process.argv[2], JSON.stringify(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).map(isCronExpression)));
      `;
      const [input, output] = [join(dir, "in.json"), join(dir, "out.json")];
      writeFileSync(input, JSON.stringify(texts));
      const result = spawnSync("node", ["-e", script, input, output], { cwd: appRepo as string, encoding: "utf8", timeout: 3 * 60_000 });
      expect(result.status, result.stderr).toBe(0);
      const theirs = JSON.parse(readFileSync(output, "utf8")) as boolean[];
      const wrong = texts.filter((text, index) => isCronExpression(text) !== theirs[index]);
      expect(wrong.length, JSON.stringify(wrong.slice(0, 20))).toBe(0);
      expect(theirs.filter(Boolean).length).toBeGreaterThan(5_000);
      expect(theirs.filter((one) => !one).length).toBeGreaterThan(5_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("leaves a heartbeat setting as it is, in whatever form its key is written", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-setting-"));
    try {
      const files = generateSettingFiles();
      const edits = files.map(({ content }) => {
        try {
          return deployHeartbeatShellTask(content, SCOUT, "Asia/Ho_Chi_Minh");
        } catch {
          return null;
        }
      });
      const before = readWithRealtimeX(appRepo as string, dir, files.map((file) => file.content));
      const after = readWithRealtimeX(appRepo as string, dir, edits.map((edit, index) => edit?.content ?? files[index].content));
      const seen = { set: 0, hidden: 0, rejected: 0, older: 0 };
      const failures: string[] = [];
      files.forEach(({ content, saysOff }, index) => {
        const state = edits[index]?.state;
        const was = before[index];
        seen[was.status === "invalid" ? "rejected" : was.isSet ? "set" : "hidden"] += 1;
        if (!was.isSet && was.older !== "null") seen.older += 1;
        const fail = (reason: string) => failures.push(`${reason}: ${JSON.stringify(content)}`);
        if (was.isSet && after[index].settings !== was.settings) fail("changed the setting");
        if (after[index].older !== was.older) fail("changed what the older reader takes");
        if (state === "switched_on") fail("added a switch");
        if (saysOff && after[index].enabled) fail("switched it on");
        if (state === "on" && !after[index].enabled) fail("says on");
      });
      expect(failures.length, `${JSON.stringify(seen)}\n${failures.slice(0, 5).join("\n")}`).toBe(0);
      expect(files).toHaveLength(13 * 13 * 12 * 3 * 2);
      for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("breaks no file that RealTimeX reads, whether Signals can read it or not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-odd-"));
    try {
      const all = generateOddFiles();
      const readings = readWithRealtimeX(appRepo as string, dir, all);
      const files = all.filter((_content, index) => readings[index].status !== "invalid");
      const before = readings.filter((view) => view.status !== "invalid");
      const paused = { ...SCOUT, interval: "disabled" };
      const actions: Record<string, (content: string) => { content: string; state?: string }> = {
        deploy: (content) => deployHeartbeatShellTask(content, SCOUT, "Asia/Ho_Chi_Minh"),
        pause: (content) => ({ content: upsertHeartbeatShellTask(content, paused) }),
        remove: (content) => ({ content: retireHeartbeatShellTask(content, paused) }),
      };
      const others = (view: RuntimeView) =>
        JSON.stringify(view.full.filter((task) => JSON.parse(task).name !== SCOUT.name));
      const seen = { refused: 0, written: 0 };
      const failures: string[] = [];
      for (const [action, run] of Object.entries(actions)) {
        await giveVitestATurn();
        const edits = files.map((content) => {
          try {
            return run(content);
          } catch {
            return null;
          }
        });
        const after = readWithRealtimeX(appRepo as string, dir, edits.map((edit, index) => edit?.content ?? files[index]));
        files.forEach((content, index) => {
          const edit = edits[index];
          seen[edit ? "written" : "refused"] += 1;
          const isBroken =
            after[index].status === "invalid" ||
            others(after[index]) !== others(before[index]) ||
            ((before[index].isSet || edit?.state !== "switched_on") &&
              after[index].settings !== before[index].settings);
          if (isBroken) failures.push(`${action}: ${JSON.stringify(content)}`);
          const harm = harmDone(before[index], after[index]);
          if (harm) failures.push(`${action} ${harm}: ${JSON.stringify(content)}`);
        });
      }
      expect(failures.length, `${JSON.stringify(seen)}\n${failures.slice(0, 5).join("\n")}`).toBe(0);
      expect(all).toHaveLength(4 * 7 * 9 * 15 * 2);
      expect(seen.refused).toBeGreaterThan(0);
      expect(seen.written).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("breaks no file and stops no task when another task has the scout's name as its id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-ids-"));
    try {
      const files = generateIdFiles();
      const paused = { ...SCOUT, interval: "disabled" };
      const actions: Record<string, (content: string) => string> = {
        deploy: (content) => deployHeartbeatShellTask(content, SCOUT, "Asia/Ho_Chi_Minh").content,
        pause: (content) => upsertHeartbeatShellTask(content, paused),
        remove: (content) => retireHeartbeatShellTask(content, paused),
      };
      const before = readWithRealtimeX(appRepo as string, dir, files.map((file) => file.content));
      const twins = readWithRealtimeX(appRepo as string, dir, files.map((file) => file.twin));
      const others = (view: RuntimeView) =>
        JSON.stringify(view.full.filter((task) => JSON.parse(task).name !== SCOUT.name));
      const isTaken = (view: RuntimeView) =>
        view.full.map((task) => JSON.parse(task)).some((task) => task.name !== SCOUT.name && task.id === SCOUT.name);
      const seen = { refused: 0, written: 0, rejected: 0 };
      const failures: string[] = [];
      files.forEach(({ content }, index) => {
        if (twins[index].status === "invalid") failures.push(`RealTimeX rejects the plain form: ${JSON.stringify(content)}`);
        if (before[index].status === "invalid") seen.rejected += 1;
        const reason = disagreement(content, before[index]);
        if (reason) failures.push(`${reason}: ${JSON.stringify(content)}`);
      });
      for (const [action, run] of Object.entries(actions)) {
        await giveVitestATurn();
        const edits = files.map(({ content }) => {
          try {
            return run(content);
          } catch {
            return null;
          }
        });
        const after = readWithRealtimeX(appRepo as string, dir, edits.map((edit, index) => edit ?? files[index].content));
        files.forEach(({ content }, index) => {
          const isRefused = edits[index] === null;
          seen[isRefused ? "refused" : "written"] += 1;
          if (isRefused !== (isTaken(twins[index]) || before[index].status === "invalid")) {
            failures.push(`${action}, ${isRefused ? "refused" : "written"}: ${JSON.stringify(content)}`);
          }
          if (before[index].status === "invalid" || isRefused) return;
          if (after[index].status === "invalid" || others(after[index]) !== others(before[index])) {
            failures.push(`${action} broke it: ${JSON.stringify(content)}`);
          }
          const harm = harmDone(before[index], after[index]);
          if (harm) failures.push(`${action} ${harm}: ${JSON.stringify(content)}`);
        });
      }
      expect(failures.length, `${JSON.stringify(seen)}\n${failures.slice(0, 5).join("\n")}`).toBe(0);
      expect(files).toHaveLength(6 * 32 * 2 * 2 * 3 * 8 * 2);
      for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("stops no task in a block that is indented as a whole", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-indented-"));
    try {
      const files = generateIndentedFiles();
      const paused = { ...SCOUT, interval: "disabled" };
      const actions: Record<string, (content: string) => string> = {
        deploy: (content) => deployHeartbeatShellTask(content, SCOUT, "Asia/Ho_Chi_Minh").content,
        pause: (content) => upsertHeartbeatShellTask(content, paused),
        remove: (content) => retireHeartbeatShellTask(content, paused),
      };
      const before = readWithRealtimeX(appRepo as string, dir, files);
      const failures: string[] = [];
      for (const [action, run] of Object.entries(actions)) {
        const edits = files.map((content) => {
          try {
            return run(content);
          } catch {
            return null;
          }
        });
        const after = readWithRealtimeX(appRepo as string, dir, edits.map((edit, index) => edit ?? files[index]));
        files.forEach((content, index) => {
          const harm = harmDone(before[index], after[index]);
          if (harm) failures.push(`${action} ${harm}: ${JSON.stringify(content)}`);
          const users = before[index].full.filter((task) => JSON.parse(task).name !== SCOUT.name);
          const isKept = users.length > 0 && users.every((task) => after[index].full.includes(task));
          // The scout in the block goes on running, so only a refusal is a true answer.
          const isRefused = action === "deploy" || before[index].tasks.includes(SCOUT.name) || (action === "pause" && !content.includes(SCOUT.name));
          if (!isKept || isRefused !== (edits[index] === null)) {
            failures.push(`${action}, ${edits[index] === null ? "refused" : "written"}: ${JSON.stringify(content)}`);
          }
        });
      }
      expect(failures.length, failures.slice(0, 20).join("\n")).toBe(0);
      expect(files).toHaveLength(7 * 3 * 3 * 3 * 4 * 4 * 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("knows where RealTimeX's two readers differ in front matter", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-readers-"));
    try {
      const task = (name: string, lines: string) => `- name: ${name}\n${lines}  prompt: p\n  interval: 1h\n`;
      const HANDLES = ["", "  agent: @claude\n", '  agent: "@claude"\n', "  skills:\n    - x\n"];
      const LINES = ["", "# c\n", "  # c\n", "#\n", "---- x\n", "--- # c\n", "  ---\n"];
      const TEXTS = ["", "  cwd: |\n    a\n    ---\n    b\n", '  cwd: "a\n---- b"\n'];
      const TOPS = ["", "heartbeat:\n  enabled: true\n", "main-task: x\n", "# c\n"];
      const files: string[] = [];
      for (const top of TOPS) {
        // The last two have a comment that cuts the task before its prompt.
        for (const first of [...HANDLES, "# c\n", "  agent: claude\n# c\n"]) {
          for (const second of HANDLES) {
            for (const text of TEXTS) {
              for (const line of LINES) {
                for (const end of ["---\n", " ---\n", "---  \n"]) {
                  const file = `---\n${top}tasks:\n${top.startsWith("#") ? line : ""}${task("a", first)}${line}${task("b", second + text)}${end}\n# H\n\n---\n`;
                  files.push(file, file.replace(/\n/g, "\r\n"));
                }
              }
            }
          }
        }
      }
      const paused = { ...SCOUT, interval: "disabled" };
      const actions: Record<string, (content: string) => string> = {
        deploy: (content) => deployHeartbeatShellTask(content, SCOUT, "UTC").content,
        pause: (content) => upsertHeartbeatShellTask(content, paused),
        remove: (content) => retireHeartbeatShellTask(content, paused),
      };
      const before = readWithRealtimeX(appRepo as string, dir, files);
      const seen = { twoWays: 0, unlisted: 0, written: 0 };
      const failures: string[] = [];
      const compare = (content: string, view: RuntimeView, label: string) => {
        const reading = readHeartbeat(content)?.reading;
        if (view.status === "invalid" || !reading || findDoubtfulClose(content) !== null) return;
        if (view.listed.length < reading.tasks.length) seen.unlisted += 1;
        const reason = scheduleDisagreement(content, view);
        if (reason) failures.push(`${label}: ${reason}: ${JSON.stringify(content)}`);
      };
      files.forEach((content, index) => compare(content, before[index], "before"));
      for (const [action, run] of Object.entries(actions)) {
        const edits = files.map((content) => {
          try {
            return run(content);
          } catch {
            return null;
          }
        });
        const after = readWithRealtimeX(appRepo as string, dir, edits.map((edit, index) => edit ?? files[index]));
        edits.forEach((edit, index) => {
          const [was, is] = [before[index], after[index]];
          if (was.status === "invalid") return;
          const isTwoWays = findDoubtfulClose(files[index]) !== null;
          if (isTwoWays) seen.twoWays += 1;
          if (isTwoWays !== (edit === null)) failures.push(`${action} ${edit === null ? "refused" : "written"}: ${JSON.stringify(files[index])}`);
          if (edit === null) return;
          seen.written += 1;
          compare(edit, is, action);
          const harm = harmDone(was, is);
          if (harm) failures.push(`${action} ${harm}: ${JSON.stringify(files[index])}`);
          if (!is.listed.includes(SCOUT.name)) failures.push(`${action}, scout not found: ${JSON.stringify(files[index])}`);
        });
      }
      expect(failures.length, failures.slice(0, 20).join("\n")).toBe(0);
      for (const count of Object.values(seen)) expect(count).toBeGreaterThan(100);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("leaves the scheduler every field of the other tasks below a `main-task:` line", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-main-task-"));
    try {
      const MAINS = ["main-task: x\n", "main-task:\n  prompt: hi\n", "mainTask: x\n", "main-task: x\n\n# c\n\n"];
      const FIELDS = ["", "  skills:\n    - mail\n", "  skills: [mail]\n", "  runtime-options:\n    effort: high\n", "  agent: @x\n"];
      const HEADS = ["- name: a\n  prompt: Hi\n", '- name: a\n  prompt: "One\n    two"\n', "- prompt: Hi\n  name: a\n", "- id: q\n  name: a\n  prompt: |\n    One\n\n    two\n"];
      const files = MAINS.flatMap((main) =>
        ["", "# Plan\n\nSome words.\n\n"].flatMap((above) =>
          HEADS.flatMap((head) =>
            FIELDS.flatMap((first) =>
              FIELDS.flatMap((second) =>
                ["", "\n## Notes\n\nText.\n"].flatMap((end) => {
                  const file = `${above}${main}tasks:\n${head}  interval: 1h\n${first}- name: b\n  prompt: p\n  cron: 0 8 * * *\n${second}${end}`;
                  return [file, file.replace(/\n/g, "\r\n")];
                }),
              ),
            ),
          ),
        ),
      );
      const paused = { ...SCOUT, interval: "disabled" };
      const deployed = files.map((content) => deployHeartbeatShellTask(content, SCOUT, "UTC").content);
      const before = readWithRealtimeX(appRepo as string, dir, files);
      const failures: string[] = [];
      let whole = 0;
      const check = (label: string, edits: string[], interval: string) => {
        const after = readWithRealtimeX(appRepo as string, dir, edits);
        files.forEach((content, index) => {
          const [was, is] = [before[index], after[index]];
          if (was.status === "invalid") return;
          if (is.status === "invalid") failures.push(`${label}, rejected: ${JSON.stringify(content)}`);
          const scout = is.listedFull.map((task) => JSON.parse(task)).find((task) => task.name === SCOUT.name);
          if (scout?.interval !== interval) failures.push(`${label}, scout ${scout?.interval}: ${JSON.stringify(content)}`);
          whole += was.listedFull.length;
          const harm = harmDone(was, is);
          if (harm) failures.push(`${label} ${harm}: ${JSON.stringify(content)}`);
        });
      };
      check("deploy", deployed, SCOUT.interval);
      check("pause", deployed.map((content) => upsertHeartbeatShellTask(content, paused)), "disabled");
      check("remove", deployed.map((content) => retireHeartbeatShellTask(content, paused)), "disabled");
      expect(failures.length, failures.slice(0, 20).join("\n")).toBe(0);
      expect(whole).toBeGreaterThan(1000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("keeps every other task whole for the scheduler, or writes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-whole-"));
    try {
      const MAINS = ["", "mainTask: x\n", "mainTask:\n  prompt: hi\n", "main-task: x\n"];
      const BETWEEN = ["", "\n## Tasks\n\n", "# mine\n"];
      const KEYS = ["tasks:\n", "tasks: # mine\n", "# mine\ntasks:\n"];
      const NAMED = "- name: a\n  prompt: Hi\n  interval: 1h\n";
      const OTHERS: Record<string, string> = {
        plain: NAMED,
        skills: `${NAMED}  skills:\n    - mail\n`,
        options: `${NAMED}  runtime-options:\n    effort: high\n`,
        "text in quotes": '- name: a\n  prompt: "One\n    two"\n  interval: 1h\n',
        "name not first": "- interval: 1h\n  name: a\n  prompt: Hi\n",
        "text in quotes, and skills": '- name: a\n  prompt: "One\n    two"\n  interval: 1h\n  skills:\n    - mail\n',
        "name not first, and skills": "- prompt: Hi\n  name: a\n  interval: 1h\n  skills:\n    - mail\n",
        "# and an agent without quotes": `${NAMED}  skills:\n    - mail\n# later\n- name: b\n  agent: @claude\n  prompt: p\n  cron: 0 8 * * *\n`,
      };
      const own = (more = "") => `- name: ${SCOUT.name}\n  executor: shell\n  command: bash old.sh\n  interval: 1h\n${more}`;
      const OWNS = ["", own(), own("  skills:\n    - mail\n")];
      const files: { content: string; isOrdinary: boolean }[] = [];
      for (const main of MAINS) {
        for (const between of BETWEEN) {
          for (const key of KEYS) {
            for (const [kind, others] of Object.entries(OTHERS)) {
              for (const mine of OWNS) {
                for (const list of [`${others}${mine}`, `${mine}${others}`]) {
                  const block = `${main}${between}${key}${list}`;
                  const isOrdinary = main === "" && kind === "plain";
                  for (const text of [`# Plan\n\n${block}`, `${block}\n## Notes\n\nText.\n`, `---\n${block}---\n\n# Plan\n`]) {
                    for (const mark of ["", "\uFEFF"]) {
                      files.push({ content: mark + text, isOrdinary }, { content: mark + text.replace(/\n/g, "\r\n"), isOrdinary });
                    }
                  }
                }
              }
            }
          }
        }
      }
      const paused = { ...SCOUT, interval: "disabled" };
      const failures: string[] = [];
      const seen = { switched: 0, withoutSwitch: 0, named: 0, refused: 0 };
      const before = readWithRealtimeX(appRepo as string, dir, files.map(({ content }) => content));
      for (const action of ["deploy", "pause", "remove"]) {
        const edits = files.map(({ content, isOrdinary }) => {
          try {
            if (action === "deploy") return deployHeartbeatShellTask(content, SCOUT, "UTC");
            const edit = action === "pause" ? upsertHeartbeatShellTask : retireHeartbeatShellTask;
            return { content: edit(content, paused) };
          } catch (error) {
            seen.refused += 1;
            if (isOrdinary) failures.push(`${action} refused: ${JSON.stringify(content)}`);
            if (!/the task "[ab]"/.test(String(error))) failures.push(`${action}, no task named (${String(error)}): ${JSON.stringify(content)}`);
            return null;
          }
        });
        const after = readWithRealtimeX(appRepo as string, dir, edits.map((edit, index) => edit?.content ?? files[index].content));
        edits.forEach((edit, index) => {
          const fail = (reason: string) => failures.push(`${action} ${reason}: ${JSON.stringify(files[index].content)}`);
          const [was, is] = [before[index], after[index]];
          if (!edit) return;
          if (is.status === "invalid") return fail("written, and RealTimeX rejects it");
          const harm = harmDone(was, is) ?? scheduleDisagreement(edit.content, is);
          if (harm) fail(harm);
          if (!("state" in edit)) return;
          if (edit.state !== "switched_on") {
            seen.withoutSwitch += 1;
            return;
          }
          seen.switched += 1;
          seen.named += edit.alsoSwitchedOn.length;
          if (edit.alsoSwitchedOn.join("\n") !== dueOthers(is).join("\n")) fail(`names ${edit.alsoSwitchedOn}, the scheduler runs ${dueOthers(is)}`);
          if (!is.listed.includes(SCOUT.name) || !is.enabled) fail("says on");
        });
      }
      expect(failures.length, failures.slice(0, 20).join("\n")).toBe(0);
      for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(20);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("takes no line and no task away, whatever stands around the scout's own entry", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-lines-"));
    try {
      const names = ["", " # from Signals", "   # mine"].flatMap((comment) => ["", '"', "'"].map((quote) => `${quote}${SCOUT.name}${quote}${comment}`));
      const own = (name: string, more = "") => `- name: ${name}\n  executor: shell\n  command: old.sh\n  interval: 2h\n${more}`;
      const OWNS = ["", ...names.map((name) => own(name)), own(SCOUT.name, "  skills:\n    - mail\n"), `- executor: shell\n  name: ${SCOUT.name} # x\n  command: old.sh\n  cron: 0 8 * * *\n`];
      const OTHERS = [
        "",
        "- name: a\n  prompt: p\n  interval: 24h\n",
        "- name: a # mine\n  prompt: p # c\n  interval: 24h # daily\n",
        '- name: a\n  prompt: "One\n    two"\n  interval: 24h\n',
      ];
      const ABOVE = ["", "# from Signals\n", "\n## Later\n\n"];
      const BELOW = [
        "",
        "\n## Notes\n\n  Goal: find leads\n  Tone: friendly\n",
        "\n## Rules\n\n    - never send mail\n    Owner: Anna\n",
        "# x\n  Goal: find leads\n",
        "\n  Goal: find leads\n",
        "\n## Backup\n\n  tasks:\n    - name: weekly\n      prompt: w\n      interval: 7d\n",
        "\n## Mine\n\ntasks:\n- name: b\n  prompt: q\n  interval: 6h\n",
      ];
      const lists: string[] = [];
      for (const key of ["tasks:\n", "tasks: # mine\n"]) {
        for (const mine of OWNS) for (const other of OTHERS) for (const above of ABOVE) lists.push(`${key}${other}${above}${mine}`, `${key}${above}${mine}${other}`);
      }
      const contents: string[] = [];
      for (const list of new Set([...lists, "tasks: []\n", "tasks: [] # none\n"])) {
        for (const below of BELOW) {
          for (const top of ["# H\n\n", "heartbeat:\n  enabled: true\n", "---\nheartbeat:\n  enabled: true\n---\n\n"]) contents.push(`${top}${list}${below}`);
        }
      }
      const files = contents.map((text, index) => (index % 3 === 0 ? text.replace(/\n/g, "\r\n") : text));
      const before = readWithRealtimeX(appRepo as string, dir, files);
      const paused = { ...SCOUT, interval: "disabled" };
      const failures: string[] = [];
      const seen = { written: 0, refused: 0, second: 0 };
      for (const action of ["deploy", "pause", "remove"]) {
        const edits = files.map((content) => {
          try {
            if (action === "deploy") return deployHeartbeatShellTask(content, SCOUT, "UTC").content;
            return (action === "pause" ? upsertHeartbeatShellTask : retireHeartbeatShellTask)(content, paused);
          } catch (error) {
            expect(String(error)).toContain("did not change HEARTBEAT.md");
            return null;
          }
        });
        const after = readWithRealtimeX(appRepo as string, dir, edits.map((edit, index) => edit ?? files[index]));
        edits.forEach((edit, index) => {
          const [was, is] = [before[index], after[index]];
          if (was.status === "invalid") return;
          seen[edit === null ? "refused" : "written"] += 1;
          if (edit === null) return;
          if (was.listed.includes("b") && !was.tasks.includes("b")) seen.second += 1;
          const line = lineTaken(files[index], edit);
          const harm = line === null ? harmDone(was, is) : `takes ${JSON.stringify(line)}`;
          if (is.status === "invalid" || harm) failures.push(`${action} ${harm ?? "written, and RealTimeX rejects it"}: ${JSON.stringify(files[index])}`);
          if (is.tasks.filter((name) => name === SCOUT.name).length > 1) failures.push(`${action} leaves two scouts: ${JSON.stringify(files[index])}`);
        });
      }
      expect(failures.length, failures.slice(0, 20).join("\n")).toBe(0);
      for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(20);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("changes no other task, and says on only for a file RealTimeX accepts", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-tasks-"));
    try {
      const files = generateTaskFiles();
      const edits = files.map(({ content }) => {
        try {
          return deployHeartbeatShellTask(content, SCOUT, "Asia/Ho_Chi_Minh");
        } catch {
          return null;
        }
      });
      const before = readWithRealtimeX(appRepo as string, dir, files.map((f) => f.content));
      const after = readWithRealtimeX(
        appRepo as string,
        dir,
        edits.map((edit, index) => edit?.content ?? files[index].content),
      );
      const failures: string[] = [];
      const seen = { accepted: 0, rejected: 0 };

      files.forEach(({ label, content }, index) => {
        const fail = (reason: string) => failures.push(`${label}: ${reason}`);
        const edit = edits[index];
        const was = before[index];
        const is = after[index];
        for (const [text, view] of [[content, was], [edit?.content ?? content, is]] as const) {
          const reason = disagreement(text, view);
          if (reason) fail(reason);
        }
        seen[was.status === "invalid" ? "rejected" : "accepted"] += 1;
        if (!edit) {
          // An open quote in the scout's entry can hide a task of the user in a list RealTimeX doesn't read.
          const isUnclear = was.tasks.length === 0 && / \| scout with /.test(label);
          if (was.status !== "invalid" && !isUnclear) fail("refused");
          return;
        }

        if (is.status === "invalid") fail("written, and RealTimeX rejects it");
        const harm = harmDone(was, is);
        if (was.status !== "invalid" && harm) fail(harm);
        const others = (view: RuntimeView) =>
          view.full.filter((task) => !["ex", SCOUT.name].includes(JSON.parse(task).name));
        if (was.status !== "invalid" && others(was).some((task) => !is.full.includes(task))) {
          fail(`a task changed; RealTimeX reads ${is.status}`);
        }
        const runs = is.status === "valid" && is.enabled === true && is.tasks.includes(SCOUT.name) && is.listed.includes(SCOUT.name);
        const opened = readHeartbeatSwitch(edit.content, SCOUT.name);
        if (opened === "on" && !runs) fail("says on when opened");
        const first = was.defaultTask;
        // Outside front matter a `#` line ends the list, and only above it RealTimeX finds the scout.
        const cut = /\ntasks:(?:\r?\n(?!## Notes).*)*\n#/.test(`\n${content.replace(/[\uFEFF\r]/g, "")}`);
        const inFrontMatter = /^\uFEFF?---\r?\n(?:heartbeat:\r?\n {2}enabled: true\r?\n)?tasks:/.test(content);
        if (first && first !== SCOUT.name && first !== is.defaultTask && (inFrontMatter || !cut)) {
          fail(`the default task was ${first} and is ${is.defaultTask}`);
        }
        if (["on", "switched_on"].includes(edit.state) !== runs) fail(`says ${edit.state}, runs: ${runs}`);
        if (deployHeartbeatShellTask(edit.content, SCOUT).content !== edit.content) {
          fail("a second deploy changes the file");
        }
        // The scout's own old lines are replaced, and take a blank line along when they move.
        const own = /^- name: snowball-seed-scout\r?\n(?: {2}[a-z].*\r?\n)+/gm;
        const rest = (text: string) =>
          text
            // The mark stays the first character, whatever comes to stand behind it.
            .replace(/^\uFEFF/, "")
            .replace(own, "")
            .split(/(?<=\n)/)
            .filter((line) => line.trim() !== "")
            .join("");
        const lost = lostLines(rest(content), rest(edit.content));
        if (lost.length > 0) fail(`lost ${JSON.stringify(lost)}`);
      });

      expect(failures.length, failures.slice(0, 60).join("\n")).toBe(0);
      expect(seen.accepted).toBeGreaterThan(0);
      expect(seen.rejected).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
