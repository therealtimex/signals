// The fixture and its benchmark share an existing, migrated database.
const { realpathSync } = require("node:fs");
const { sep } = require("node:path");

function farmDataDirectory(env) {
  const message = "Boot tooling requires a test-farm data directory";
  if (env.TESTFARM !== "1" || !env.TESTFARM_RUN_DIR || !env.SIGNALS_DATA_DIR) throw new Error(message);
  const root = realpathSync(env.TESTFARM_RUN_DIR);
  const data = realpathSync(env.SIGNALS_DATA_DIR);
  if (!data.startsWith(root + sep)) throw new Error(message);
  return data;
}

module.exports = { farmDataDirectory };
