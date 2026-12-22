import { readFileSync, writeFileSync } from "node:fs";

const [pluginPath, releasePath, definitionPath] = process.argv.slice(2);
const read = path => JSON.parse(readFileSync(path, "utf8"));
const plugin = read(pluginPath);
const release = read(releasePath);
const definition = read(definitionPath);
if (plugin.version !== release.pluginVersion || plugin.version !== release.signalsVersion) {
  throw new Error("Plugin and standalone artifact versions must match");
}
const artifact = {};
for (const [target, item] of Object.entries(release.artifacts)) {
  if (target.startsWith("win32-")) continue;
  const filename = `signals-${plugin.version}-${target}.tar.gz`;
  if (!definition.artifactContract.supportedTargets.includes(target) ||
      item.artifactName !== filename || !/^[a-f0-9]{64}$/.test(item.checksumSha256)) {
    throw new Error(`Invalid release artifact for ${target}`);
  }
  artifact[target.replace("-", "_")] = {
    path: `https://github.com/therealtimex/signals/releases/download/v${plugin.version}/${filename}`,
    sha256: item.checksumSha256,
  };
}
if (!Object.keys(artifact).length) process.exit(0);
plugin.capabilities.local_apps = ["signals"];
plugin.local_apps = [{
  key: "signals",
  display_name: definition.display_name,
  description: definition.description,
  permissions: definition.permissions,
  artifact,
  config: {
    command: "node",
    args: ["server.js"],
    working_dir: "{artifact_dir}",
    home_url: "http://127.0.0.1:3010/dashboard",
    env: { HOSTNAME: "127.0.0.1", PORT: "3010", SIGNALS_DATA_DIR: "~/.signals" },
  },
}];
writeFileSync(pluginPath, JSON.stringify(plugin, null, 2) + "\n");
