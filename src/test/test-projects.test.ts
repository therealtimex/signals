import { existsSync, globSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { COMBINATION_FILES } from "./combination-files";

afterEach(() => vi.unstubAllEnvs());

const slashes = (file: string) => file.replaceAll("\\", "/");

/** The files of every Vitest project, also of those that only run when asked for. */
async function filesOfProjects(): Promise<Map<string, string[]>> {
  for (const name of ["SIGNALS_CONTRACT_PROBES", "SIGNALS_INTEGRATION", "SIGNALS_ISOLATION_CHECK"]) vi.stubEnv(name, "1");
  const { default: config } = await import("../../vitest.config");
  const files = new Map<string, string[]>();
  for (const project of config.test!.projects!) {
    if (typeof project !== "object" || !("test" in project)) throw new Error("a project without test options");
    const { name, include, exclude } = project.test!;
    files.set(String(name), globSync(include!, { exclude }).map(slashes));
  }
  return files;
}

it("runs every test file in exactly one project", async () => {
  const projects = await filesOfProjects();
  const wrong = globSync("src/**/*.{test,spec}.*")
    .map((file) => [slashes(file), [...projects].filter(([, files]) => files.includes(slashes(file))).map(([name]) => name)] as const)
    .filter(([, names]) => names.length !== 1);
  expect(wrong).toEqual([]);
  expect(projects.get("unit")!.length).toBeGreaterThan(600);
});

it("runs the tests with very many combinations in a project of their own", async () => {
  expect(COMBINATION_FILES.filter((file) => !existsSync(file))).toEqual([]);
  expect((await filesOfProjects()).get("combinations")!.sort()).toEqual([...COMBINATION_FILES].sort());
});
