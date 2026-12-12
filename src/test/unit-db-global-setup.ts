import type { TestProject } from "vitest/node";
import { dbFreeUnitFiles } from "./db-free-unit-files";

declare module "vitest" {
  export interface ProvidedContext {
    dbFreeUnitFiles: string[];
  }
}

export default function setup(project: TestProject) {
  function refresh() {
    project.provide("dbFreeUnitFiles", dbFreeUnitFiles(project.config.root));
  }
  refresh();
  if (project.config.watch) project.onTestsRerun(refresh);
}
