import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertNotCanonicalDataDir,
  CanonicalTestDataDirError,
  clearHostEnv,
  createTestDataDir,
  createTestRunRoot,
  TEST_DATA_ROOT,
  testDataParent,
} from "@/test/test-isolation";
import {
  CONTRACT_HOST_SKIP_REASON,
  explicitRtxApiBaseUrl,
  explicitSignalsBaseUrl,
  LiveCrmContractHostError,
} from "@/test/contract-host";

// Every canonical path here is under a fake HOME in a temp dir: os.homedir() follows HOME, so
// "~/.signals" means <fake>/.signals and the real ~/.signals is never named or touched.
// USERPROFILE is what os.homedir() reads on Windows.
const HOME_KEYS = ["HOME", "USERPROFILE"] as const;
let fakeHome = "";
let realHome: Partial<Record<(typeof HOME_KEYS)[number], string>> = {};

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  realHome = Object.fromEntries(HOME_KEYS.map((key) => [key, process.env[key]]));
  fakeHome = mkdtempSync(join(tmpdir(), "signals-fake-home-"));
  for (const key of HOME_KEYS) process.env[key] = fakeHome;
});

afterEach(() => {
  for (const key of HOME_KEYS) restoreEnv(key, realHome[key]);
  rmSync(fakeHome, { recursive: true, force: true });
});

describe("clearHostEnv", () => {
  it("removes every RealTimeX and live-CRM pointer and nothing else", () => {
    const env: NodeJS.ProcessEnv = {
      RTX_APP_ID: "app",
      RTX_API_BASE_URL: "http://127.0.0.1:3001",
      REALTIMEX_BASE_URL: "http://127.0.0.1:3001",
      SIGNALS_BASE_URL: "http://localhost:3010",
      PORT: "3010",
      SERVER_URL: "http://127.0.0.1:3001",
      STORAGE_DIR: "/somewhere/storage",
      SIGNALS_DATA_DIR: "/tmp/x",
      NODE_ENV: "test",
      PATH: "/bin",
    };
    expect(clearHostEnv(env)).toEqual([
      "PORT",
      "REALTIMEX_BASE_URL",
      "RTX_API_BASE_URL",
      "RTX_APP_ID",
      "SERVER_URL",
      "SIGNALS_BASE_URL",
      "STORAGE_DIR",
    ]);
    expect(env).toEqual({ SIGNALS_DATA_DIR: "/tmp/x", NODE_ENV: "test", PATH: "/bin" });
  });
});

describe("assertNotCanonicalDataDir", () => {
  it.each([
    ["~/.signals", () => "~/.signals"],
    ["the expanded path", () => join(fakeHome, ".signals")],
    ["a trailing slash", () => `${join(fakeHome, ".signals")}/`],
    ["a directory inside it", () => join(fakeHome, ".signals", "worker-1")],
    ["a relative spelling", () => join(fakeHome, "x", "..", ".signals")],
  ])("refuses %s", (_label, value) => {
    expect(() => assertNotCanonicalDataDir(value())).toThrow(CanonicalTestDataDirError);
    expect(existsSync(join(fakeHome, ".signals"))).toBe(false);
  });

  it("refuses a link that leads into it", () => {
    mkdirSync(join(fakeHome, ".signals"));
    const link = join(fakeHome, "looks-disposable");
    symlinkSync(join(fakeHome, ".signals"), link);
    expect(() => assertNotCanonicalDataDir(link)).toThrow(/canonical Signals data/);
    expect(readdirSync(join(fakeHome, ".signals"))).toEqual([]);
  });

  it("accepts an unset value and a disposable directory", () => {
    expect(() => assertNotCanonicalDataDir(undefined)).not.toThrow();
    expect(() => assertNotCanonicalDataDir("")).not.toThrow();
    expect(() => assertNotCanonicalDataDir(join(fakeHome, ".signals-dev", "main"))).not.toThrow();
  });
});

describe("createTestDataDir", () => {
  it("makes a new empty directory under the preset one, never reusing an earlier one", () => {
    const preset = join(fakeHome, "ci-data");
    const first = createTestDataDir(preset);
    const second = createTestDataDir(preset);
    expect(dirname(first)).toBe(preset);
    expect(second).not.toBe(first);
    expect(readdirSync(first)).toEqual([]);
  });

  it("uses the temp dir when nothing is preset", () => {
    const dir = createTestDataDir(undefined);
    try {
      expect(dirname(dir)).toBe(tmpdir());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a canonical preset before creating anything", () => {
    expect(() => createTestDataDir(join(fakeHome, ".signals"))).toThrow(CanonicalTestDataDirError);
    expect(existsSync(join(fakeHome, ".signals"))).toBe(false);
  });

  it("refuses a temp dir inside ~/.signals, for the run root and for a file's dir, creating nothing", () => {
    // os.tmpdir() reads TMPDIR (TEMP and TMP on Windows) on every call.
    const tempKeys = ["TMPDIR", "TEMP", "TMP"] as const;
    const saved = Object.fromEntries(tempKeys.map((key) => [key, process.env[key]]));
    const canonicalTemp = join(fakeHome, ".signals", "tmp");
    mkdirSync(canonicalTemp, { recursive: true });
    try {
      for (const key of tempKeys) process.env[key] = canonicalTemp;
      expect(() => createTestRunRoot(undefined)).toThrow(/Refusing to run tests with TMPDIR=/);
      expect(() => createTestDataDir(undefined)).toThrow(CanonicalTestDataDirError);
      expect(readdirSync(canonicalTemp)).toEqual([]);
    } finally {
      for (const key of tempKeys) restoreEnv(key, saved[key]);
    }
  });
});

describe("createTestRunRoot and testDataParent", () => {
  it("makes the run root under the preset, and refuses a canonical one", () => {
    const preset = join(fakeHome, "ci-data");
    const root = createTestRunRoot(preset);
    expect(dirname(root)).toBe(preset);
    expect(root).toMatch(/signals-vitest-run-[^/]+$/);
    expect(() => createTestRunRoot(join(fakeHome, ".signals", "x"))).toThrow(CanonicalTestDataDirError);
  });

  it("puts each file's dir in the run root, not in the dir an earlier file set", () => {
    const root = join(fakeHome, "run-root");
    const earlierFileDir = join(root, "signals-vitest-abc");
    const env = { [TEST_DATA_ROOT]: root, SIGNALS_DATA_DIR: earlierFileDir };
    expect(testDataParent(env)).toBe(root);
    expect(testDataParent({ SIGNALS_DATA_DIR: earlierFileDir })).toBe(earlierFileDir);
    expect(testDataParent({})).toBeUndefined();
  });
});

describe("explicitSignalsBaseUrl (contract probes)", () => {
  it("has no default", () => {
    expect(explicitSignalsBaseUrl({})).toBeNull();
    expect(explicitSignalsBaseUrl({ SIGNALS_BASE_URL: "  " })).toBeNull();
    expect(CONTRACT_HOST_SKIP_REASON).toMatch(/never the live CRM on :3010/);
  });

  it("refuses the live CRM's port", () => {
    for (const value of ["http://localhost:3010", "http://127.0.0.1:3010/", "http://[::1]:3010"]) {
      expect(() => explicitSignalsBaseUrl({ SIGNALS_BASE_URL: value })).toThrow(LiveCrmContractHostError);
    }
  });

  it("returns an explicit throwaway host without its trailing slash", () => {
    expect(explicitSignalsBaseUrl({ SIGNALS_BASE_URL: "http://127.0.0.1:3393/" })).toBe(
      "http://127.0.0.1:3393",
    );
    expect(() => explicitSignalsBaseUrl({ SIGNALS_BASE_URL: "not a url" })).toThrow(/not a URL/);
  });

  it("accepts only an http(s) URL with no query or fragment", () => {
    expect(() => explicitSignalsBaseUrl({ SIGNALS_BASE_URL: "ftp://127.0.0.1:3393" })).toThrow(/http:\/\/ or https:\/\//);
    expect(() => explicitSignalsBaseUrl({ SIGNALS_BASE_URL: "file:///tmp/signals" })).toThrow(/http:\/\/ or https:\/\//);
    for (const value of ["http://127.0.0.1:3393/?x=1", "http://127.0.0.1:3393?", "http://127.0.0.1:3393/#top"]) {
      expect(() => explicitSignalsBaseUrl({ SIGNALS_BASE_URL: value }), value).toThrow(/query or fragment/);
    }
    expect(explicitSignalsBaseUrl({ SIGNALS_BASE_URL: "https://signals.test/base/" })).toBe(
      "https://signals.test/base",
    );
  });
});

describe("explicitRtxApiBaseUrl (contract probes)", () => {
  it("refuses the live CRM's port, as for SIGNALS_BASE_URL", () => {
    for (const value of ["http://localhost:3010", "http://127.0.0.1:3010/", "http://[::1]:3010"]) {
      expect(() => explicitRtxApiBaseUrl({ RTX_API_BASE_URL: value }), value).toThrow(LiveCrmContractHostError);
      expect(() => explicitRtxApiBaseUrl({ RTX_API_BASE_URL: value }), value).toThrow(/^RTX_API_BASE_URL=/);
    }
  });

  it("has no default, and applies the same URL rules", () => {
    expect(explicitRtxApiBaseUrl({})).toBeNull();
    expect(explicitRtxApiBaseUrl({ RTX_API_BASE_URL: "http://127.0.0.1:3101/" })).toBe("http://127.0.0.1:3101");
    expect(() => explicitRtxApiBaseUrl({ RTX_API_BASE_URL: "http://127.0.0.1:3101/?a=b" })).toThrow(/query or fragment/);
  });
});
