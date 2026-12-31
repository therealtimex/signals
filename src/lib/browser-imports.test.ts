import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sources = readdirSync("src", { recursive: true, encoding: "utf8" })
  .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
  .map((name) => path.join("src", name));
const IMPORT = /^(?:import|export)\s+(?:([^"';]*?)\s+from\s+)?"([^"]+)"/gm;
/** `import type`, or only types between the braces: the build leaves these out. */
const isTypeOnly = (what = "") => /^type\b/.test(what) || (/^\{[^}]*\}$/.test(what) && what.slice(1, -1).split(",").every((one) => /^\s*(type\s|$)/.test(one)));

function fileOf(name: string, from: string): string | undefined {
  if (!/^(@\/|\.)/.test(name)) return undefined;
  const base = name.startsWith("@/") ? path.join("src", name.slice(2)) : path.join(path.dirname(from), name);
  return [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")].find((one) => /\.tsx?$/.test(one) && existsSync(one));
}

/** The files on the way from one of these to a database package. Imports while the page runs, `import()`, aren't followed. */
function waysToDatabase(entries: string[]): string[] {
  const seen = new Set<string>();
  const found: string[] = [];
  function follow(file: string, way: string[]) {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, what, name] of readFileSync(file, "utf8").matchAll(IMPORT)) {
      if (isTypeOnly(what)) continue;
      const next = fileOf(name!, file);
      if (next) follow(next, [...way, file]);
      else if (/^(drizzle-orm|better-sqlite3)(\/|$)/.test(name!)) found.push([...way, file, name].join(" > "));
    }
  }
  for (const entry of entries) follow(entry, []);
  return found;
}

describe("database code (#935)", () => {
  it("stays out of the files that run in the browser", () => {
    const browser = sources.filter((file) => /^["']use client["']/.test(readFileSync(file, "utf8")));
    expect(browser).toContain(path.join("src", "components", "tag-filter-menu.tsx"));
    expect(waysToDatabase([...browser, path.join("src", "lib", "search-text.ts")])).toEqual([]);
  });

  it("is found where there is some", () => {
    expect(waysToDatabase([path.join("src", "lib", "db", "search-fold.ts")]).join()).toContain("drizzle-orm");
  });
});
