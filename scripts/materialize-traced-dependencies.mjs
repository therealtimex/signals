import { cpSync, lstatSync, readdirSync, readlinkSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";

// Only the traced aliases may refer to another package. Reject any link to
// content outside staging before copying, including links inside a dependency.
const root = realpathSync(process.argv[2]);
const aliases = path.join(root, ".next", "node_modules");
const links = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isSymbolicLink());
for (const entry of links) {
  const link = path.join(entry.parentPath, entry.name);
  const match = /^(better-sqlite3|playwright)-[a-f0-9]+$/.exec(entry.name);
  const target = match && path.join(root, "node_modules", match[1]);
  if (entry.parentPath !== aliases || !target || realpathSync(link) !== target || !lstatSync(target).isDirectory()) {
    throw new Error(`Unexpected standalone symlink: ${link} -> ${readlinkSync(link)}`);
  }
}
for (const entry of links) {
  const link = path.join(aliases, entry.name);
  const target = realpathSync(link);
  unlinkSync(link);
  cpSync(target, link, { recursive: true });
}
