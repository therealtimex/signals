"use strict";

/**
 * Loaded before a publish script that waits with `agent-browser wait <ms>`: its clock stands still
 * and moves only with such a wait, so what the script finds doesn't depend on how fast the computer
 * is. A wait counts for at least 3 s: the script gives up after 15 s, and five looks are enough here.
 */
const childProcess = require("node:child_process");

const SHORTEST_WAIT_MS = 3_000;
const { spawnSync } = childProcess;
let now = Date.now();

Date.now = () => now;
childProcess.spawnSync = (command, args, options) => {
  const result = spawnSync(command, args, options);
  if (args.at(-2) === "wait") now += Math.max(Number(args.at(-1)), SHORTEST_WAIT_MS);
  return result;
};
