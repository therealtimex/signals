// Captured at load, so vi.useFakeTimers() inside a test cannot swap it for a fake.
const realSetImmediate = setImmediate;

/**
 * One real turn of the event loop. A test that works for long without one keeps Vitest's worker from
 * reading the replies of the main process. After 60s Vitest reports `Timeout calling "onTaskUpdate"`,
 * and the run fails although every test passed (#370). So a test with hundreds of cases calls this between them.
 */
export const eventLoopTurn = () => new Promise<void>((resolve) => realSetImmediate(resolve));
