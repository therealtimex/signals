import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanonicalTestDataDirError } from "./test-isolation";
import setup from "./template-db-global-setup";

// Every canonical path here is under a fake HOME in a temp dir: os.homedir() follows HOME
// (USERPROFILE on Windows), so "~/.signals" means <fake>/.signals and the real one is never named.
const ENV_KEYS = ["HOME", "USERPROFILE", "SIGNALS_DATA_DIR", "TMPDIR", "TEMP", "TMP"] as const;
let saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
let fakeHome = "";

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  fakeHome = mkdtempSync(join(tmpdir(), "signals-fake-home-"));
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(fakeHome, { recursive: true, force: true });
});

const provided: Record<string, unknown> = {};
const project = {
  name: "unit",
  provide: (key: string, value: unknown) => {
    provided[key] = value;
  },
} as unknown as TestProject;

describe("template DB global setup refuses ~/.signals", () => {
  it("refuses a SIGNALS_DATA_DIR inside it, creating nothing", () => {
    process.env.SIGNALS_DATA_DIR = join(fakeHome, ".signals", "worker");
    expect(() => setup(project)).toThrow(CanonicalTestDataDirError);
    expect(() => setup(project)).toThrow(/SIGNALS_DATA_DIR=/);
    expect(existsSync(join(fakeHome, ".signals"))).toBe(false);
    expect(provided).toEqual({});
  });

  it("refuses a temp dir inside it when no SIGNALS_DATA_DIR is set, creating nothing", () => {
    delete process.env.SIGNALS_DATA_DIR;
    // os.tmpdir() reads TMPDIR (TEMP and TMP on Windows) on every call.
    const canonicalTemp = join(fakeHome, ".signals", "tmp");
    mkdirSync(canonicalTemp, { recursive: true });
    for (const key of ["TMPDIR", "TEMP", "TMP"] as const) process.env[key] = canonicalTemp;
    expect(() => setup(project)).toThrow(CanonicalTestDataDirError);
    expect(() => setup(project)).toThrow(/TMPDIR=/);
    expect(readdirSync(canonicalTemp)).toEqual([]);
    expect(provided).toEqual({});
  });
});
