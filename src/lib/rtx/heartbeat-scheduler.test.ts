import { describe, expect, it } from "vitest";
import { readHeartbeat, type HeartbeatReading } from "@/lib/rtx/heartbeat-document";
import { isDue, placeOf, readSchedule, toSchedule } from "@/lib/rtx/heartbeat-scheduler";

const TASK = `- name: a
  prompt: "One
    two"
  interval: 1h
  skills: [mail@2:only, web]
`;
const names = (text: string) => readSchedule(text)?.map((task) => task.name);

/** What `npm run contract:heartbeat` compares with RealTimeX's own reader, in a few examples. */
describe("the tasks as RealTimeX's scheduler reads them", () => {
  it("uses the YAML with a heartbeat setting or a list of skills", () => {
    const whole = {
      name: "a",
      prompt: "One two",
      interval: "1h",
      cron: null,
      preferredSkills: [
        { skillId: "mail", version: "2", mode: "only" },
        { skillId: "web", version: "latest", mode: "prefer" },
      ],
    };
    expect(readSchedule(`tasks:\n${TASK}`)).toMatchObject([whole]);
    const plain = TASK.replace("[mail@2:only, web]", "mail@2:only, web");
    expect(readSchedule(`heartbeat:\n  enabled: true\ntasks:\n${plain}`)).toMatchObject([whole]);
  });

  it("goes line by line without them", () => {
    const text = `tasks:\n${TASK.replace(/ {2}skills.*\n/, "")}`;
    expect(readSchedule(text)).toMatchObject([{ name: "a", prompt: '"One', interval: "1h" }]);
    expect(toSchedule(readHeartbeat(text)?.reading as HeartbeatReading)).toMatchObject([{ prompt: "One two" }]);
    expect(names("tasks:\n- interval: 1h\n  name: a\n  prompt: p\n")).toEqual([]);
  });

  it("begins at `main-task:` but not at `mainTask:`, and ends at a heading", () => {
    const list = "tasks:\n- interval: 1h\n  name: a\n  prompt: p\n  skills:\n    - x\n";
    expect(names(`main-task: x\n${list}`)).toEqual(["a"]);
    expect(names(`main-task: x\n\n## Tasks\n\n${list}`)).toEqual([]);
    expect(names(`mainTask: x\n\n## Tasks\n\n${list}`)).toEqual(["a"]);
  });

  it("finds no list directly behind a byte order mark", () => {
    expect(names("\uFEFFtasks:\n- name: a\n  prompt: p\n")).toEqual([]);
  });

  it("leaves out a task without a prompt or a command, or with a wrong cron", () => {
    const task = (name: string, rest: string) => `- name: ${name}\n${rest}`;
    const list = [
      task("a", "  interval: 1h\n"),
      task("b", "  executor: shell\n  prompt: p\n"),
      task("c", "  prompt: p\n  cron: 99 * * * *\n"),
      task("d", "  prompt: p\n  cron: 99 * * * *\n  interval: Disabled\n"),
      task("e", "  prompt: p\n  cron: 0 9 * * *\n"),
    ].join("");
    for (const top of ["", "heartbeat:\n  enabled: true\n"]) {
      const tasks = readSchedule(`${top}tasks:\n${list}`) ?? [];
      expect(tasks.map((one) => [one.name, isDue(one)])).toEqual([["d", false], ["e", true]]);
    }
  });

  it("knows on which line a task stands and how the file names it, where the scheduler goes line by line", () => {
    const text = `# H\n\ntasks:\n- name: a # mine\n  prompt: p\n- name: "b" # x\n  prompt: |\n    - name: 'c'\n  interval: 1h\n`;
    for (const eol of ["\n", "\r\n"]) {
      const tasks = readSchedule(text.replace(/\n/g, eol)) ?? [];
      expect(tasks[0].name).toBe("a # mine");
      expect(tasks.map(placeOf)).toEqual([{ line: 4, name: "a" }, { line: 6, name: "b" }, { line: 8, name: "c" }].slice(0, tasks.length));
    }
    expect((readSchedule("heartbeat:\n  enabled: true\ntasks:\n- name: a # x\n  prompt: p\n") ?? []).map(placeOf)).toEqual([undefined]);
  });

  it("can't tell for a form that Signals doesn't read", () => {
    expect(readSchedule("tasks:\n- name: a\n  prompt: !!binary aGk=\n")).toBeNull();
  });
});
