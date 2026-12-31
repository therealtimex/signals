import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config.mjs";

const read = (name: string) => JSON.parse(readFileSync(resolve(process.cwd(), name), "utf8"));

describe("the types that `next build` checks", () => {
  it("are those of tsconfig.json without the test files", () => {
    const all = read("tsconfig.json");
    expect(nextConfig.typescript?.tsconfigPath).toBe("tsconfig.build.json");
    expect(read("tsconfig.build.json")).toEqual({
      extends: "./tsconfig.json",
      include: all.include,
      exclude: [...all.exclude, "**/*.test.ts", "**/*.test.tsx"],
    });
  });

  it("leave the test files to `npm run typecheck`, which reads tsconfig.json", () => {
    expect(read("package.json").scripts.typecheck).toBe("tsc --noEmit");
  });
});
