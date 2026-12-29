#!/usr/bin/env node
/**
 * Golden test: signals-pp-cli import contacts reads CSV and emits summary JSON.
 * Skips when the native binary is not built for this host; fails instead when CI is set.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exitIfBinaryMissing, signalsPpCliBinaryPath } from "./lib/signals-pp-cli-binary.mjs";
import { execFileSync } from "./lib/child-with-limit.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
// With `.exe` on Windows: the bare name made this test skip on both Windows runners (#580).
const binary = signalsPpCliBinaryPath(root);
const fixture = path.join(root, "test/fixtures/contacts-import.csv");

exitIfBinaryMissing(binary);

const output = execFileSync(
  binary,
  ["import", "contacts", "--file", fixture, "--dry-run"],
  {
    encoding: "utf8",
    env: {
      ...process.env,
      SIGNALS_BASE_URL: process.env.SIGNALS_BASE_URL || "http://127.0.0.1:30999",
    },
  }
).trim();

const summary = JSON.parse(output.split("\n").pop() || "{}");
if (typeof summary.success !== "boolean") {
  console.error("expected JSON summary with success boolean");
  process.exit(1);
}
console.log("signals-pp-cli import contacts dry-run summary ok");
