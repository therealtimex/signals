/**
 * One of the racing processes in runbook-jobs.test.ts: says it is ready, waits for the go on stdin,
 * then starts a job for the contact in argv and prints what came back.
 */
import { startRunbookJob } from "@/lib/db/queries/runbook-jobs";

const contactId = process.argv[process.argv.length - 1];
process.stdin.once("data", () => {
  const result = startRunbookJob({ contactId, goal: "connect", trigger: "user", promptVersion: 1 });
  console.log(`RESULT ${JSON.stringify({ outcome: result.outcome, jobId: "job" in result ? result.job.id : null })}`);
  process.exit(0);
});
console.log("READY");
