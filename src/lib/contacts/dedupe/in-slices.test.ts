import { expect, it } from "vitest";
import { inSlices, type Paused } from "./in-slices";

/** Keeps the thread busy for about a millisecond a step, and notes when it ran. */
function* busy(steps: number, note: () => void = () => {}): Paused<number> {
  for (let step = 0; step < steps; step++) {
    const end = performance.now() + 1;
    while (performance.now() < end);
    note();
    yield;
  }
  return steps;
}

/** Which of the pieces of work ran between two turns of everything else on the thread. */
async function turnsOf(start: (note: (who: string) => void) => Promise<unknown>): Promise<Set<string>[]> {
  const turns: Set<string>[] = [new Set()];
  let isDone = false;
  const watch = () => {
    turns.push(new Set());
    if (!isDone) setTimeout(watch, 0);
  };
  setTimeout(watch, 0);
  await start((who) => turns.at(-1)!.add(who));
  isDone = true;
  return turns.filter((turn) => turn.size > 0);
}

it("gives the result, and lets everything else run in between", async () => {
  const turns = await turnsOf(async (note) => expect(await inSlices(busy(150, () => note("a")))).toBe(150));
  expect(turns.length).toBeGreaterThan(2);
});

it("never runs two pieces of work in one turn", async () => {
  const turns = await turnsOf((note) => Promise.all(["a", "b", "c"].map((who) => inSlices(busy(100, () => note(who))))));
  expect(turns.length).toBeGreaterThan(6);
  expect(turns.filter((turn) => turn.size > 1)).toEqual([]);
});

it("stops when it is cancelled, and the others go on", async () => {
  const stop = new AbortController();
  let steps = 0;
  const cancelled = inSlices(busy(10_000, () => (steps += 1)), stop.signal);
  const other = inSlices(busy(60));
  setTimeout(() => stop.abort(), 30);
  await expect(cancelled).rejects.toThrow("aborted");
  const stepsThen = steps;
  expect(await other).toBe(60);
  expect(steps).toBe(stepsThen);
  expect(steps).toBeLessThan(1000);
});

it("doesn't start when it was cancelled before, and passes on an error", async () => {
  let steps = 0;
  await expect(inSlices(busy(5, () => (steps += 1)), AbortSignal.abort())).rejects.toThrow("aborted");
  expect(steps).toBe(0);
  await expect(
    inSlices((function* (): Paused<never> {
      yield;
      throw new Error("broken");
    })()),
  ).rejects.toThrow("broken");
  expect(await inSlices(busy(3))).toBe(3);
});
