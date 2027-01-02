import { spawn } from "node:child_process";
import { once } from "node:events";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { db, dbPath } from "@/lib/db/client";
import { createGoal, getGoal, listGoalProgress, updateGoal } from "@/lib/db/queries/goals";
import { goals } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { PUT } from "./route";

const JUNE_30 = Date.UTC(2026, 5, 30) / 1000;
let id: string;
const put = async (body: unknown, goalId = id) => {
  const response = await PUT(new NextRequest(`http://localhost/api/goals/${goalId}`, { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ id: goalId }) });
  return { status: response.status, body: await response.json() };
};
const stored = () => getGoal(id)!;

beforeEach(() => {
  resetCoreTables();
  db.delete(goals).run();
  id = createGoal({ name: "Book meetings", goalType: "lead_generation", targetValue: 100, currentValue: 10, unit: "meetings", deadline: JUNE_30 }).id;
});

describe("an amount added to the progress of a goal (#941)", () => {
  it("counts on top of what is stored, and changes nothing else", async () => {
    updateGoal(id, { currentValue: 99 });
    const other = createGoal({ name: "Write posts", goalType: "content_engagement", targetValue: 12, currentValue: 3, unit: "posts" }).id;
    const { linkedWorkflows: _links, latestProgress: _latest, ...before } = stored();
    expect(await put({ addProgress: { amount: 5 } })).toMatchObject({ status: 200, body: { currentValue: 104, status: "active" } });
    expect(stored()).toMatchObject({ ...before, currentValue: 104, updatedAt: expect.any(Number) });
    expect([getGoal(other)!.currentValue, listGoalProgress(id)]).toEqual([3, []]);
  });

  it("counts for an achieved and for a paused goal, and leaves the status", async () => {
    for (const status of ["achieved", "paused", "missed"] as const) {
      updateGoal(id, { status, currentValue: 100 });
      expect((await put({ addProgress: { amount: -120 } })).body).toMatchObject({ status, currentValue: -20 });
    }
  });

  it("loses nothing when another connection adds at the same time", async () => {
    const script = `
      const db = new (require("better-sqlite3"))(process.argv[1]);
      db.pragma("busy_timeout = 10000");
      const add = db.prepare("UPDATE goals SET current_value = current_value + 1 WHERE id = ?");
      process.stdout.write("ready");
      for (let at = 0; at < 400; at += 1) add.run(process.argv[2]);
    `;
    const other = spawn(process.execPath, ["-e", script, dbPath, id], { stdio: ["ignore", "pipe", "inherit"] });
    const ended = once(other, "exit");
    await once(other.stdout, "data");
    const answers = [];
    for (let at = 0; at < 400; at += 1) answers.push((await put({ addProgress: { amount: 1 } })).status);
    expect((await ended)[0]).toBe(0);
    expect([new Set(answers), stored().currentValue]).toEqual([new Set([200]), 810]);
  }, 60_000);

  it("counts only for the total that it names", async () => {
    expect(await put({ addProgress: { amount: 5, to: 10 } })).toMatchObject({ status: 200, body: { currentValue: 15 } });
    for (const to of [10, null]) {
      expect(await put({ addProgress: { amount: 5, to } })).toEqual({
        status: 409,
        body: { error: "Another total is stored now. Nothing was added.", code: "CHANGED_MEANWHILE", details: { stored: { currentValue: 15 } } },
      });
    }
    expect(stored().currentValue).toBe(15);
  });

  it.each([[Number.MAX_SAFE_INTEGER - 10, 10, 200], [Number.MAX_SAFE_INTEGER - 10, 11, 409], [-Number.MAX_SAFE_INTEGER, -1, 409]])("is exact up to the largest whole number: %d and %d", async (total, amount, status) => {
    updateGoal(id, { currentValue: total });
    for (const to of [total, undefined]) {
      updateGoal(id, { currentValue: total });
      const answer = await put({ addProgress: { amount, to } });
      expect([answer.status, answer.body.code, stored().currentValue]).toEqual([status, status === 409 ? "TOTAL_OUT_OF_RANGE" : undefined, status === 409 ? total : total + amount]);
    }
  });

  it("takes other fields with it, and nothing of them when it isn't added", async () => {
    expect((await put({ name: "Book more meetings", addProgress: { amount: 5 } })).body).toMatchObject({ name: "Book more meetings", currentValue: 15 });
    expect((await put({ name: "Book less", addProgress: { amount: 5, to: 10 } })).status).toBe(409);
    expect(stored()).toMatchObject({ name: "Book more meetings", currentValue: 15 });
  });

  it("answers for a goal that is gone", async () => {
    for (const to of [undefined, null, 10]) expect((await put({ addProgress: { amount: 5, to } }, "gone")).status).toBe(404);
  });
});

describe("the calls of other programs", () => {
  it("store a new total as the total, also beside an amount", async () => {
    updateGoal(id, { currentValue: 25 });
    expect((await put({ currentValue: 15 })).body.currentValue).toBe(15);
    expect((await put({ currentValue: 30, addProgress: { amount: 5 } })).body.currentValue).toBe(30);
  });

  it("replace a field without a question", async () => {
    updateGoal(id, { name: "Win meetings", deadline: JUNE_30 + 3600 });
    expect(await put({ name: "Hold meetings", deadline: JUNE_30 })).toMatchObject({ status: 200, body: { name: "Hold meetings", deadline: JUNE_30 } });
  });

  it.each([
    [{ openedWith: "x" }], [{ openedWith: { name: "Old" } }], [{ openedWith: { name: [] } }], [{ openedWith: null }], [{ openedWith: {} }],
    [{ addProgress: 5 }], [{ addProgress: { amount: 2.5 } }], [{ addProgress: { amount: "5" } }], [{ addProgress: { amount: 1e300 } }], [{ addProgress: null }],
  ])("aren't refused for another shape of the new values, which are ignored: %j", async (more) => {
    expect(await put({ name: "Hold meetings", ...more })).toMatchObject({ status: 200, body: { name: "Hold meetings", currentValue: 10 } });
  });
});

describe("the form for a goal (#941)", () => {
  it("names only the fields in question, and stores nothing of the others", async () => {
    updateGoal(id, { name: "Win meetings", targetValue: 200 });
    expect(await put({ name: "Hold meetings", unit: "leads", openedWith: { name: ["Book meetings"], unit: ["meetings"] } })).toEqual({
      status: 409,
      body: { error: "Another value is stored now for a field in this form. Nothing was saved.", code: "CHANGED_MEANWHILE", details: { stored: { name: "Win meetings" } } },
    });
    expect(stored()).toMatchObject({ name: "Win meetings", unit: "meetings" });
  });

  it("compares deadlines by their day, and keeps the stored time of the same day", async () => {
    const at = (day: number, hour: number) => JUNE_30 + day * 86_400 + hour * 3600;
    updateGoal(id, { deadline: at(0, 17) });
    expect((await put({ deadline: at(5, 0), openedWith: { deadline: [at(0, 9)] } })).body.deadline).toBe(at(5, 0));
    updateGoal(id, { deadline: at(7, 17) });
    expect((await put({ deadline: at(7, 0), name: "Hold meetings", openedWith: { deadline: [at(5, 0)], name: ["Book meetings"] } })).body).toMatchObject({ deadline: at(7, 17), name: "Hold meetings" });
    expect((await put({ deadline: null, openedWith: { deadline: [at(5, 0)] } })).status).toBe(409);
    expect((await put({ deadline: null, openedWith: { deadline: [at(5, 0), at(7, 0)] } })).body.deadline).toBeNull();
  });
});
