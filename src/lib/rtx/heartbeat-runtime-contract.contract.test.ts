import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  deployHeartbeatShellTask,
  upsertHeartbeatShellTask,
} from "@/lib/rtx/heartbeat-task-block";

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
    name: "indented example (inert to the locator)",
    content: `# H\n\nExample:\n\n    tasks: [{ name: ex }]\n\ntasks:\n\n- name: ${EXISTING}\n  agent: claude\n  prompt: p\n`,
    expect: [EXISTING, SCOUT.name],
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
  tasks: string[];
  scheduled: string[];
  /** What the older task reader sees; approval of shell tasks uses it. */
  listed: string[];
}

/** Read each file with the reader that decides whether RealTimeX runs the workspace. */
function readWithRealtimeX(repo: string, dir: string, contents: string[]): RuntimeView[] {
  const script = `
    const fs = require("fs");
    console.warn = () => {};
    const { parseHeartbeatDesiredState } = require("./${DESIRED_STATE_REL}");
    const { parseTaskBlock } = require("./${PARSER_REL}");
    const out = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).map((content) => {
      const { status, snapshot } = parseHeartbeatDesiredState(content);
      const tasks = snapshot ? snapshot.tasks : [];
      return {
        status,
        enabled: snapshot ? snapshot.config.enabled : null,
        timezone: snapshot ? snapshot.config.timezone : null,
        tasks: tasks.map((task) => task.name),
        scheduled: tasks
          .filter((task) => task.cron || (task.interval && task.interval !== "disabled"))
          .map((task) => task.name),
        listed: (parseTaskBlock(content) || []).map((task) => task.name),
      };
    });
    fs.writeFileSync(process.argv[2], JSON.stringify(out));
  `;
  const input = join(dir, "in.json");
  const output = join(dir, "out.json");
  writeFileSync(input, JSON.stringify(contents));
  const result = spawnSync("node", ["-e", script, input, output], { cwd: repo, encoding: "utf8" });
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
      const files = generateFiles();
      const edits = files.map(({ content }) =>
        deployHeartbeatShellTask(content, SCOUT, "Asia/Ho_Chi_Minh"),
      );
      const before = readWithRealtimeX(appRepo as string, dir, files.map((f) => f.content));
      const after = readWithRealtimeX(appRepo as string, dir, edits.map((e) => e.content));
      const taskOnly = files.map(({ content }) => upsertHeartbeatShellTask(content, SCOUT));
      const withTaskOnly = readWithRealtimeX(appRepo as string, dir, taskOnly);
      const states: Record<string, number> = {};
      const failures: string[] = [];

      files.forEach(({ label, content, hasMapping }, index) => {
        const fail = (reason: string) => failures.push(`${label}: ${reason}`);
        const edit = edits[index];
        const was = before[index];
        const is = after[index];
        states[edit.state] = (states[edit.state] ?? 0) + 1;

        const runs = is.status === "valid" && is.enabled === true;
        const saysOn = edit.state === "switched_on" || edit.state === "on";
        if (saysOn !== runs) fail(`says ${edit.state}, RealTimeX reads ${is.status}/${is.enabled}`);
        if (runs) {
          // An indented example is a task only as long as nothing else is found.
          const expected = [...was.tasks, ...was.listed, SCOUT.name].filter((name) => name !== "ex");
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
          const also = is.scheduled.filter((name) => name !== SCOUT.name);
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

      expect(files.length).toBe(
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
  }, 60_000);
});
