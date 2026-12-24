import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { deployHeartbeatShellTask, heartbeatTimeZone } from "@/lib/rtx/heartbeat-task-block";
import {
  buildSnowballSeedScoutDeployConfig,
  buildSnowballSeedScoutTemplateConfig,
  readSnowballSeedScoutConfig,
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
    deploy: async (enabled = true) => {
      const config = readSnowballSeedScoutConfig({
        ...buildSnowballSeedScoutTemplateConfig(),
        enabled,
      });
      const result = await deploySnowballSeedScout(
        { templateId: "tpl-1", config: buildSnowballSeedScoutDeployConfig(config) },
        env,
      );
      expect(result.success).toBe(true);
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

  it("puts the switch in front matter when an example hides the tasks key", async () => {
    const text = `# H\n\n    tasks: [{ name: ex }]\n\ntasks:\n\n${BRIEF}`;
    const ws = await workspace(text);
    await ws.deploy();

    const next = await ws.read();
    // The file with the example can't be read as a whole, so the scout goes on top of the list.
    const [scout = ""] = next.match(/\n- name: snowball-seed-scout\n(?: {2}.*\n)+/) ?? [];
    expect(scout).not.toBe("");
    expect(next.replace(scout, "")).toBe(`---\n${MAPPING}---\n\n${text}`);
  });

  it("writes the task but no switch into a file RealTimeX rejects, and says so", async () => {
    const text = `# H\n\ntasks:\n\n${BRIEF}\nProse without a heading.\n`;
    const ws = await workspace(text);
    const result = await ws.deploy();

    const next = await ws.read();
    expect(next).toContain("- name: snowball-seed-scout");
    expect(next).not.toContain("heartbeat:");
    expect(result).toMatchObject({
      heartbeat: {
        state: "unreadable",
        notes: [expect.stringContaining("can't read HEARTBEAT.md as a whole"), APPROVAL],
      },
    });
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
    expect(content.indexOf("- name: scout")).toBeLessThan(content.indexOf("# second"));
    expect(alsoSwitchedOn).toEqual(["a", "b"]);
  });

  it("does not say on when such a comment cuts a task in two", () => {
    const torn = "- name: a\n  agent: claude\n# why\n  prompt: p\n  interval: 1h\n";
    const { content, state } = edit(`tasks:\n${torn}`);
    expect(state).toBe("unreadable");
    expect(content.endsWith(torn)).toBe(true);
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

  const unreadable = "Signals can't read HEARTBEAT.md as a whole";
  const task = (lines: string) => `- name: a\n  agent: claude\n${lines}`;
  it.each([
    ["an unquoted colon", task("  prompt: Check this: the inbox\n  interval: 1h\n")],
    ["cron and interval", task("  prompt: p\n  cron: 0 8 * * *\n  interval: 1h\n")],
    ["two tasks with one name", task("  prompt: p\n").repeat(2)],
    ["an interval in words", task("  prompt: p\n  interval: daily\n")],
    ["an unknown field", task("  description: x\n  prompt: p\n")],
  ])("does not say on for a file RealTimeX rejects: %s", async (_name, list) => {
    const mapping = "heartbeat:\n  enabled: true\n";
    for (const text of [
      `# H\n\ntasks:\n${list}`,
      `# H\n\n${mapping}tasks:\n${list}`,
      frontMatter(list),
      frontMatter(list).replace("tasks:", `${mapping}tasks:`),
    ]) {
      const ws = await workspace(text);
      const result = await ws.deploy();

      const status = {
        heartbeat: {
          state: "unreadable",
          alsoSwitchedOn: [],
          notes: [expect.stringContaining(unreadable), APPROVAL],
        },
      };
      expect(result).toMatchObject(status);
      expect(await readSnowballSeedScoutDeployment(ws.env)).toMatchObject(status);
      const next = await ws.read();
      expect(next).toContain(list);
      expect(next.includes("heartbeat:")).toBe(text.includes("heartbeat:"));

      expect(await ws.deploy()).toMatchObject(status);
      expect(await ws.read()).toBe(next);
    }
  });

  it("leaves a task whole that a heading-like comment already cuts for RealTimeX", async () => {
    const list = brief("  skills:\n    - alpha\n#    - beta\n    - gamma\n");
    const ws = await workspace(`tasks:\n${list}`);
    expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "unreadable" } });
    const once = await ws.read();
    expect(once).toContain(list);
    await ws.deploy();
    expect(await ws.read()).toBe(once);
  });

  it("does not say on for a setting RealTimeX rejects", async () => {
    const ws = await workspace("heartbeat:\n  enabled: true\n  every: daily\ntasks: []\n");
    expect(await ws.deploy()).toMatchObject({ heartbeat: { state: "unreadable" } });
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
