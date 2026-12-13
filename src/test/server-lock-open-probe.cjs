// Test-only preload for a real built Next server. Observe actual native DB construction,
// including rejected startups: unchanged database bytes alone cannot prove it wasn't opened.
const { appendFileSync } = require("node:fs");
const { basename } = require("node:path");
// Invoke Next's real graceful signal handler on Windows too, where child.kill
// cannot deliver a graceful SIGTERM. This control exists only in the test preload.
process.on("message", message => {
  if (message === "graceful-stop") process.emit("SIGTERM", "SIGTERM");
});
// Populate the CJS cache before Next's ESM external loader runs. Returning a proxy
// only from Module._load misses Node 24's ESM-to-CJS bridge, which reads this cache.
const entry = require.resolve("better-sqlite3");
const Database = require(entry);
require.cache[entry].exports = new Proxy(Database, {
  construct(target, args, newTarget) {
    if (typeof args[0] === "string" && basename(args[0]) === "data.db") {
      appendFileSync(process.env.SERVER_LOCK_OPEN_LOG, "data.db opened\n");
    }
    const connection = Reflect.construct(target, args, newTarget);
    if (typeof args[0] === "string" && basename(args[0]) === "data.db"
      && process.env.SERVER_LOCK_TEST_FAIL_MIGRATION === "1") {
      const prepare = connection.prepare;
      connection.prepare = function (sql, ...params) {
        if (sql.includes("__drizzle_migrations")) {
          appendFileSync(process.env.SERVER_LOCK_OPEN_LOG, "migration fault injected\n");
          throw new Error("injected migration startup failure");
        }
        return prepare.call(this, sql, ...params);
      };
    }
    return connection;
  },
});
