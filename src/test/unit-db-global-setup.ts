import type { TestProject } from "vitest/node";
import { dbFreeUnitFiles } from "./db-free-unit-files";

declare module "vitest" {
  export interface ProvidedContext {
    dbFreeUnitFiles: string[];
  }
}

export default function setup(project: TestProject) {
  // A watch rerun can change a file's imports without restarting globalSetup.
  project.provide("dbFreeUnitFiles", project.config.watch ? [] : dbFreeUnitFiles(project.config.root));
}
