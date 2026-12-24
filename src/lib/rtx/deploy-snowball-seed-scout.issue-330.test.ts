import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HeartbeatNotes } from "@/app/dashboard/workflows/deploy-dialog";
import {
  deploySnowballSeedScout,
  readSnowballSeedScoutDeployment,
  saveSnowballSeedScoutSettings,
  undeploySnowballSeedScout,
} from "@/lib/rtx/deploy-snowball-seed-scout";
import { RARE_FORMS } from "@/test/heartbeat-files";
import { readSchedule } from "@/lib/rtx/heartbeat-scheduler";
import { deployHeartbeatShellTask, heartbeatTimeZone, readHeartbeatSwitch } from "@/lib/rtx/heartbeat-task-block";
import {
  buildSnowballSeedScoutDeployConfig,
  buildSnowballSeedScoutTemplateConfig,
  readSnowballSeedScoutConfig,
  scoutConfigRelativePath,
} from "@/lib/workflows/snowball-seed-scout";

vi.mock("@/lib/rtx/cli-provisioning", () => ({
  getSignalsRtxWorkspaceSlug: () => "signals",
  resolveSignalsRtxWorkspaceSlug: vi.fn(async () => "signals"),
  ensureRtxWorkspace: vi.fn(async () => "signals"),
}));

const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const storageDirs: string[] = [];

afterEach(async () => {
  for (const dir of storageDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

/** A workspace whose HEARTBEAT.md holds `heartbeat`, or none when it is null. */
async function workspace(heartbeat: string | null) {
  const storageDir = await mkdtemp(join(tmpdir(), "signals-scout-330-"));
  storageDirs.push(storageDir);
  const dir = join(storageDir, "working-data", "signals");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "HEARTBEAT.md");
  if (heartbeat !== null) await writeFile(file, heartbeat, "utf8");
  const env = { STORAGE_DIR: storageDir, SIGNALS_RTX_WORKSPACE_SLUG: "signals" };
  return {
    env,
    read: () => readFile(file, "utf8"),
    write: (next: string) => writeFile(file, next, "utf8"),
    deploy: async (enabled = true, success = true) => {
      const config = readSnowballSeedScoutConfig({
        ...buildSnowballSeedScoutTemplateConfig(),
        enabled,
      });
      const result = await deploySnowballSeedScout(
        { templateId: "tpl-1", config: buildSnowballSeedScoutDeployConfig(config) },
        env,
      );
      expect(result.success).toBe(success);
      return result;
    },
  };
}

const MAPPING = `heartbeat:\n  enabled: true\n  timezone: ${TIME_ZONE}\n`;
const BRIEF = "- name: morning-brief\n  agent: claude\n  prompt: keep me\n  interval: 24h\n";

describe("deploying the scout switches the workspace heartbeat on (#330)", () => {
  it("adds the mapping in a workspace that has no HEARTBEAT.md", async () => {
    const ws = await workspace(null);
    const result = await ws.deploy();

    expect(await ws.read()).toContain(`${MAPPING}\ntasks:\n`);
    expect(result).toMatchObject({ heartbeat: { state: "switched_on" } });
  });

  it("adds the mapping to the provisioned starter", async () => {
    const starter = await readFile(
      resolve(process.cwd(), "realtimex-plugin/templates/signals/HEARTBEAT.md"),
      "utf8",
    );
    const ws = await workspace(starter);
    await ws.deploy();

    const [before, after] = starter.split("tasks: []\n");
    const next = await ws.read();
    expect(next.startsWith(`${before}${MAPPING}\ntasks:\n`)).toBe(true);
    expect(next.endsWith(after)).toBe(true);
  });

  it("adds the mapping inside front matter that holds the tasks", async () => {
    const ws = await workspace(`---\ntasks:\n${BRIEF}---\n\n# Heartbeat\n`);
    await ws.deploy();

    expect((await ws.read()).startsWith(`---\n${MAPPING}\ntasks:\n`)).toBe(true);
  });

  it("names the other tasks that start with the switch", async () => {
    const ws = await workspace(`# H\n\ntasks:\n\n${BRIEF}`);
    const result = await ws.deploy();

    expect(result).toMatchObject({
      heartbeat: { state: "switched_on", alsoSwitchedOn: ["morning-brief"] },
    });
  });

  it("leaves a paused heartbeat paused and says so", async () => {
    const paused = `# H\n\nheartbeat:\n  enabled: false\n\ntasks:\n\n${BRIEF}`;
    const ws = await workspace(paused);
    const result = await ws.deploy();

    const next = await ws.read();
    expect(next.startsWith(paused.trimEnd())).toBe(true);
    expect(next).not.toContain("enabled: true");
    expect(result).toMatchObject({ heartbeat: { state: "off" } });
  });

  it("does not switch anything on for a paused scout", async () => {
    const ws = await workspace(`# H\n\ntasks:\n\n${BRIEF}`);
    await ws.deploy(false);

    expect(await ws.read()).not.toContain("heartbeat:");
  });

  it("changes nothing on a second deploy", async () => {
    const ws = await workspace(`# H\n\ntasks:\n\n${BRIEF}`);
    await ws.deploy();
    const once = await ws.read();
    await ws.deploy();

    expect(await ws.read()).toBe(once);
  });

  it("keeps every other byte: comments, spacing and mixed line ends", async () => {
    const other =
      "# H\r\n\r\ntasks:\n# mine, keep\n- name: a\n  executor: shell\n  command: echo a\n  interval: 1h\n\n\n\n" +
      "- name: b\r\n  executor: shell\r\n  command: echo b\r\n  interval: 2h\r\n\n## Notes\n\n\nEnd without a line end";
    const ws = await workspace(other);
    await ws.deploy();

    // RealTimeX stops reading at the unindented comment, so the scout stands above it.
    // Without the lines Signals added, the file is the original byte for byte.
    const next = await ws.read();
    const added = next.match(
      /(heartbeat:\r\n(?: {2}.*\r\n)+\r\n)tasks:\n(\r\n- name: snowball-seed-scout\r\n(?: {2}.*\r\n)+\r\n)# mine, keep\n/,
    );
    expect(added).not.toBeNull();
    expect(next.replace(added?.[1] ?? "", "").replace(added?.[2] ?? "", "")).toBe(other);
  });

  it("keeps a byte-order mark first", async () => {
    const ws = await workspace(`\uFEFFtasks:\n${BRIEF}`);
    await ws.deploy();

    expect((await ws.read()).startsWith(`\uFEFF${MAPPING}\ntasks:\n`)).toBe(true);
  });
});

const APPROVAL = "RealTimeX may ask you to approve the scout's command before its first run.";
const OFF =
  "The scout won't run by itself until the heartbeat is switched on in the workspace's settings in RealTimeX.";

describe("what the user is told about the heartbeat (#330)", () => {
  it("names the other tasks, and the approval RealTimeX may ask for", async () => {
    const ws = await workspace(`# H\n\ntasks:\n\n${BRIEF}`);
    const result = await ws.deploy();

    expect(result.success && result.heartbeat?.notes).toEqual([
      "Signals wrote the setting that switches this workspace's heartbeat on into HEARTBEAT.md.",
      "That also applies to the other scheduled tasks in this workspace: morning-brief.",
      APPROVAL,
    ]);
  });

  it("says a paused heartbeat stays off, after a save and when the page opens again", async () => {
    const ws = await workspace(null);
    await ws.deploy();
    await ws.write((await ws.read()).replace("enabled: true", "enabled: false"));

    const saved = await saveSnowballSeedScoutSettings(
      { templateId: "tpl-1", config: buildSnowballSeedScoutTemplateConfig() },
      ws.env,
    );
    expect(saved).toMatchObject({ success: true, heartbeat: { state: "off", notes: [OFF, APPROVAL] } });
    expect(await ws.read()).toContain("enabled: false");

    const opened = await readSnowballSeedScoutDeployment(ws.env);
    expect(opened).toMatchObject({ heartbeat: { state: "off", notes: [OFF, APPROVAL] } });
  });

  it("switches a scout deployed before on when its settings are saved", async () => {
    const ws = await workspace(null);
    await ws.deploy();
    await ws.write((await ws.read()).replace(`${MAPPING}\n`, ""));

    // RealTimeX may hold a setting of its own, so this must not say on or off.
    expect(await readSnowballSeedScoutDeployment(ws.env)).toMatchObject({
      heartbeat: {
        state: "missing",
        notes: [
          "HEARTBEAT.md has no heartbeat setting, so Signals can't tell whether the scout runs by itself. You can check it in the workspace's settings in RealTimeX.",
          APPROVAL,
        ],
      },
    });
    // Opening the page only reads.
    expect(await ws.read()).not.toContain("heartbeat:");

    await saveSnowballSeedScoutSettings(
      { templateId: "tpl-1", config: buildSnowballSeedScoutTemplateConfig() },
      ws.env,
    );
    expect(await ws.read()).toContain(`${MAPPING}\ntasks:\n`);
  });

  it("leaves the switch on and says nothing when the scout is paused or removed", async () => {
    const ws = await workspace(null);
    await ws.deploy();
    const paused = await ws.deploy(false);
    expect(await ws.read()).toContain(MAPPING);
    expect(paused).not.toHaveProperty("heartbeat");

    const removed = await undeploySnowballSeedScout(
      { config: buildSnowballSeedScoutTemplateConfig() },
      ws.env,
    );
    expect(await ws.read()).toContain(MAPPING);
    expect(removed).not.toHaveProperty("heartbeat");
    expect(await readSnowballSeedScoutDeployment(ws.env)).not.toHaveProperty("heartbeat");
  });

  it("shows the sentences in the deploy dialog", () => {
    const html = renderToStaticMarkup(createElement(HeartbeatNotes, { notes: ["One.", "Two."] }));
    expect(html).toContain('role="status"');
    expect(html).toContain("<p>One.</p><p>Two.</p>");
  });
});

describe("the time zone in the mapping (#330)", () => {
  const task = { name: "t", executor: "shell" as const, command: "echo t", interval: "1h" };

  it("accepts only a zone name RealTimeX can read", () => {
    expect(heartbeatTimeZone("Asia/Ho_Chi_Minh")).toBe("Asia/Ho_Chi_Minh");
    expect(heartbeatTimeZone("Etc/GMT+7")).toBe("Etc/GMT+7");
    for (const zone of ["", "Etc/Unknown", "Not/AZone", "+07:00", "UTC # x"]) {
      expect(heartbeatTimeZone(zone), zone).toBeNull();
    }
  });

  it("leaves the zone out when there is none", () => {
    expect(deployHeartbeatShellTask("tasks: []\n", task, null).content).toContain(
      "heartbeat:\n  enabled: true\n\ntasks:\n",
    );
  });
});

describe("where RealTimeX stops reading the tasks (#330)", () => {
  const scout = { name: "scout", executor: "shell" as const, command: "echo s", interval: "4h" };
  const item = (name: string) =>
    `- name: ${name}\n  executor: shell\n  command: echo\n  interval: 1h\n`;
  const edit = (content: string) => deployHeartbeatShellTask(content, scout, "UTC");

  it("puts the scout before an unindented comment and names only the tasks above it", () => {
    const { content, alsoSwitchedOn } = edit(`tasks:\n${item("a")}\n# second\n${item("b")}`);
    expect(content.indexOf("- name: a")).toBeLessThan(content.indexOf("- name: scout"));
    expect(content.indexOf("- name: scout")).toBeLessThan(content.indexOf("# second"));
    expect(content.endsWith(`\n# second\n${item("b")}`)).toBe(true);
    expect(alsoSwitchedOn).toEqual(["a"]);
  });

  it("moves an older copy of the scout that stands behind such a comment", () => {
    const { content } = edit(`tasks:\n${item("a")}# mine\n${item("scout")}\n## Notes\n`);
    expect(content.match(/- name: scout/g)).toHaveLength(1);
    expect(content.indexOf("- name: scout")).toBeLessThan(content.indexOf("# mine"));
    expect(content.endsWith("# mine\n\n## Notes\n")).toBe(true);
    expect(edit(content).content).toBe(content);
  });

  it("never takes an indented list behind such a comment for the scout's own lines", () => {
    const list = `# mine\n  ${item("a").trimEnd().replace(/\n/g, "\n  ")}\n`;
    const once = edit(`tasks:\n${list}`).content;
    expect(once.endsWith(list)).toBe(true);
    expect(edit(once).content).toBe(once);
    const deeper = edit(`tasks:\n${item("scout")}${list}`).content;
    expect(deeper.endsWith(list)).toBe(true);
  });

  it("reads the comment as a comment inside front matter", () => {
    const { content, alsoSwitchedOn } = edit(`---\ntasks:\n${item("a")}# second\n${item("b")}---\n`);
    expect(content).toContain(`${item("a")}# second\n${item("b")}\n- name: scout\n`);
    expect(alsoSwitchedOn).toEqual(["a", "b"]);
  });

  it("changes nothing when such a comment cuts a task in two, and names its line", () => {
    const torn = "- name: a\n  agent: claude\n# why\n  prompt: p\n  interval: 1h\n";
    const says =
      'on line 2: the task "a" has no `prompt`, because RealTimeX stops reading the tasks at line 4, which begins with `#`. Indent that line.';
    expect(() => edit(`tasks:\n${torn}`)).toThrow(says);
    expect(() => edit(`---\nheartbeat:\n  enabled: true\n---\n\ntasks:\n${torn}`)).toThrow(
      says.replace("line 2", "line 7").replace("line 4", "line 9"),
    );
    // An item of its own below the comment doesn't belong to the task.
    expect(() => edit(`tasks:\n- name: a\n# why\n${item("b")}`)).toThrow("on line 2: the task \"a\" has no `prompt`.");
  });

  it("reads names in quotes, with a # or a comma in them", () => {
    const names = ['"Brief #1"', '"a \\"b\\" # c" # note', "'it''s # 2'"].map(item).join("");
    const flow = '- { name: "x, # y", executor: shell, command: echo, interval: 1h }\n';
    expect(edit(`tasks:\n${names}${flow}`).alsoSwitchedOn).toEqual([
      "Brief #1",
      'a "b" # c',
      "it's # 2",
      "x, # y",
    ]);
  });

  it("keeps a list whose dashes stand on their own lines", () => {
    const list = "  -\n    name: a\n    executor: shell\n    command: echo\n    interval: 1h\n";
    const { content, state, alsoSwitchedOn } = edit(`tasks:\n${list}`);
    expect(content).toContain(`tasks:\n${list}\n  - name: scout\n`);
    expect([state, alsoSwitchedOn]).toEqual(["switched_on", ["a"]]);
  });
});

describe("a file with other tasks stays whole (#330)", () => {
  const SCOUT_LINES = /- name: snowball-seed-scout\n(?: {2,}.*\n)+/;
  const brief = (middle: string) =>
    `- name: brief\n  agent: claude\n${middle}  prompt: Write the brief\n  interval: 24h\n`;
  const frontMatter = (list: string) => `---\ntasks:\n${list}---\n\n# H\n`;

  it.each([
    ["a key after the comment", frontMatter(brief("# one thread\n  thread-slug: daily\n"))],
    ["a blank line after it", frontMatter(brief("# why\n\n"))],
    ["a mapping after it", frontMatter(brief("# plugin\n  owner:\n    pluginId: x\n"))],
    ["a comment inside a mapping", frontMatter(brief("  runtime-option-values:\n# deep\n    level: high\n"))],
    ["a comment inside a list", frontMatter(brief("  skills:\n    - alpha\n#    - beta\n    - gamma\n"))],
    ["a comment above a list", frontMatter(brief("  skills:\n# mine\n  - alpha\n"))],
    ["no space after #, no front matter", `# H\n\ntasks:\n${brief("#one thread\n  thread-slug: daily\n")}`],
  ])("never writes into the middle of a task: %s", async (_name, text) => {
    const task = text.slice(text.indexOf("- name: brief"), text.indexOf("24h\n") + 4);
    // Without the switch, and with it: such a workspace runs its tasks today.
    for (const mapping of ["", "heartbeat:\n  enabled: true\n"]) {
      const ws = await workspace(text.replace("tasks:\n", `${mapping}tasks:\n`));
      expect(await ws.deploy()).toMatchObject({
        heartbeat: mapping
          ? { state: "on", alsoSwitchedOn: [] }
          : { state: "switched_on", alsoSwitchedOn: ["brief"] },
      });
      const next = await ws.read();
      expect(next).toContain(task);
      expect(next).toMatch(SCOUT_LINES);

      expect(await readSnowballSeedScoutDeployment(ws.env)).toMatchObject({
        heartbeat: { state: "on" },
      });
      expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "on" } });
      expect(await ws.read()).toBe(next);
    }
  });

  it.each([
    ["under an empty list", "tasks:\n  # add your tasks here, one item each\n\n## Notes\n"],
    [
      "between the scout and the next task",
      `tasks:\n- name: snowball-seed-scout\n  executor: shell\n  command: old\n  interval: 1h\n\n  # the brief runs before work\n${BRIEF}`,
    ],
    [
      "right below the scout",
      `tasks:\n- name: snowball-seed-scout\n  executor: shell\n  command: old\n  interval: 1h\n  # my note\n${BRIEF}`,
    ],
  ])("keeps an indented comment %s", async (_name, text) => {
    const comment = text.match(/ {2}# .*\n/)?.[0] ?? "";
    const ws = await workspace(text);
    await ws.deploy();
    const once = await ws.read();
    expect(once).toContain(comment);
    expect(once).not.toContain("command: old");

    await ws.deploy();
    expect(await ws.read()).toBe(once);
    await ws.deploy(false);
    expect(await ws.read()).toContain(comment);
  });

  it("writes nothing when the scout would stop another task, and says why", async () => {
    // RealTimeX tells tasks apart by id, then name, and rejects a file with two alike.
    const text = `tasks:\n${BRIEF.replace("- name:", "- id: snowball-seed-scout\n  name:")}`;
    const ws = await workspace(text);
    const config = buildSnowballSeedScoutDeployConfig(
      readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig()),
    );
    for (const enabled of [true, false]) {
      const result = await deploySnowballSeedScout(
        { templateId: "tpl-1", config: { ...config, enabled } },
        ws.env,
      );
      expect(result).toMatchObject({
        success: false,
        errorCode: "unsupported_heartbeat",
        error: expect.stringContaining("read a task in it differently"),
      });
    }
    expect(await ws.read()).toBe(text);
    expect(await readSnowballSeedScoutDeployment(ws.env)).toMatchObject({ deployment: null });
  });
});

describe("the follow-up on whole files (#330)", () => {
  const MARK = "\uFEFF";
  const ON = "heartbeat:\n  enabled: true\n";
  const count = (text: string, part: string) => text.split(part).length - 1;
  const state = async (ws: Awaited<ReturnType<typeof workspace>>) => {
    const read = await readSnowballSeedScoutDeployment(ws.env);
    return read.success ? read.heartbeat?.state : read.error;
  };
  const config = (enabled: boolean) =>
    buildSnowballSeedScoutDeployConfig(
      readSnowballSeedScoutConfig({ ...buildSnowballSeedScoutTemplateConfig(), enabled }),
    );

  it.each([
    // RealTimeX's scheduler doesn't see a key directly behind the mark; the note says to put an empty line there.
    ["tasks on the first line", `${MARK}tasks:\n${BRIEF}${ON}`, "no_task"],
    ["front matter", `${MARK}---\n${ON}tasks:\n${BRIEF}---\n`, "on"],
    ["an anchor", `${MARK}tasks:\n${BRIEF.replace("prompt: ", "prompt: &p ")}${ON}`, "no_task"],
  ])("deploys, pauses, saves and removes behind a byte-order mark: %s", async (_name, text, expected) => {
    const ws = await workspace(text);
    expect(await ws.deploy()).toMatchObject({ heartbeat: { state: expected } });
    expect(await state(ws)).toBe(expected);
    const once = await ws.read();

    await ws.deploy(false);
    const paused = await ws.read();
    expect(paused).toBe(once.replace("  interval: 4h\n", "  interval: disabled\n"));
    const save = { templateId: "tpl-1", config: config(true) };
    expect(await saveSnowballSeedScoutSettings(save, ws.env)).toMatchObject({ success: true });
    expect(await ws.read()).toBe(once);
    expect(await undeploySnowballSeedScout({ config: config(true) }, ws.env)).toMatchObject({
      success: true,
    });
    expect(await ws.read()).toBe(paused);
    expect(count(paused, "tasks:")).toBe(1);
    expect(paused.startsWith(MARK)).toBe(true);
    expect(count(paused, MARK)).toBe(1);
  });

  it("says when the scout is no longer in the file, until it is deployed again", async () => {
    const ws = await workspace(null);
    await ws.deploy();
    const deployed = await ws.read();
    expect(await state(ws)).toBe("on");
    for (const text of [
      `${ON}tasks: []\n`,
      `${ON}tasks:\n${BRIEF}`,
      "heartbeat:\n  enabled: false\ntasks: []\n",
      "# Heartbeat Instructions\n\ntasks: []\n",
      "",
      deployed.replace("interval: 4h", "interval: disabled"),
      // RealTimeX puts the mark in front of `tasks:`, and then finds no tasks.
      `${MARK}---\n${ON}---\n${deployed.slice(deployed.indexOf("tasks:"))}`,
    ]) {
      await ws.write(text);
      expect(await readSnowballSeedScoutDeployment(ws.env), text).toMatchObject({
        heartbeat: {
          state: "no_task",
          notes: [
            expect.stringMatching(
              text.startsWith(MARK)
                ? /finds no scheduled task .*\. Put an empty line above `tasks:` in the file, then deploy the scout again\.$/
                : /finds no scheduled task .*\. Deploy the scout again to add it\.$/,
            ),
            APPROVAL,
          ],
        },
      });
    }
    // The file with the mark is the last one. Deploying again can't help there, but the advice does.
    expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "no_task" } });
    await ws.write((await ws.read()).replace("---\ntasks:", "---\n\ntasks:"));
    expect(await state(ws)).toBe("on");
    await ws.write(`${ON}tasks: []\n`);
    await ws.deploy();
    expect(await state(ws)).toBe("on");
  });

  it.each([
    ["a date", "prompt: p\n  model: 2026-12-23"],
    ["an anchor", "prompt: &p do"],
  ])("keeps the user's task first, as RealTimeX's default, with %s", async (_name, lines) => {
    const list = `- name: first\n  agent: claude\n  ${lines}\n- name: second\n  prompt: p\n`;
    for (const text of [`# H\n\ntasks:\n\n${list}`, `---\ntasks:\n${list}---\n`]) {
      const ws = await workspace(text);
      expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "switched_on" } });
      const next = await ws.read();
      expect(next).toContain(list);
      expect(next.indexOf(list)).toBeLessThan(next.indexOf("snowball-seed-scout"));
    }
  });

  it.each([
    ["quotes", 'prompt: "one\ntwo"'],
    ["quotes, a line like a key", 'prompt: "one\nkey: two"'],
    ["quotes, a line like a task", "prompt: 'one\n- name: it''s two'"],
    ["braces", "prompt: p\n  owner: {\npluginId: x\n}"],
    ["brackets behind an anchor", "prompt: p\n  skills: &s [ alpha,\nbeta ] # both"],
  ])("goes below a task whose text goes on at the start of a line: %s", async (_name, lines) => {
    const last = `- name: b\n  agent: claude\n  ${lines}\n  interval: 1h\n`;
    for (const model of ["m", "&m x"]) {
      const list = `- name: a\n  agent: claude\n  model: ${model}\n  prompt: p\n${last}`;
      for (const text of [`tasks:\n${list}`, `---\ntasks:\n${list}---\n`]) {
        const ws = await workspace(text);
        await ws.deploy();
        const once = await ws.read();
        expect(once).toContain(`tasks:\n${list}\n- name: snowball-seed-scout\n`);
        await ws.deploy();
        expect(await ws.read()).toBe(once);
      }
    }
  });

  it("goes below a task in braces that goes on at the start of a line", async () => {
    const list = "- { name: a, agent: claude, model: &m x, # why\nprompt: 'it''s }', interval: 1h }\n";
    for (const text of [`tasks:\n${list}`, `---\ntasks:\n${list}---\n`]) {
      const ws = await workspace(text);
      await ws.deploy();
      expect(await ws.read()).toContain(`tasks:\n${list}\n- name: snowball-seed-scout\n`);
    }
  });

  it.each([
    ["double quotes", 'command: "bash x.sh', 'prompt: "\n    text"'],
    ["single quotes", "command: 'bash x.sh", "prompt: '\n    text'"],
    ["brackets", "command: x\n  skills: [a", "prompt: see b ]"],
    ["braces", "command: x\n  owner: { pluginId: x", "prompt: see b }"],
  ])("deletes no task when the scout's own entry has %s that never close", async (_name, open, closes) => {
    const scoutItem = `- name: snowball-seed-scout\n  executor: shell\n  ${open}\n  interval: 1h\n`;
    const nameLast = `- executor: shell\n  ${open}\n  name: snowball-seed-scout\n`;
    const list = `- name: b\n  agent: claude\n  ${closes}\n  interval: 1h\n`;
    for (const item of [scoutItem, nameLast]) {
      // What stands behind the open quote can't be told, so nothing is written.
      for (const text of [
        `tasks:\n${item}${list}`,
        `---\ntasks:\n${item}${list}---\n`,
        `tasks:\n${list}${item}`,
        `tasks:\n${item}${ON}${list}`,
      ]) {
        const ws = await workspace(text);
        await ws.deploy(true, false);
        expect(await ws.read()).toBe(text);
      }
    }
  });

  it.each([
    ["an anchor", "# H\n\n tasks:\n  - name: b\n    agent: claude\n    model: &a m\n    interval: 1h\n    prompt: p\n"],
    ["a heading below", "\uFEFF  tasks: # all\n  - name: b\n    agent: claude\n    model: 2026-12-23\n    prompt: p\n\n## Notes\n"],
    ["a switch above", " heartbeat:\n   enabled: true\n tasks:\n  - name: b\n    agent: claude\n    model: 1e3\n    prompt: p\n"],
    ["four spaces and no other list", "# H\n\n    tasks:\n      - name: b\n        agent: claude\n        model: &a m\n        prompt: p\n"],
    ["brackets", "text\n\n tasks: [{ name: b, agent: claude, model: &a m, prompt: p }]\n"],
    ["a list at the start of a line too", " tasks:\n  - name: b\n    agent: claude\n    model: &a m\n    prompt: p\n\n## N\n\ntasks:\n- name: c\n  agent: claude\n  prompt: p\n"],
    ["four spaces, a heading below", "# H\n\n    tasks:\n      - name: b\n        agent: claude\n        prompt: p\n        interval: 1h\n\n## Notes\n\nText.\n"],
    ["an example above a list with items", `# H\n\n    tasks: [{ name: ex }]\n\ntasks:\n\n${BRIEF}`],
    ["four spaces above a list with items", "# H\n\n    tasks:\n      - name: b\n        agent: claude\n        prompt: p\n        interval: 1h\n\n## T\n\ntasks:\n- name: c\n  agent: claude\n  prompt: p\n"],
    ["two spaces, a heading below", "  tasks:\n    - name: b\n      agent: claude\n      prompt: p\n\n## Notes\n"],
    ["four spaces above an empty list", "# H\n\n    tasks:\n      - name: b\n        agent: claude\n        prompt: p\n        interval: 1h\n\n## T\n\ntasks: []\n"],
    ["four spaces above the scout alone", "# H\n\n    tasks:\n      - name: b\n        agent: claude\n        prompt: p\n        interval: 1h\n\n## T\n\ntasks:\n\n- name: snowball-seed-scout\n  executor: shell\n  command: bash old.sh\n  interval: 1h\n"],
  ])("changes nothing when an indented block holds the tasks: %s", async (_name, text) => {
    const ws = await workspace(text);
    expect(await ws.deploy(true, false)).toMatchObject({
      error: expect.stringContaining("Signals did not change HEARTBEAT.md"),
    });
    expect(await ws.read()).toBe(text);
  });

  it.each([
    ["four spaces", "    ", "prompt: p", "\n## T\n"],
    ["two spaces", "  ", "prompt: p", "\n## T\n"],
    ["an anchor", " ", "prompt: p\n    model: &a m", "\n## T\n"],
    ["a comment above the scout", " ", "prompt: p", "\n## T\n\ntasks:\n- name: c\n  agent: claude\n  prompt: p\n# c\n"],
  ])("pauses and removes a scout below an indented block, and adds none: %s", async (_name, pad, last, between) => {
    const block = `tasks:\n  - name: b\n    agent: claude\n    ${last}\n`.replace(/^(?=.)/gm, pad);
    const scout = "- name: snowball-seed-scout\n  executor: shell\n  command: bash old.sh\n  interval: 1h\n";
    const above = `# H\n\n${block}${between}${between.includes("tasks:") ? "" : "\ntasks:\n"}`;
    const remove = (env: Parameters<typeof undeploySnowballSeedScout>[1]) => undeploySnowballSeedScout({ config: buildSnowballSeedScoutTemplateConfig() }, env);

    for (const change of ["pause", "remove"]) {
      const ws = await workspace(above + scout);
      if (change === "pause") await ws.deploy(false);
      else expect(await remove(ws.env)).toMatchObject({ success: true });
      const next = await ws.read();
      expect(next.startsWith(above)).toBe(true);
      expect(next.slice(above.length)).toMatch(/^- name: snowball-seed-scout\n(?: {2}.*\n)* {2}interval: disabled\n(?: {2}.*\n)*$/);
    }

    // Without the scout there is nothing to pause, and a new list would stop the tasks.
    const ws = await workspace(above);
    await ws.deploy(false, false);
    expect(await ws.read()).toBe(above);
    expect(await remove(ws.env)).toMatchObject({ success: true });
    expect(await ws.read()).toBe(above);
  });

  it.each([
    ["alone", 'name: "snowball-seed-scout"', ""],
    ["its key in quotes", '"name": snowball-seed-scout', ""],
    ["its name on the next line, beside an anchor", "name: >-\n        snowball-seed-scout\n      model: &a m", ""],
    ["and in a list below", "name: snowball-seed-scout", "\n## T\n\ntasks:\n- name: snowball-seed-scout\n  executor: shell\n  command: x\n  interval: 1h\n"],
  ])("does not claim to pause or remove a scout inside the indented block: %s", async (_name, name, below) => {
    const text = `  tasks:\n    - name: b\n      agent: claude\n      prompt: p\n    - executor: shell\n      ${name}\n      command: x\n      interval: 1h\n${below}`;
    const ws = await workspace(text);
    await ws.deploy(false, false);
    expect(await undeploySnowballSeedScout({ config: buildSnowballSeedScoutTemplateConfig() }, ws.env)).toMatchObject({
      success: false,
      errorCode: "unsupported_heartbeat",
    });
    expect(await ws.read()).toBe(text);
  });

  it("replaces the scout's own entry whole when its text goes on at the start of a line", async () => {
    const list = "- name: b\n  agent: claude\n  prompt: p\n  interval: 1h\n";
    const ws = await workspace(
      `tasks:\n- name: snowball-seed-scout\n  executor: shell\n  command: "bash\nx.sh"\n  interval: 1h\n${list}`,
    );
    expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "switched_on", alsoSwitchedOn: ["b"] } });
    const next = await ws.read();
    expect(next).toContain(list);
    expect(next).not.toContain('x.sh"');
  });

  it("goes below a task with a long text behind a key written with a question mark", async () => {
    const list = '- ? prompt\n  : "one\ntwo"\n  name: b\n  agent: claude\n';
    const ws = await workspace(`tasks:\n${list}`);
    await ws.deploy();
    expect(await ws.read()).toContain(list);
  });

  it("does not take quotes in a text for a longer task", async () => {
    for (const [lines, below] of [
      ['prompt: |\n    "Dear team', 'prompt: 5"'],
      ['prompt: one\n    "two', 'prompt: 5"'],
    ]) {
      const list = `- name: a\n  agent: claude\n  ${lines}\n`;
      const old = "- name: snowball-seed-scout\n  executor: shell\n  command: old\n  interval: 1h\n";
      const ws = await workspace(`tasks:\n${list}${old}- name: b\n  agent: claude\n  ${below}\n`);
      await ws.deploy();
      const next = await ws.read();
      expect(count(next, "snowball-seed-scout\n")).toBe(1);
      expect(next).not.toContain("command: old");
      expect(next).toContain(`tasks:\n${list}`);
    }
  });

  it("puts the scout where it runs when only the front matter kept the file from being read", async () => {
    const list = "- name: first\n  agent: claude\n  prompt: p\n# why\n  interval: 1h\n";
    const ws = await workspace(`---\n# mine\n---\n\ntasks:\n${list}`);
    expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "switched_on" } });
    const once = await ws.read();
    expect(once.indexOf("snowball-seed-scout")).toBeLessThan(once.indexOf("# why"));
    expect(once).toContain(list);
    expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "on" } });
    expect(await ws.read()).toBe(once);
  });

  it("goes below a front matter task that has a comment inside", async () => {
    const list = "- name: first\n  agent: claude\n# why\n  prompt: p\n  interval: 1h\n";
    const ws = await workspace(`---\ntasks:\n${list}---\n`);
    expect(await ws.deploy()).toMatchObject({
      heartbeat: { state: "switched_on", alsoSwitchedOn: ["first"] },
    });
    const next = await ws.read();
    expect(next).toContain(`tasks:\n${list}\n- name: snowball-seed-scout\n`);
  });

  it("adds no line end to a text at the end of the list that keeps them", async () => {
    const list = "- name: first\n  prompt: |+\n    one\n";
    for (const [text, expected] of [
      [`tasks:\n${list}`, `${list}- name: snowball`],
      [`tasks:\n${list}\n`, `${list}\n- name: snowball`],
      [`tasks:\n${list}\n# H\n`, `${list}- name: snowball`],
    ]) {
      const ws = await workspace(text);
      expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "switched_on" } });
      expect(await ws.read()).toContain(expected);
    }
  });

  it.each([
    ["a no-break space behind a colon", `${ON}tasks:\n${BRIEF.replace("prompt: ", "prompt: see:\u00a0")}`],
    ["a control character in the text", `# H \u0007\n\n${ON}tasks:\n${BRIEF}`],
    ["an offset as time zone", `${ON}  timezone: UTC+3\ntasks:\n${BRIEF}`],
    ["the computer's time zone", `${ON}  timezone: local\ntasks:\n${BRIEF}`],
  ])("reads what RealTimeX accepts: %s", async (_name, text) => {
    const ws = await workspace(text);
    expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "on" } });
  });

  /** How many characters all patterns were tried on together, while `run` ran. */
  function charactersMatched(run: () => void): number {
    const { exec } = RegExp.prototype;
    let characters = 0;
    RegExp.prototype.exec = function (text: string) {
      const from = this.global || this.sticky ? this.lastIndex : 0;
      const match = exec.call(this, text);
      const to = this.global && match ? this.lastIndex : this.sticky ? from + 1 : text.length;
      characters += Math.max(to - from, 0);
      return match;
    };
    try {
      run();
    } finally {
      RegExp.prototype.exec = exec;
    }
    return characters;
  }

  const scout = { name: "scout", executor: "shell" as const, command: "echo s", interval: "4h" };
  const task = (lines: string) => `tasks:\n- name: a\n  interval: 1h\n${lines}`;
  it.each([
    ["a text in quotes", (n: number) => task(`  prompt: "${"one line of text\n    ".repeat(n)}"\n`)],
    ["comments", (n: number) => task(`  prompt: p\n${"# note\n".repeat(n)}  model: m\n`)],
    ["comments in a list", (n: number) => task(`  prompt: p\n  skills:\n${"    - alpha\n# note\n".repeat(n)}`)],
    ["headings", (n: number) => `${task("  prompt: p\n")}${"## Heading\n".repeat(n)}`],
    ["brackets that never close", (n: number) => task(`  prompt: p\n${"# [\n".repeat(n)}  model: m\n`)],
    ["a list in brackets", (n: number) => task(`  prompt: p\n  skills: [\n${"    alpha,\n".repeat(n)}  ]\n`)],
  ])("goes over every line a fixed number of times: %s", (_name, build) => {
    const cost = (lines: number) => {
      const content = build(lines);
      let edit = { state: "" };
      const characters = charactersMatched(() => {
        edit = deployHeartbeatShellTask(content, scout, "UTC");
      });
      expect(edit.state).toBe("switched_on");
      return characters;
    };
    // Twice the lines, twice the work; going back over them would make it four times.
    expect(cost(1200) / cost(600)).toBeLessThan(2.3);
  });

  it("goes through a long list with mistakes only once", () => {
    const scout = { name: "scout", executor: "shell" as const, command: "echo s", interval: "4h" };
    const reads = vi.spyOn(JSON, "stringify");
    expect(() => deployHeartbeatShellTask(`tasks:\n${"-\n".repeat(20_000)}`, scout, "UTC")).toThrow("on line 2: a task must be");
    expect(reads.mock.calls.length).toBeLessThan(20_000);
    reads.mockRestore();
  });

  it("reads long runs of blanks in one line", () => {
    const blanks = " ".repeat(60_000);
    for (const line of [`prompt: x${blanks}x`, `prompt: "x${blanks}x"`, `prompt${blanks}: x`]) {
      expect(deployHeartbeatShellTask(task(`  ${line}\n`), scout, "UTC").state).toBe("switched_on");
    }
    expect(() => deployHeartbeatShellTask(task(`  prompt: p\n  x${blanks}x\n`), scout, "UTC")).toThrow(
      "at or above line 5: ",
    );
  });

  it("does not fail for a file that is nested too deeply", () => {
    // A dash behind a key is a mistake, so nothing below it is read.
    for (const deep of ["- ".repeat(20_000), "[".repeat(20_000), "{a: ".repeat(20_000)]) {
      const text = task(`  prompt: p\n  skills: ${deep}\n`);
      expect(() => deployHeartbeatShellTask(text, scout, "UTC")).toThrow("did not change HEARTBEAT.md");
    }
  });
});

describe("a file that Signals can't read stays whole (#330)", () => {
  const NAME = "snowball-seed-scout";
  const config = { config: buildSnowballSeedScoutTemplateConfig() };
  type Workspace = Awaited<ReturnType<typeof workspace>>;
  const CHANGES: Record<string, (ws: Workspace) => Promise<{ success: boolean }>> = {
    deploy: (ws) => save(ws, true),
    pause: (ws) => save(ws, false),
    remove: (ws) => undeploySnowballSeedScout(config, ws.env),
  };
  const save = ({ env }: Workspace, enabled: boolean) =>
    deploySnowballSeedScout(
      {
        templateId: "tpl-1",
        config: buildSnowballSeedScoutDeployConfig(
          readSnowballSeedScoutConfig({ ...config.config, enabled }),
        ),
      },
      env,
    );
  /** What each change makes of the file, in both kinds of line ends; null when it is refused. */
  async function changes(text: string, says = ""): Promise<Record<string, string | null>> {
    const results: Record<string, string | null> = {};
    for (const [change, run] of Object.entries(CHANGES)) {
      for (const eol of ["\n", "\r\n"]) {
        const before = text.replace(/\n/g, eol);
        const ws = await workspace(before);
        const result = await run(ws);
        const after = await ws.read();
        if (!result.success) {
          expect(result).toMatchObject({
            errorCode: "unsupported_heartbeat",
            error: expect.stringContaining("Signals did not change HEARTBEAT.md, because "),
          });
          expect((result as { error?: string }).error).toContain(says);
          expect(after).toBe(before);
          // Nor is anything else written.
          expect(await readdir(join(ws.env.STORAGE_DIR, "working-data", "signals"))).toEqual(["HEARTBEAT.md"]);
        }
        results[`${change} ${JSON.stringify(eol)}`] = result.success ? after.replaceAll(eol, "\n") : null;
      }
    }
    return results;
  }
  const refused = async (text: string, says = "") => {
    for (const [change, next] of Object.entries(await changes(text, says))) {
      // When the tasks can be told and the scout isn't one, a removal has nothing to do.
      const isAbsent = change.startsWith("remove") && !text.includes(NAME);
      if (!isAbsent || next !== null) expect(next, change).toBe(isAbsent ? text : null);
    }
  };
  const rejected = (text: string, mistake: string) =>
    refused(text, `because RealTimeX rejects the file. There is a mistake ${mistake}`);
  /** The scout can't be added, and as it isn't there, a removal has nothing to do. */
  const notAdded = async (text: string) => {
    for (const [change, next] of Object.entries(await changes(text))) {
      expect(next, change).toBe(change.startsWith("remove") ? text : null);
    }
  };
  const written = async (text: string, kept: string) => {
    for (const [change, next] of Object.entries(await changes(text))) {
      expect(next, change).toContain(kept);
      expect(next, change).toMatch(/^ *- name: snowball-seed-scout\n +executor: shell\n/m);
    }
  };

  /** A rare form that RealTimeX reads, and a mistake for which it rejects the file. */
  const PROMPTS = ["prompt: &p do", "prompt: Check this: the inbox"];
  const task = (lines: string, prompt: string) => `- name: x\n  ${lines}${lines && "\n  "}${prompt}\n  interval: 1h\n`;
  const next = "- name: b\n  prompt: do b\n  interval: 1h\n";
  const base = `- name: a\n  prompt: p\n  cwd: &n ${NAME}\n  runtime-option-values: &m\n    id: ${NAME}\n`;

  it.each([
    ["plain", `id: ${NAME}`],
    ["with a comment", `id: ${NAME} # mine`],
    ["in quotes", `id: '${NAME}'`],
    ["with an escape", 'id: "snowball\\x2dseed-scout"'],
    ["over two lines", 'id: "snowball-\\\n    seed-scout"'],
    ["with an anchor", `id: &i ${NAME}`],
    ["with a tag", `id: !!str ${NAME}`],
    ["on the line below", `id:\n    ${NAME}`],
    ["as folded text", `id: >-\n    ${NAME}`],
    ["as an alias", "id: *n"],
    ["in a merged alias", "<<: *m"],
    ["in merged braces", `<<: { id: ${NAME} }`],
    ["behind a key in quotes", `"id": ${NAME}`],
    ["behind a key with an escape", `"\\x69d": ${NAME}`],
    ["behind a question mark", `? id\n  : ${NAME}`],
    ["as a list of one", `id: [${NAME}]`],
  ])("changes nothing when another task has the scout's name as its id: %s", async (_name, id) => {
    for (const prompt of PROMPTS) {
      const list = `tasks:\n${base}${task(id, prompt)}`;
      await refused(`heartbeat:\n  enabled: true\n${list}`);
      // RealTimeX stops at the comment, but in front matter it reads on.
      await refused(`\uFEFF# H\n\n${list}# later\n${next}`);
      await refused(`---\ntasks:\n${base}# c\n${task(id, prompt)}---\n\n# H\n`);
    }
  });

  it("also when the task stands in braces, or has the name itself", async () => {
    for (const item of [
      `- { name: x, id: ${NAME}, prompt: p, model: 2026-12-23 }\n`,
      `- { name: x, model: 2026-12-23, prompt: p,\n    "id": "${NAME}" }\n`,
      `- &t { id: ${NAME}, name: x, prompt: p }\n`,
      `- name: &s ${NAME}\n  prompt: p\n`,
      `- &t\n  name: x\n  id: ${NAME}\n  prompt: p\n`,
    ]) {
      await refused(`tasks:\n${item}${next}`);
    }
  });

  it.each([
    ["none", ""],
    ["another one", "id: x1"],
    ["a longer one", `id: ${NAME}-2`],
    ["another one with an anchor", "id: &i x1"],
    ["none, but the name in a text", `cwd: ${NAME}`],
    ["none, but the line in a text", `custom: |\n    id: ${NAME}`.replace("custom", "model")],
  ])("adds the scout beside a task with an id that is not its name: %s", async (_name, id) => {
    const first = `- name: a\n  prompt: Run ${NAME} by hand\n  cwd: &o x2\n`;
    const list = `tasks:\n${first}${task(id, "prompt: &p do")}`;
    await written(`heartbeat:\n  enabled: true\n${list}`, list);
    await written(`---\n${list}---\n`, list);
    // Not beside a mistake.
    await refused(`tasks:\n${first}${task(id, "prompt: Check this: the inbox")}`);
  });

  it("looks an alias up where the file has no mistake", async () => {
    const list = `tasks:\n- name: a\n  prompt: Run ${NAME}\n  cwd: &o x2\n${task("id: *o", "prompt: p")}`;
    await written(list, list);
  });

  it("reads a merged key", async () => {
    const list = `tasks:\n- name: a\n  prompt: Run ${NAME}\n${task("<<: { id: x1 }", "prompt: p")}`;
    await written(list, list);
  });

  it("adds no scout below a list that hides it from RealTimeX", async () => {
    await notAdded("main-task: x\n&t tasks:\n- name: b\n  prompt: p\n\n## Notes\n\nText.\n");
    await notAdded("---\n? tasks\n:\n- name: b\n  prompt: p\n---\n\n## Notes\n");
  });

  it.each(['"tasks":', "'tasks' : # mine"])("adds the scout to a front matter list under %s", async (key) => {
    const list = `${key}\n- name: b\n  prompt: &p do\n  interval: 1h\n`;
    await written(`---\n${list}---\n\n# H\n`, list);
  });

  it.each([
    ["an escape", 'prompt: "caf\\xe9"'],
    ["an anchor", "prompt: &p do"],
    ["a tag", "prompt: !!str do"],
    ["a date", "prompt: do\n  model: 2026-12-23"],
  ])("puts the scout where RealTimeX reads it when a comment cuts a task with %s", async (_name, lines) => {
    const item = `- name: a\n  ${lines}\n  interval: 1h\n`;
    const list = `${item}# x\n  cwd: /x\n`;
    for (const next of Object.values(await changes(`tasks:\n${list}`))) {
      expect(next).toContain(list);
      expect(next?.indexOf(`- name: ${NAME}\n`)).toBeLessThan(next?.indexOf("# x") ?? 0);
    }
  });

  it("does not say that it removed a scout that still runs in an indented block", async () => {
    const block = (name: string) => `  tasks:\n    - name: ${name}\n      executor: shell\n      command: x\n      interval: 1h\n`;
    for (const name of ['"snowball\\x2dseed-scout"', `&s ${NAME}`, `!!str ${NAME}`]) await refused(block(name));
    await notAdded(block('"caf\\xe9"'));
  });

  it("gives up on an id of nested aliases that would take all memory", async () => {
    let values = "    a0: &a0 [x, x]\n";
    for (let at = 1; at < 27; at += 1) values += `    a${at}: &a${at} [*a${at - 1}, *a${at - 1}]\n`;
    await refused(`tasks:\n- name: b\n  prompt: p\n  runtime-options:\n${values}  id: *a26\n`);
  });

  it("adds the scout above a comment when only a task below it has the id", async () => {
    const below = `# later\n${task(`id: ${NAME}`, "prompt: p")}`;
    const list = `tasks:\n${task("", "prompt: &p do")}`;
    await written(`${list}${below}`, below);
    await written(`${list}${below}`, list);
  });

  it("does not drop an anchor in the scout's old entry that another task uses", async () => {
    const old = `- name: ${NAME}\n  executor: shell\n  command: old\n  timeout: &t 900\n`;
    await refused(`tasks:\n${old}- name: b\n  prompt: p\n  timeout: *t\n`);
    const other = "- name: b\n  prompt: p\n  timeout: 900\n";
    await written(`tasks:\n${old}${other}`, other);
  });

  it.each(['"tasks":', "? tasks\n:", "&t tasks:"])("adds no second list beside one under %s", async (key) => {
    await notAdded(`heartbeat:\n  enabled: true\n${key}\n- name: b\n  prompt: &p do\n`);
  });

  it("does not write into a text of the heartbeat setting", async () => {
    for (const prompt of ["p", "&p do"]) {
      await notAdded(
        `heartbeat:\n  enabled: true\n  custom-instructions: "Look at\ntasks:\nfirst"\ntasks:\n- name: b\n  prompt: ${prompt}\n`,
      );
    }
  });

  it("does not write into such a text either when the file has no list", async () => {
    await notAdded(`heartbeat:\n  enabled: true\n  custom-instructions: "Look at\ntasks:\nfirst"\n`);
  });

  it("leaves the blank lines to a text that keeps them", async () => {
    const list = "- name: b\n  model: &a m\n  prompt: |+\n    one\n\n\n";
    await written(`tasks:\n${list}`, `${list}- name: ${NAME}\n`);
  });

  describe("when the file has a second rare form", () => {
    /** RealTimeX reads a list of one mapping there. */
    const last = "- name: y\n  prompt: q\n  skills: [ name: a ]\n";

    it.each([
      ["a dash", "-\n  name: t0\n"],
      ["a dash and a comment", "- # c\n  name: t0\n"],
      ["a dash and an anchor", "- &t\n  name: t0\n"],
    ])("writes the scout below a long text of a task that begins with only %s on its line", async (_name, start) => {
      const list = `tasks:\n${start}  prompt: "x\nwith \`y\`"\n  interval: 1h\n${last}`;
      for (const next of Object.values(await changes(list))) {
        const below = next?.replace(/^heartbeat:\n {2}enabled: true\n(?: {2}timezone: .*\n)?\n/, "");
        expect(below?.startsWith(list)).toBe(true);
        expect(below?.slice(list.length)).toMatch(/^\n?- name: snowball-seed-scout\n {2}executor: shell\n/);
      }
    });

    it.each([
      ["with an anchor", `- name: &s ${NAME}\n  prompt: p\n`],
      ["with an id of its own", `- name: &s ${NAME}\n  id: z\n  prompt: p\n`],
      ["below its key", `- name:\n    ${NAME}\n  prompt: p\n`],
      ["behind a key in quotes", `- "name": ${NAME}\n  prompt: p\n`],
      ["with an escape", '- name: "snowball\\x2dseed-scout"\n  prompt: p\n'],
      ["in braces, with an anchor", `- { name: &s ${NAME}, prompt: p }\n`],
      ["in braces over two lines", `- { name: ${NAME},\n    prompt: p }\n`],
    ])("adds no second scout beside one whose name is written %s", async (_name, item) => {
      for (const other of [last, "- name: y\n  prompt: Check this: the inbox\n"]) {
        await refused(`tasks:\n${item}${other}`);
      }
    });

    it.each([
      ["below a comment", `- name: x\n  id: # c\n    ${NAME}\n  prompt: p\n`],
      ["below its opening quote", `- name: x\n  id: "\n    ${NAME}"\n  prompt: p\n`],
      ["below its opening bracket", `- name: x\n  id: [\n    ${NAME} ]\n  prompt: p\n`],
      ["in braces, behind a text", `- { name: x, prompt: 'my id: 5', id: ${NAME} }\n`],
      ["in braces, behind another id", `- { name: x, prompt: p, runtime-options: { id: 5 }, id: ${NAME} }\n`],
      ["in braces, with an escape in the key", `- { name: x, prompt: p, "\\x69d": ${NAME} }\n`],
      ["in braces, merged", `- name: v\n  prompt: p\n  runtime-options: &m\n    id: ${NAME}\n- { name: x, <<: [*m], prompt: p }\n`],
    ])("changes nothing when another task has the name as its id: %s", async (_name, item) => {
      await refused(`tasks:\n${item}${last}`);
    });

    it.each([
      ["in braces", `- { name: x, id: x1, prompt: Run ${NAME} }\n`],
      ["with quotes in its name", `- name: "Say \\"hi\\""\n  prompt: Run ${NAME}\n`],
      ["with quotes and a # in its name", `- name: "Say \\"hi\\" # 1"\n  prompt: Run ${NAME}\n`],
      ["with a comment behind its id", `- name: x\n  id: x1 # not ${NAME}\n  prompt: p\n`],
    ])("adds the scout beside a task that only mentions it: %s", async (_name, item) => {
      await written(`tasks:\n${item}${last}`, item + last);
    });

    it.each([
      ["behind a question mark, below a colon", "? id\n  :\n    ID"],
      ["under an alias as its key", "cwd: &k id\n  *k : ID"],
      ["under a key with a tag, behind a question mark", "? !!str id\n  : ID"],
      ["under a key as text on its own line", "? |-\n    id\n  : ID"],
      ["merged from a list", "<<: [{ cwd: x }, { id: ID }]"],
      ["behind a tag, in quotes", 'id: !!str "ID"'],
    ])("sees the id of another task %s, with a comment between the tasks", async (_name, id) => {
      const list = (value: string) =>
        `tasks:\n- name: x\n  ${id.replace("ID", value)}\n  prompt: do\n  interval: 1h\n# later\n${next}`;
      for (const setting of ['heartbeat:\n  enabled: !!bool "true"\n', "heartbeat:\n  enabled: true\n  timezone: [UTC]\n"]) {
        await refused(setting + list(NAME));
        const other = setting + list("different");
        const [above, below] = other.split("# later\n");
        await written(other, above);
        await written(other, `# later\n${below}`);
      }
    });
  });

  describe("when RealTimeX rejects the file for a mistake", () => {
    const list = (lines: string) => `tasks:\n- name: a\n  ${lines}\n  interval: 1h\n${next}`;
    const old = `- name: ${NAME}\n  executor: shell\n  command: old.sh\n  interval: 1h\n`;

    it.each([
      ["a colon in a text", "prompt: Check this: the inbox", "at or above line 3: a text has a colon with a blank behind it."],
      ["a missing colon", "prompt Check", "at or above line 3: there is a text where RealTimeX expects a field such as `prompt:`."],
      ["a code fence", "prompt: p\n```", "at or above line 4: a line of a code fence (```) stands there, and RealTimeX reads it as a part of the settings or tasks. Remove the fence."],
      ["another code fence", "prompt: p\n  ~~~", "at or above line 4: a line of a code fence (~~~) stands there"],
      ["code marks in a text", "prompt: ```x```", "at or above line 3: a text begins with ```,"],
      ["a wrong indentation", "prompt: p\n   model: m", "at or above line 4: a text has a colon with a blank behind it."],
      ["a tab", "prompt: p\n\tmodel: m", "at or above line 4: a line is indented with a tab."],
      ["text behind quotes", 'prompt: "Check" the inbox', "at or above line 3: a text goes on behind a closing quote"],
      ["text behind braces", "prompt: {{X}} first", "at or above line 3: a text goes on behind a closing quote or bracket."],
      ["the same key twice", "prompt: p\n  prompt: q", "at or above line 4: the field `prompt` stands twice"],
      ["a second list", "prompt: p\ntasks:\n- name: c\n  prompt: p", "at or above line 4: the field `tasks` stands twice"],
      ["Markdown at the start", "prompt: **Be kind** to people", "at or above line 3: a text begins with `*`,"],
      ["an exclamation mark", "prompt: !important: now", "at or above line 3: a text begins with `!`,"],
      ["a backslash in quotes", 'prompt: "C:\\dir"', "at or above line 3: a text in double quotes has a backslash"],
      ["a quote left open", 'prompt: "Check', "at or above line 3: a quote opens there and isn't closed."],
      ["a bracket left open", "skills: [a\n  prompt: p", "at or above line 4: a list in brackets or braces is not right."],
      ["an unknown field", "prompt: p\n  description: x", "on line 4: RealTimeX doesn't know the field `description` of the task \"a\"."],
      ["no prompt", "model: m", 'on line 2: the task "a" has no `prompt`.'],
      ["cron and interval", "prompt: p\n  cron: 0 8 * * *", "on line 4: both `interval` and `cron` are set."],
      ["an interval in words", "prompt: p\n- name: c\n  prompt: p\n  interval: daily\n- name: d\n  prompt: p", "on line 6: `interval` of the task \"c\" must be"],
      ["two tasks with one name", "prompt: p\n- name: a\n  prompt: p", 'on line 4: a second task has the name "a",'],
      ["the scout's name as an id below", `prompt: a: b\n- name: c\n  id: ${NAME}`, "at or above line 3: "],
    ])("changes nothing, and says on which line the mistake is: %s", async (_name, lines, mistake) => {
      await rejected(list(lines), mistake);
      await rejected(`${list(lines)}${old}`, mistake);
      const further = (text: string, by: number) => text.replace(/line (\d+)/g, (_all, line) => `line ${Number(line) + by}`);
      await rejected(`# H\n\nheartbeat:\n  enabled: true\n${list(lines)}`, further(mistake, 4));
      if (!lines.includes("\ntasks:")) await rejected(`---\n${list(lines)}---\n\n# H\n`, further(mistake, 1));
      if (!lines.includes("\ntasks:")) await rejected(`---\nheartbeat:\n  enabled: true\n---\n\n${list(lines)}`, further(mistake, 5));
    });

    it("names the line of a slipped item, and of a wrong field above a comment", async () => {
      await rejected(
        "tasks:\n- name: a\n  skills:\n    - alpha\n- x\n    - beta\n  prompt: p\n",
        "at or above line 7: a text has a colon with a blank behind it. Put such a text in quotes, or correct the indentation if that line is a field of its own. That text begins on line 5.",
      );
      await rejected("tasks:\n- name: a\n  prmpt: p\n# x\n  cwd: /x\n", "on line 3: RealTimeX doesn't know the field `prmpt` of the task \"a\".");
    });

    it("names the line where a quote opens that closes in a task below", async () => {
      await refused(
        `tasks:\n- name: a\n  prompt: p\n  model: "m\n- name: b\n  prompt: p\n  "id": x\n`,
        "Look at line 4 first: a quote opens there, and the text in it looks like other fields.",
      );
    });

    it("doesn't say that it removed a scout which an open quote hides", async () => {
      const text = `tasks:\n- name: a\n  prompt: p\n  model: "m\n${old}  "id": x\n`;
      await refused(text, "Look at line 4 first: a quote opens there");
      expect(await CHANGES.remove(await workspace(text))).toMatchObject({
        error: expect.stringMatching(/^The scout is still in the file\. After the correction it can run on schedule again/),
      });
    });

    it("sees a mistake in the settings and in the text around the tasks", async () => {
      await rejected(`heartbeat:\n  enabled: true\n  every: daily\n${list("prompt: p")}`, "on line 3: `every` must be a time");
      await rejected(`heartbeat:\n  enabled: yes\n${list("prompt: p")}`, "on line 2: `enabled` must be `true` or `false`.");
      await rejected(`tasks:\n${next}\nProse without a heading.\n`, "at or above line 6: there is a text");
      await rejected(`tasks:\n-\n  prompt: >-\nsome text\n    hi\n  name: a\n`, "at or above line 4: there is a text");
      await rejected(
        `---\nheartbeat:\n  enabled: true\n---\n\n${list("prompt: p")}\n## T\n\n${list("prompt: p")}`,
        "on line 16: a second `tasks:` list begins.",
      );
      await rejected(`  tasks:\n    - name: b\n      prompt: p\n\ntasks:\n${old}`, "at or above line 5: ");
    });

    // The user can have indented the next task too far, or dropped its dash.
    it.each([
      ["one blank too deep", " - name: b\n   prompt: do b\n"],
      ["two blanks too deep", "  - name: b\n    prompt: do b\n"],
      ["without its dash", "  name: b\n  prompt: do b\n"],
      ["without its dash, at the start of the line", "name: b\nprompt: do b\n"],
    ])("deletes no task below the scout that stands %s", async (_name, item) => {
      await refused(`tasks:\n${old}${item}`);
      await refused(`tasks:\n${old}${item}${next}`);
      await refused(`---\ntasks:\n${old}${item}---\n`);
    });

    it("deletes no task that an open quote in the scout's entry holds, though RealTimeX accepts the file", async () => {
      const open = `- name: ${NAME}\n  executor: shell\n  command: "old.sh\n`;
      await refused(`tasks:\n${open}- name: b\n  prompt: say "\n  interval: 1h\n`, "which lines belong to the task");
    });

    it("deletes no task that stands too deep below a copy of the scout which RealTimeX doesn't read", async () => {
      const copy = `# later\n${old}  - name: c\n    prompt: p\n`;
      await refused(`tasks:\n${next}${copy}`, "which lines belong to the task");
      await rejected(`tasks:\n${next}  color: red\n${copy}`, "on line 5: RealTimeX doesn't know the field `color`");
    });

    it("mends a wrong field in the scout's own entry", async () => {
      for (const wrong of ["timeout: 5\n  cron: 0 8 * * *", "resume-session: maybe", "owner: x"]) {
        const list = `tasks:\n${next}${old}  ${wrong}\n`;
        await written(list, next);
        for (const change of Object.values(await changes(list))) expect(change).not.toContain(wrong);
      }
      // A line that no scout has can be the user's own text.
      await rejected(`tasks:\n${next}${old}  color: red\n`, "on line 9: RealTimeX doesn't know the field `color`");
      // A mistake in another task stays, so RealTimeX would still reject the file.
      await rejected(
        `tasks:\n${old}  color: red\n- name: b\n  prompt: p\n  shade: x\n`,
        "on line 9: RealTimeX doesn't know the field `shade` of the task \"b\".",
      );
    });

    it("mends front matter without settings only with the switch that a deploy adds", async () => {
      const text = `---\n# mine\n---\n\ntasks:\n${next}${old}`;
      for (const [change, after] of Object.entries(await changes(text))) {
        if (change.startsWith("deploy")) expect(after).toMatch(/^---\nheartbeat:\n {2}enabled: true\n[^]*# mine\n---\n/);
        else expect(after, change).toBeNull();
      }
    });
  });

  describe("when RealTimeX's two readers end the front matter at different lines", () => {
    const inTwoWays = (line: number) => `because RealTimeX reads line ${line} in two ways: as the end of the part`;
    const digest = (mark: string) =>
      `- name: digest\n  prompt: |\n    Write the digest.\n    ${mark}\n    Sign it.\n  interval: 1h\n`;
    const old = `- name: ${NAME}\n  executor: shell\n  command: old.sh\n  interval: 1h\n`;

    it.each([
      ["in a text", `---\ntasks:\n${digest("---")}---\n`, 6],
      ["in a text above the scout", `---\nheartbeat:\n  enabled: true\ntasks:\n${digest("---")}${old}---\n\n# H\n`, 8],
      ["in a text above a list below", `---\nmain-task:\n  prompt: |\n    a\n    ---\n    b\n---\n\ntasks:\n${next}`, 5],
      ["that closes it, but is indented", `---\ntasks:\n${next}  ---\n\n# H\n`, 6],
      ["with more behind it", `---\ntasks:\n${next}--- # end\n---\n`, 6],
      ["with a fourth dash, in quotes", `---\nheartbeat:\n  enabled: true\n  custom-instructions: "a\n---- b"\ntasks:\n${next}---\n`, 5],
      ["below blank lines at the top", `\n\n---\ntasks:\n${digest("---")}---\n`, 8],
    ])("changes nothing and names the line: a line %s", async (_name, text, line) => {
      for (const [change, after] of Object.entries(await changes(text, inTwoWays(line)))) expect(after, change).toBeNull();
    });

    it("still writes when only a text elsewhere has such a line", async () => {
      await written(`---\ntasks:\n${digest("***")}---\n\nText\n\n  ---\n\n--- x\n`, digest("***"));
      await written(`---\ntasks:\n${next}---  \n\n# H\n`, next);
      await written(`# H\n\n---\n\ntasks:\n${digest("---")}`, digest("---"));
      await written(`---\nheartbeat:\n  enabled: true\n---\n\ntasks:\n${digest("---")}`, digest("---"));
    });

    it("doesn't say whether the scout is there or runs when it stands below that line", async () => {
      const ws = await workspace(null);
      await ws.deploy();
      await ws.write(`---\nheartbeat:\n  enabled: true\ntasks:\n${digest("---")}${old}---\n`);
      expect(await CHANGES.remove(ws)).toMatchObject({
        error: expect.stringMatching(
          /^Signals can't tell whether the scout is still in the file\. If it is, it may still run on schedule\. Signals did not change/,
        ),
      });
      expect(await readSnowballSeedScoutDeployment(ws.env)).toMatchObject({ heartbeat: { state: "unreadable" } });
    });
  });

  describe("when RealTimeX's scheduler stops at a comment in front matter, because of an agent without quotes", () => {
    const first = "- name: a\n  prompt: p\n  interval: 1h\n";
    const below = "# later\n- name: c\n  agent: @claude\n  prompt: p\n  interval: 1h\n";
    const ON = "heartbeat:\n  enabled: true\n";
    const own = `- name: ${NAME}\n  executor: shell\n  command: old.sh\n  interval: 1h\n`;
    const deployed = async (text: string) => {
      const ws = await workspace(text);
      return { result: await ws.deploy(), text: await ws.read() };
    };

    it("adds no switch that would stop the task below", async () => {
      const { result, text } = await deployed(`---\ntasks:\n${first}${below}---\n`);
      expect(text).not.toContain("heartbeat:");
      expect(text).toContain(`${first}${below}`);
      expect(result).toMatchObject({ heartbeat: { state: "unreadable" } });
    });

    it("also not when the scout stands above it already", async () => {
      const { result, text } = await deployed(`---\ntasks:\n${own}${below}---\n`);
      expect(text).not.toContain("heartbeat:");
      expect(result).toMatchObject({ heartbeat: { state: "unreadable" } });
    });

    it("doesn't name a task that the switch doesn't start", async () => {
      // With a list of skills the scheduler stops there without a heartbeat setting too.
      const { result, text } = await deployed(`---\ntasks:\n${own}${first}  skills:\n    - x\n${below}---\n`);
      expect(text).toContain("heartbeat:\n  enabled: true\n");
      expect(result).toMatchObject({ heartbeat: { state: "switched_on", alsoSwitchedOn: ["a"] } });
    });

    it("puts the scout above that comment", async () => {
      const { result, text } = await deployed(`---\n${ON}tasks:\n${first}${below}---\n`);
      expect(text.indexOf(NAME)).toBeLessThan(text.indexOf("# later"));
      expect(text).toContain(`${first}${below}`);
      expect(result).toMatchObject({ heartbeat: { state: "on" } });
    });

    it("does not say on for a scout that stands below it", async () => {
      const { result } = await deployed(`---\n${ON}tasks:\n${first}# mine\n${own}${below}---\n`);
      expect(result).toMatchObject({ heartbeat: { state: "no_task" } });
    });

    it.each([
      ["before its prompt", "- name: a\n  interval: 1h\n# interval: 2h\n  prompt: Hi\n"],
      ["behind its name", "- name: a\n# off\n  prompt: Hi\n  interval: 1h\n"],
    ])("goes last when the comment cuts the first task %s, because the scheduler reads on", async (_label, cut) => {
      const list = `${cut}- name: b\n  agent: @x\n  prompt: p\n  interval: 2h\n`;
      for (const [change, after] of Object.entries(await changes(`---\n${ON}tasks:\n${list}---\n`))) {
        expect(after, change).toContain(list);
        expect(after?.indexOf(NAME), change).toBeGreaterThan(after?.indexOf("name: b") ?? 0);
      }
    });

    it("goes last as usual when the scheduler reads on", async () => {
      for (const list of [`${first}${below.replace("@claude", '"@claude"')}`, below, `${first.replace("  prompt", "  agent: @x\n  prompt")}${below}`]) {
        const { result, text } = await deployed(`---\n${ON}tasks:\n${list}---\n`);
        expect(text.indexOf(NAME)).toBeGreaterThan(text.indexOf("name: c"));
        expect(result).toMatchObject({ heartbeat: { state: "on" } });
      }
    });
  });

  it.each([
    ["below a heartbeat setting", `heartbeat:\n  enabled: true\nasks:\n- name: ${NAME}\n  command: x\n`],
    ["in front matter", `---\nasks:\n- name: ${NAME}\n  command: x\n---\n`],
    ["below an indented block", `  tasks:\n  - name: b\n    prompt: p\n  asks:\n  - name: ${NAME}\n    command: x\n`],
  ])("doesn't say that it removed a scout under a key with a slip: %s", async (_name, text) => {
    await rejected(text, "on line ");
    expect(await CHANGES.remove(await workspace(text))).toMatchObject({
      error: expect.stringMatching(/^Signals can't tell whether the scout is still in the file\. If it is, it can run on schedule again/),
    });
    // Without the scout a removal has nothing to do.
    await rejected(text.replace(NAME, "other"), "on line ");
  });

  describe("when a `main-task:` line stands above the tasks", () => {
    // With front matter of its own above them, RealTimeX's scheduler reads the tasks line by line:
    // without lists, and a text in quotes only up to the end of its first line.
    const TASKS = {
      "a list of skills": "- name: a\n  prompt: Hi\n  interval: 1h\n  skills:\n    - mail\n",
      "runtime options": "- name: a\n  prompt: Hi\n  interval: 1h\n  runtime-options:\n    effort: high\n",
      "a prompt in quotes over two lines": '- name: a\n  prompt: "One\n    two"\n  interval: 1h\n  skills: [mail]\n',
      "another first field than its name": "- prompt: Hi\n  name: a\n  interval: 1h\n  skills:\n    - mail\n",
    };

    it.each(Object.entries(TASKS))("puts the switch directly above it, with %s", async (_label, task) => {
      for (const key of ["main-task", "mainTask"]) {
        const above = "# Plan\n\nSome words.\n\n";
        const main = `${key}:\n  prompt: hi\n\n`;
        const ws = await workspace(`${above}${main}tasks:\n${task}`);
        expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "switched_on", alsoSwitchedOn: ["a"] } });
        const text = await ws.read();
        expect(text.startsWith(`${above}${MAPPING}\n${main}tasks:\n${task}`)).toBe(true);
        expect(text).toContain(`- name: ${NAME}\n`);

        for (const change of ["pause", "remove"]) {
          expect(await CHANGES[change](ws), change).toMatchObject({ success: true });
          expect(await ws.read(), change).toBe(text.replace("interval: 4h", "interval: disabled"));
        }
      }
    });
  });

  describe("when an edit would change another task for RealTimeX's scheduler", () => {
    // It reads a file line by line when it finds neither a heartbeat setting nor a list of skills or
    // options. It then keeps only the first line of this prompt, and drops lists.
    const LONG = '- name: a\n  prompt: "One\n    two"\n  interval: 1h\n';
    const SKILLS = "  skills:\n    - mail\n";
    const UNNAMED = "- prompt: Hi\n  name: a\n  interval: 1h\n";
    const own = (more = "") => `- name: ${NAME}\n  executor: shell\n  command: old.sh\n  interval: 1h\n${more}`;
    const PAUSE_BY_HAND = "To pause the scout all the same, write `interval: disabled` into its entry in the file, in place of its `interval` or `cron`.";

    it.each([
      ["a task that doesn't begin with its name", `mainTask: a\n# Tasks\ntasks:\n${UNNAMED}${SKILLS}`],
      ["a prompt over two lines", `mainTask: a\n# Tasks\ntasks:\n${LONG}${SKILLS}`],
      ["the same with a byte order mark", `\uFEFF# Plan\n\nmainTask: a\n# Tasks\ntasks:\n${LONG}${SKILLS}`],
      ["a list of skills in front matter", `---\n# c\ntasks:\n- name: a\n  prompt: Hi\n  interval: 1h\n${SKILLS}# d\n- name: b\n  agent: @x\n  prompt: p\n  interval: 1h\n---\n`],
    ])("deploys without the switch: %s", async (_label, text) => {
      const ws = await workspace(text);
      const result = await ws.deploy();
      expect(result).toMatchObject({ heartbeat: { state: "unreadable" } });
      expect(result).not.toMatchObject({ heartbeat: { alsoSwitchedOn: [expect.anything()] } });
      const after = await ws.read();
      expect(after).not.toContain("heartbeat:");
      expect(after).toContain(NAME);
      expect(after).toContain(text.slice(text.indexOf("tasks:") + 7, text.indexOf(SKILLS) + SKILLS.length));
    });

    it("pauses and removes a scout with skills of its own when the task beside it stays whole", async () => {
      for (const prompt of ["Hi", "|\n    One\n\n    two"]) {
        const other = `- name: a\n  prompt: ${prompt}\n  interval: 1h\n`;
        for (const [change, after] of Object.entries(await changes(`tasks:\n${own(SKILLS)}${other}`))) {
          expect(after, change).toContain(other);
          expect(after, change).not.toContain("skills:");
        }
      }
    });

    it.each([
      ["read the task \"a\" differently", LONG],
      ["no longer find the task \"a\"", UNNAMED],
    ])("refuses to pause or remove it when the scheduler would then %s, and says what helps", async (effect, other) => {
      const text = `tasks:\n${own(SKILLS)}${other}`;
      const refusal = `Signals did not change HEARTBEAT.md, because RealTimeX's scheduler would then ${effect}. ${PAUSE_BY_HAND}`;
      for (const change of ["pause", "remove"]) {
        const ws = await workspace(text);
        expect(await CHANGES[change](ws), change).toMatchObject({ success: false, error: expect.stringContaining(refusal) });
        expect(await ws.read(), change).toBe(text);
      }
      // A deploy adds the setting, with which the scheduler reads every field.
      const ws = await workspace(text);
      expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "switched_on", alsoSwitchedOn: ["a"] } });
      expect(await CHANGES.pause(ws)).toMatchObject({ success: true });
      expect(await ws.read()).toContain(other);
    });

    it.each([
      ["line 1, which begins with `mainTask:`,", "mainTask: a\n", "\n## Tasks\n\n"],
      ["lines 1 to 2, the entry `mainTask:`,", "mainTask:\n  prompt: hi\n", "\n## Tasks\n\n"],
    ])("names %s when a deploy works without it", async (what, main, between) => {
      const list = `tasks:\n${own(SKILLS)}${UNNAMED}`;
      const ws = await workspace(`${main}${between}${list}`);
      expect(await ws.deploy(true, false)).toMatchObject({
        errorCode: "unsupported_heartbeat",
        error: expect.stringContaining(`no longer find the task "a". Take ${what} out of the file, then try again.`),
      });
      expect(await ws.read()).toBe(`${main}${between}${list}`);
      await ws.write(`${between}${list}`);
      expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "switched_on", alsoSwitchedOn: ["a"] } });
    });

    it("names the line with # when a deploy works without it", async () => {
      const lines = ["---", "heartbeat:", "  enabled: true", "tasks:", ...own().trimEnd().split("\n").slice(0, 3)];
      const text = [...lines, "  interval: disabled", "  agent: @bob", "# off", "- name: a", "  prompt: |", "    x", "    --- b", "  interval: 1h", "  agent: @bob", "---", ""].join("\n");
      const ws = await workspace(text);
      const result = await ws.deploy(true, false);
      expect(result).toMatchObject({ error: expect.stringContaining('find the task "a". Take line 10, which begins with `#`, out of the file') });
      await ws.write(text.replace("# off\n", ""));
      expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "on" } });
    });

    describe("a task that the scheduler finds only after the edit", () => {
      // The agent without quotes keeps the scheduler from the YAML, so it stops at a line with #.
      const file = (field: string) =>
        `---\ntasks:\n${own()}# later\n  runtime-options:\n    effort: high\n- name: a\n  prompt: Hi\n${field}  agent: claude\n# --- off\nheartbeat:\n  enabled: true\n  agent: @claude\n---\n`;

      it("must not start with a part of it read wrongly", async () => {
        const text = file("  cron: 0 9 * * *\n");
        for (const change of ["deploy", "pause", "remove"]) {
          const ws = await workspace(text);
          expect(await CHANGES[change](ws), change).toMatchObject({
            error: expect.stringContaining('would then start the task "a", which it doesn\'t find now, and read it wrongly.'),
          });
          expect(await ws.read(), change).toBe(text);
        }
      });

      it("may be read wrongly when only somebody can start it", async () => {
        for (const [change, after] of Object.entries(await changes(file("  interval: disabled\n")))) {
          expect(after, change).toContain("- name: a\n");
        }
      });

      it("may start with a comment behind its text", async () => {
        const list = 'tasks:\n\n- name: a\n  prompt: read # c\n  cron: "0 9 * * *"\n';
        const ws = await workspace(`\uFEFF${list}`);
        expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "switched_on", alsoSwitchedOn: ["a"] } });
        expect(await ws.read()).toContain(list);
      });

      it("but not behind its interval", async () => {
        const text = "heartbeat:\n  enabled: false\nmainTask: x\n# Tasks\ntasks: # mine\n- name: a\n  prompt: Hi\n  interval: 1h # c\n";
        const ws = await workspace(text);
        expect(await ws.deploy(false)).toMatchObject({ success: true });
        expect(await ws.read()).toContain(text);
      });
    });

    it("leaves a comment behind `tasks:` where moving it would do that", async () => {
      for (const change of ["pause", "remove"]) {
        const ws = await workspace(`tasks: # mine\n${own()}${LONG}`);
        expect(await CHANGES[change](ws), change).toMatchObject({ success: true });
        expect(await ws.read(), change).toContain("tasks: # mine\n");
        expect(await ws.read(), change).toContain(LONG);
      }
    });
  });

  describe("which lines are the scout's own", () => {
    const own = `- name: ${NAME}\n  executor: shell\n  command: old.sh\n  interval: 1h\n`;
    const BRIEFS = "- name: a\n  prompt: p\n  interval: 24h # daily\n";

    it.each([
      ["notes with `key:` lines", "\n## Notes\n\n  Goal: find leads\n  Tone: friendly\n\nMore text.\n"],
      ["notes that go deeper", "\n## Rules\n\n    - never send mail\n    Owner: Anna\n"],
      ["notes directly below", "# x\n  Goal: find leads\n"],
      ["an indented list", "\n## Backup\n\n  tasks:\n    - name: weekly\n      prompt: w\n      interval: 7d\n"],
    ])("not %s below a copy that RealTimeX doesn't read", async (_label, notes) => {
      for (const [change, after] of Object.entries(await changes(`# H\n\ntasks:\n${BRIEFS}\n# from Signals\n${own}${notes}`))) {
        expect(after, change).toContain(notes.trimStart());
        expect(after, change).toContain(BRIEFS);
        expect(after, change).toContain("# from Signals\n");
        expect(after?.match(/- name: snowball-seed-scout/g), change).toHaveLength(1);
      }
    });

    it("changes nothing when a line below could belong to it", async () => {
      for (const line of ["  Goal: find leads\n", "\n  Goal: find leads\n", "    more\n"]) {
        await refused(`tasks:\n${BRIEFS}\n# from Signals\n${own}${line}`, "which lines belong to the task");
      }
    });

    it.each([
      ["a comment", `${NAME} # do not remove`],
      ["more blanks before the comment", `${NAME}   # mine`],
      ["quotes", `"${NAME}"`],
      ["quotes and a comment", `"${NAME}" # mine`],
      ["a tab and a comment", `${NAME}\t# mine`],
    ])("the entry whose name is written with %s", async (_label, name) => {
      const entry = own.replace(NAME, name);
      const other = '- name: b\n  prompt: "One\n    two"\n  interval: 24h # daily\n';
      for (const setting of ["", MAPPING, `---\n${MAPPING}---\n\n`]) {
        for (const list of [`${entry}${BRIEFS}`, `${BRIEFS}${entry}`, `${entry}${other}`]) {
          const kept = list.includes(other) ? other : BRIEFS;
          const text = `${setting}tasks:\n${list}`;
          const ws = await workspace(text);
          await ws.deploy();
          const deployed = await ws.read();
          expect(readHeartbeatSwitch(deployed, NAME), text).toBe("on");
          for (const [change, after] of Object.entries(await changes(text))) {
            expect(after, `${change} ${text}`).toContain(kept);
            expect(after?.match(/^- name: /gm), `${change} ${text}`).toHaveLength(2);
            expect(after?.match(/^- name: snowball-seed-scout$/gm), `${change} ${text}`).toHaveLength(1);
          }
          if (setting !== "") expect(readHeartbeatSwitch(text, NAME), text).toBe("on");
        }
      }
    });

    it("whose times stay its own, although the scheduler goes line by line", async () => {
      // Below `t2` it would take the interval of `t3`, which doesn't begin with its name, and at the
      // end that of the indented line.
      const others = "- name: t2\n  prompt: |\n    a\n    - name: z\n      interval: 1h\n  cron: 0 9 * * *\n- id: x\n  name: t3\n  prompt: p\n  interval: 1h\n\n# x\n  interval: 1h\n";
      for (const change of ["pause", "remove"]) {
        const ws = await workspace(`main-task: x\ntasks:\n${others}`);
        expect(await CHANGES[change](ws), change).toMatchObject({ success: true });
        const after = await ws.read();
        expect(after, change).toContain(others);
        expect(readSchedule(after)?.find((one) => one.name === NAME), change).toMatchObject({ interval: "disabled", cron: null });
      }
    });

    it("but not another task that only looks like it", async () => {
      for (const name of [`${NAME}-2 # x`, `"${NAME} # x"`, "Snowball-Seed-Scout", `${NAME}#x`]) {
        const other = own.replace(NAME, name);
        for (const [change, after] of Object.entries(await changes(`tasks:\n${other}${BRIEFS}`))) {
          expect(after, change).toContain(other);
          expect(after, change).toContain(BRIEFS);
        }
      }
    });
  });

  describe("when the scheduler finds tasks in a second list", () => {
    const MINE = "- name: morning-brief\n  prompt: p\n  interval: 24h\n";
    const own = `- name: ${NAME}\n  executor: shell\n  command: old.sh\n  interval: 1h\n`;

    it.each([
      ["an empty list", "tasks: []\n"],
      ["an empty list with a comment", "tasks: [] # none\n"],
    ])("below %s, loses none and says what helps", async (_label, first) => {
      const text = `# H\n\n${first}\n## Mine\n\ntasks:\n${MINE}`;
      const says = 'would then no longer find the task "morning-brief".';
      await refused(text, says);
      const ws = await workspace(text);
      expect(await ws.deploy(true, false)).toMatchObject({
        error: expect.stringContaining(`${says} Take line 3, the empty \`tasks:\` list, out of the file, then try again.`),
      });
      await ws.write(text.replace(first, ""));
      expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "switched_on", alsoSwitchedOn: ["morning-brief"] } });
    });

    it("below a comment behind the key, loses none", async () => {
      for (const mine of ["", own]) {
        const text = `# H\n\ntasks: # Signals\n${mine}\n## Mine\n\ntasks:\n${MINE}`;
        expect(readSchedule(text)?.map((one) => one.name)).toEqual(["morning-brief"]);
        for (const [change, after] of Object.entries(await changes(text))) {
          if (after !== null) expect(readSchedule(after)?.map((one) => one.name), change).toContain("morning-brief");
        }
        // The scheduler doesn't find the scout there, so a deploy must not say that it runs.
        const ws = await workspace(text);
        const result = await CHANGES.deploy(ws);
        if (result.success) expect(result).toMatchObject({ heartbeat: { state: "unreadable" } });
      }
    });
  });

  it("advises to take a line out only when every other task then stays as the whole file has it", async () => {
    // Without the line with # the pause works, but the scheduler then takes `t1 # n` for the name.
    const text = `---\n\n## Tasks\n\ntasks: # mine\n  # deep\n- name: t1 # n\n  prompt: read # c\n  interval: 1d2h\n  timeout: 600\n  agentProvider: y\n\n# off\n\n- name: "${NAME}"\n  executor: shell\n  command: old.sh\n  cron: "0 8 * * *"\n  skills: [a, b]\n  agent: @claude\n- name: t3\n  prompt: "interval: 5m"\n  interval: 1h\n  thread-slug: s3\n  prompt-artifact-category: news\n  skills: mail, web\n\n---`;
    const ws = await workspace(text);
    const { error } = (await CHANGES.pause(ws)) as { error?: string };
    expect(error).toContain("because RealTimeX's scheduler would then");
    expect(error).not.toContain("Take line");
    expect(await ws.read()).toBe(text);
  });

  it("looks for no advice in a very large file, because each try reads it whole", async () => {
    const other = '- name: a\n  prompt: "One\n    two"\n  interval: 1h\n';
    const own = `- name: ${NAME}\n  executor: shell\n  command: old.sh\n  interval: 1h\n  skills:\n    - mail\n`;
    const text = `tasks:\n${own}${other}`;
    const says = "Signals did not change HEARTBEAT.md, because RealTimeX's scheduler would then read the task \"a\" differently.";
    for (const [notes, isAdvised] of [["", true], [`\n## Notes\n\n${"Some text.\n".repeat(20_000)}`, false]] as const) {
      const ws = await workspace(text + notes);
      const { error } = (await CHANGES.pause(ws)) as { error?: string };
      if (isAdvised) expect(error).toContain(`${says} To pause the scout all the same`);
      else expect(error?.endsWith(says)).toBe(true);
      expect(await ws.read()).toBe(text + notes);
    }
  });

  describe("when RealTimeX runs the scout above a line with #", () => {
    const entry = (more = "") => `- name: ${NAME}\n  executor: shell\n  command: bash x.sh\n  interval: 2h\n${more}`;
    const head = "heartbeat:\n  enabled: true\ntasks:\n";

    it.each([
      ["has a line too deep", "    cwd: x\n"],
      ["has a field twice", "  interval: 1h\n"],
      ["holds another task", '  cwd: "x\n- name: b\n  prompt: say "\n'],
    ])("pauses and removes it when an old copy below %s, and leaves that copy", async (_name, more) => {
      const below = `# Old\n${entry(more)}`;
      for (const [change, after] of Object.entries(await changes(`${head}${entry()}\n${below}`))) {
        expect(after, change).toContain(below);
        expect(after, change).toContain(`${head}- name: ${NAME}\n`);
        expect(after?.split("# Old")[0], change).not.toContain("x.sh");
        const isStopped = /^(?:pause|remove)/.test(change);
        expect(/interval: disabled\n/.test(after?.split("# Old")[0] ?? ""), change).toBe(isStopped);
      }
    });

    it("can be paused after a deploy above such a copy", async () => {
      const ws = await workspace(`${head}# - name: news\n  prompt: read\n${entry("    cwd: x\n")}`);
      await ws.deploy();
      expect(await ws.read()).toContain("    cwd: x\n");
      for (const change of ["pause", "deploy", "remove"]) {
        expect(await CHANGES[change](ws), change).toMatchObject({ success: true });
      }
      expect((await ws.read()).split("# - name: news")[0]).toContain("interval: disabled\n");
    });

    it("still takes away a copy below that is right by itself", async () => {
      for (const after of Object.values(await changes(`${head}${entry()}\n# Old\n${entry()}`))) {
        expect(after?.split(NAME)).toHaveLength(2 + (after?.split("snowball-seed-scout/").length ?? 1) - 1);
      }
    });
  });

  describe("what the user is told when nothing was changed", () => {
    const old = `- name: ${NAME}\n  executor: shell\n  command: old.sh\n  interval: 1h\n`;
    const broken = `heartbeat:\n  enabled: true\ntasks:\n${old}- name: a\n  prompt: Check this: the inbox\n`;
    const because = (line: number) =>
      `because RealTimeX rejects the file. There is a mistake at or above line ${line}: a text has a colon with a blank behind it. Put such a text in quotes, or correct the indentation if that line is a field of its own. Current versions of RealTimeX start no task from this file on schedule until the mistake is corrected. Correct it, then try again.`;
    const reason = (line = 9) => `Signals did not change HEARTBEAT.md, ${because(line)}`;
    const STILL = "The scout is still in the file.";
    const LATER = "After the correction it can run on schedule again, so pause or remove it then.";
    const error = async (text: string, change: string) => {
      const ws = await workspace(text);
      const result = await CHANGES[change](ws);
      expect(await ws.read()).toBe(text);
      return (result as { error?: string }).error;
    };

    it("names the mistake, and first that the scout is still there when it was to stop", async () => {
      expect(await error(broken, "deploy")).toBe(reason());
      expect(await error(broken, "pause")).toBe(`${STILL} ${LATER} ${reason()}`);
      expect(await error(broken, "remove")).toBe(`${STILL} ${LATER} ${reason()}`);
    });

    it("does not say that the scout is there when it can't be found", async () => {
      expect(await error(broken.replace(old, ""), "remove")).toBe(
        `Signals can't tell whether the scout is still in the file. If it is, it can run on schedule again after the correction, so pause or remove it then. ${reason(5)}`,
      );
    });

    it("asks for no correction of a form that RealTimeX may accept", async () => {
      const text = `tasks:\n${old}- name: b\n  prompt: p\n  model: !!binary aGk=\n`;
      const cannot = /^Signals did not change HEARTBEAT.md, because it can't read one of the forms in it, /;
      expect(await error(text, "deploy")).toMatch(cannot);
      const paused = await error(text, "pause");
      expect(paused?.startsWith(`${STILL} Signals did not change`)).toBe(true);
      expect(paused).not.toContain("mistake");
    });

    it("saves no settings, and says so", async () => {
      const ws = await workspace(null);
      await ws.deploy();
      const text = `${await ws.read()}- name: a\n  prompt: Check this: the inbox\n`;
      await ws.write(text);
      const file = join(ws.env.STORAGE_DIR, "working-data", "signals", scoutConfigRelativePath());
      const before = await readFile(file, "utf8");
      const line = text.split("\n").length - 1;
      const settings = { ...config.config, max_new_urls: 7 };
      const save = (enabled: boolean) =>
        saveSnowballSeedScoutSettings({ templateId: "tpl-1", config: { ...settings, enabled } }, ws.env);
      expect(await save(true)).toMatchObject({
        success: false,
        errorCode: "unsupported_heartbeat",
        error: `The settings were not saved. ${reason(line)}`,
      });
      expect(await save(false)).toMatchObject({ error: `${STILL} ${LATER} The settings were not saved. ${reason(line)}` });
      expect(await ws.read()).toBe(text);
      expect(await readFile(file, "utf8")).toBe(before);

      // The page names the same mistake when it is opened.
      expect(await readSnowballSeedScoutDeployment(ws.env)).toMatchObject({
        heartbeat: {
          state: "unreadable",
          notes: [
            `RealTimeX rejects HEARTBEAT.md. ${reason(line).replace(/^.*?rejects the file\. /, "").replace(" Correct it, then try again.", "")}`,
            APPROVAL,
          ],
        },
      });
      await ws.write(text.replace("prompt: Check this: the inbox", "prompt: p\n  color: red"));
      expect(await readSnowballSeedScoutDeployment(ws.env)).toMatchObject({
        heartbeat: {
          state: "unreadable",
          notes: [
            `RealTimeX rejects HEARTBEAT.md. There is a mistake on line ${line + 1}: RealTimeX doesn't know the field \`color\` of the task "a". Current versions of RealTimeX start no task from this file on schedule until the mistake is corrected.`,
            APPROVAL,
          ],
        },
      });
      await ws.write(text.replace("Check this: the inbox", "&p Check\n  model: !!binary aGk="));
      expect(await readSnowballSeedScoutDeployment(ws.env)).toMatchObject({
        heartbeat: {
          state: "unreadable",
          notes: [
            "Signals can't tell from HEARTBEAT.md whether the scout runs by itself, and it doesn't switch the heartbeat on there. You can check it in the workspace's settings in RealTimeX.",
            APPROVAL,
          ],
        },
      });
    });
  });

  it.each([
    ["a text with a # line", "  command: |\n    one\n    # two\n"],
    ["a text with a # line above others", "  prompt: |\n    one\n    # two\n    three\n"],
    ["a list with a comment", "  skills:\n    - x\n    # c\n    - z\n"],
    ["a list with a blank line", "  skills:\n    - x\n\n    - z\n"],
  ])("replaces the scout's own entry whole when it ends in %s", async (_name, end) => {
    const old = `- name: ${NAME}\n  executor: shell\n  interval: 1h\n${end.includes("command") ? "" : "  command: old.sh\n"}${end}`;
    for (const list of [`${old}${next}`, `${next}${old}`]) {
      await written(`tasks:\n${list}`, next);
      for (const change of Object.values(await changes(`tasks:\n${list}`))) {
        expect(change).not.toMatch(/old\.sh|\bone|three|- [xz]\n/);
      }
    }
  });

  it.each(Object.entries(RARE_FORMS))("still writes beside a rare form that RealTimeX reads: %s", async (_name, form) => {
    const isSetting = /^[a-z]/.test(form);
    const text = isSetting
      ? `${form}tasks:\n- name: z\n  prompt: p\n`
      : `heartbeat:\n  enabled: true\ntasks:\n${form}- name: z\n  prompt: p\n`;
    await written(text, form);
  });

  it("doesn't fail when aliases nest too deep or a text has too many blank lines", async () => {
    const list = "tasks:\n- name: b\n  prompt: p\n  skills:\n    - &a0 x\n";
    const nested = Array.from({ length: 40 }, (_one, at) => `    - &a${at + 1} ${"[".repeat(90)}*a${at} ${"]".repeat(90)}\n`);
    await refused(`${list}${nested.join("")}`, "it can't read one of the forms in it");
    const long = `${list}  model: &p |\n    a\n${"\n".repeat(150_000)}    b\n`;
    for (const after of Object.values(await changes(long))) expect(after?.includes(long)).toBe(true);
  });

  describe("a heartbeat setting under a key in another form", () => {
    const list = "tasks:\n- name: b\n  prompt: p\n  interval: 1h\n";
    /** Deploy, then save the settings: neither adds a switch or touches the setting. */
    const staysOff = async (before: string, states = ["off"]) => {
      for (const eol of ["\n", "\r\n"]) {
        const text = before.replace(/\n/g, eol);
        const ws = await workspace(text);
        const saveSettings = () =>
          saveSnowballSeedScoutSettings({ templateId: "tpl-1", config: config.config }, ws.env);
        for (const run of [ws.deploy, saveSettings]) {
          const result = await run();
          expect(result.success).toBe(true);
          const { heartbeat } = result as { heartbeat?: { state: string } };
          expect(states).toContain(heartbeat?.state);
          const after = await ws.read();
          expect(after.startsWith(text)).toBe(true);
          expect(after.slice(text.length)).not.toContain("heartbeat:");
        }
      }
    };

    it.each([
      ["in quotes", '"heartbeat":'],
      ["in single quotes", "'heartbeat' :"],
      ["behind an anchor", "&h heartbeat:"],
      ["behind a tag", "!!str heartbeat:"],
      ["behind a question mark", "? heartbeat\n:"],
      ["with an escape", '"heart\\x62eat":'],
    ])("is not switched on or replaced when the key is written %s", async (_name, key) => {
      for (const value of ["enabled: false", 'enabled: true\n  active-hours: { start: "08:00" }', "enabled: false\n  every: [30m]"]) {
        const setting = `${key}\n  ${value}\n`;
        const states = [value.includes("true") ? "on" : "off"];
        await staysOff(`main-task: x\n${setting}${list}`, states);
        // On the first line RealTimeX doesn't take it for the setting, but then nor for a mistake.
        await staysOff(`${setting}${list}`, [...states, "unreadable"]);
        // No switch can be added, so the empty front matter stays a mistake.
        await rejected(`---\n# c\n---\n\n${setting}${list}`, "on line 1: a part begins with `---` that has no settings in it.");
      }
    });

    it("is named as RealTimeX reads it when Signals can read the file", async () => {
      await staysOff(`main-task: x\n"heart\\u0062eat":\n  enabled: false\n${list}`, ["off"]);
      await staysOff(`main-task: x\n"heartbeat":\n  enabled: true\n${list}`, ["on"]);
      // The dialog says the same when it is opened again.
      for (const [enabled, state] of [["true", "on"], ["false", "off"]]) {
        const ws = await workspace(`---\n"heart\\u0062eat":\n  enabled: ${enabled}\n${list}---\n`);
        expect(await ws.deploy()).toMatchObject({ heartbeat: { state } });
        expect(readHeartbeatSwitch(await ws.read(), NAME)).toBe(state);
      }
    });

    it("also not in an indented block above the list", async () => {
      for (const more of ["", "    every: [30m]\n"]) {
        await staysOff(`  main-task: x\n  &h heartbeat:\n    enabled: false\n${more}\n## T\n\n${list}`);
      }
    });

    it("also not in a merged mapping or under an alias", async () => {
      for (const last of [list, `${list}  skills: [ name: a ]\n`]) {
        await staysOff(`main-task: x\n<<: { heartbeat: { enabled: false } }\n${last}`);
        await staysOff(`main-task: &k heartbeat\n*k :\n  enabled: false\n${last}`);
      }
    });

    it.each(['{ "enabled": false }', '\n  "enabled": false', "\n  enabled: &e false", "&m\n  enabled: false", '\n  "en\\x61bled": false'])(
      "is not switched on below a heading when it says %j",
      async (value) => {
        const text = `${list}\n## Later\n\nheartbeat: ${value}\n`;
        const ws = await workspace(text);
        expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "unreadable" } });
        expect((await ws.read()).match(/^heartbeat:/gm)).toHaveLength(1);
      },
    );

    it("is not overridden where RealTimeX only looks for its hours", async () => {
      const setting = 'enabled: true\n  active-hours: { start: "08:00", end: "18:00" }\n';
      for (const key of ["heartbeat:", "heartbeat: # mine", "Heartbeat:", '"heartbeat":']) {
        const ws = await workspace(`${list}\n## Later\n\n${key}\n  ${setting}`);
        expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "unreadable" } });
        expect((await ws.read()).match(/enabled:/g)).toHaveLength(1);
        // The dialog doesn't say that there is none.
        expect(readHeartbeatSwitch(await ws.read(), NAME)).toBe("unreadable");
      }
    });

    it("is not overridden when it is only a word, an alias, or behind an anchor", async () => {
      for (const value of ["off", "false # for now", '"no"', "*pause", "&h { every: 1h }", "!!map"]) {
        const ws = await workspace(`${list}\n## Later\n\nheartbeat: ${value}\n`);
        expect(await ws.deploy(), value).toMatchObject({ heartbeat: { state: "unreadable" } });
        expect((await ws.read()).match(/^heartbeat:.*/gm)).toEqual([`heartbeat: ${value}`]);
      }
    });

    it("also not under a key that RealTimeX rejects", async () => {
      await rejected(`main-task: x\nHeartbeat:\n  enabled: false\n${list}`, "on line 2: RealTimeX doesn't know the field `Heartbeat` there.");
      await staysOff(`Heartbeat:\n  enabled: false\n${list}`, ["off"]);
      await staysOff(`main-task: x\n"heartbeat":\n  enabled: !!bool "false"\n${list}`);
    });

    it("doesn't keep the switch out of a file with ordinary Markdown", async () => {
      const lines = [
        "**Mission** : find leads", "*Note* : later", "* Goal : ten a day", "***Both*** : x", "? Who answers", "> heartbeat: daily",
        "`heartbeat` : see below", "[heartbeat]: https://example.com", "| heartbeat : | x |", '"Quoted" : x', "The heartbeat : x", "Heartbeat: daily at 8", "Heartbeat: *often*", "Heartbeat:\n\nThe scout runs.", "Heartbeat:\n\n- check mail", "- heartbeat: x", "1. heartbeat : x", "__Bold__ : x", "!important : x",
      ];
      for (const line of [...lines, lines.join("\n\n")]) {
        for (const text of [`# Heartbeat\n\n${line}\n\n${list}`, `${list}\n## Notes\n\n${line}\n`]) {
          const ws = await workspace(text);
          expect(await ws.deploy(), text).toMatchObject({ heartbeat: { state: "switched_on" } });
        }
      }
    });

    it("still adds the switch when a text only looks like one", async () => {
      const ws = await workspace(`tasks:\n- name: b\n  prompt: |\n    "heartbeat": off\n    ? what\n  interval: 1h\n`);
      expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "switched_on" } });
    });
  });

  it("adds no switch above an indented block with a key like the setting", async () => {
    const text = "  main-task: x\n  Heartbeat:\n    enabled: false\n\n## T\n\ntasks:\n- name: b\n  prompt: p\n  interval: 1h\n";
    await rejected(text, "on line 2: RealTimeX doesn't know the field `Heartbeat` there.");
  });

  it("changes nothing when aliases stand for more than the file may hold", () => {
    const scout = { name: "scout", executor: "shell" as const, command: "echo s", interval: "4h" };
    let values = "    a0: &a0 [x, x]\n";
    for (let at = 1; at < 60; at += 1) values += `    a${at}: &a${at} [*a${at - 1}, *a${at - 1}]\n`;
    const text = `tasks:\n- name: b\n  prompt: p\n  runtime-options:\n${values}`;
    expect(() => deployHeartbeatShellTask(text, scout, "UTC")).toThrow("did not change HEARTBEAT.md");
  });
});
