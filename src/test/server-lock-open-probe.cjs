// Test-only preload for a real built Next server. Observe actual native DB construction,
// including rejected startups: unchanged database bytes alone cannot prove it wasn't opened.
const Module = require("node:module");
const { appendFileSync } = require("node:fs");
const { basename } = require("node:path");
const load = Module._load;
// Invoke Next's real graceful signal handler on Windows too, where child.kill
// cannot deliver a graceful SIGTERM. This control exists only in the test preload.
process.on("message", message => {
  if (message === "graceful-stop") process.emit("SIGTERM", "SIGTERM");
});
Module._load = function (name, ...args) {
  const loaded = load.call(this, name, ...args);
  if (name !== "better-sqlite3") return loaded;
  return new Proxy(loaded, {
    construct(target, args, newTarget) {
      if (typeof args[0] === "string" && basename(args[0]) === "data.db") {
        appendFileSync(process.env.SERVER_LOCK_OPEN_LOG, "data.db opened\n");
      }
      return Reflect.construct(target, args, newTarget);
    },
  });
};
