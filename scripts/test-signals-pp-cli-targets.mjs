#!/usr/bin/env node
/**
 * Golden smoke test for the hand-written `signals-pp-cli targets` command group.
 * Skips when the native binary is not built for this host; fails instead when CI is set.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exitIfBinaryMissing, signalsPpCliBinaryPath } from "./lib/signals-pp-cli-binary.mjs";
import { execFileSync } from "./lib/child-with-limit.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binary = signalsPpCliBinaryPath(root);

exitIfBinaryMissing(binary);

const output = execFileSync(binary, ["targets", "--help"], { encoding: "utf8" });
for (const command of ["list", "show", "prepare", "release"]) {
  if (!output.includes(command)) {
    console.error(`expected targets help to include ${command}`);
    process.exit(1);
  }
}
console.log("signals-pp-cli targets command group ok");
