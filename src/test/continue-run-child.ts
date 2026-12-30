/**
 * One of the racing processes in continue-run.test.ts: says it is ready, waits for the go on stdin, then
 * asks for the run that continues the one in argv, and prints what came back.
 */
import { createContinuation } from "@/lib/workflows/continuation";

const runId = process.argv[process.argv.length - 1];
process.stdin.once("data", () => {
  console.log(`RESULT ${JSON.stringify(createContinuation(runId))}`);
  process.exit(0);
});
console.log("READY");
