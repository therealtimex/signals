/** Work that can be left for a moment at every `yield`. */
export type Paused<T> = Generator<void, T, void>;

/** Tells after every 500 steps that it is time for a pause, which is far below the time of a slice. */
export function pauseCounter(): (count?: number) => boolean {
  let steps = 0;
  return (count = 1) => {
    steps += count;
    if (steps < 500) return false;
    steps = 0;
    return true;
  };
}

/** SQLite and the comparison run on the server's only thread, so this is how long a page may have to wait. */
const SLICE_MS = 20;

let lastTurn: Promise<void> = Promise.resolve();

/** Lets everything else that is waiting run first. Only one gets its turn at a time, so two searches don't add up. */
function nextTurn(): Promise<void> {
  lastTurn = lastTurn.then(() => new Promise((resolve) => setImmediate(resolve)));
  return lastTurn;
}

/** Does the work without a pause, so nothing else can happen meanwhile. */
export function atOnce<T>(work: Paused<T>): T {
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

/** Does the work in slices, and stops when nobody wants the result any more. */
export async function inSlices<T>(work: Paused<T>, signal?: AbortSignal): Promise<T> {
  for (;;) {
    await nextTurn();
    signal?.throwIfAborted();
    const end = performance.now() + SLICE_MS;
    do {
      const step = work.next();
      if (step.done) return step.value;
    } while (performance.now() < end);
  }
}
