import path from "node:path";
import { describe, expect, it } from "vitest";
import npmRelease from "./npm-release.json";
import packageMetadata from "../../../package.json";
import {
  SIGNALS_PP_CLI_PACKAGE,
  SIGNALS_PP_CLI_VERSION,
  bundledSignalsPpCli,
  signalsPpCliHealthFields,
} from "@/lib/signals-pp-cli/metadata";

const root = path.join(path.sep, "apps", "signals", "v1");
const binaryIn = (target: string, name: string) =>
  path.join(root, "tools", "signals-pp-cli", "bin", target, name);

describe("signals-pp-cli metadata", () => {
  it("reports the app release version, or the pinned one while npm publishing is on hold", () => {
    expect(SIGNALS_PP_CLI_PACKAGE).toBe("@realtimex/signals-pp-cli");
    expect(SIGNALS_PP_CLI_VERSION).toBe(npmRelease.pinnedVersion || packageMetadata.version);
    expect(signalsPpCliHealthFields({ root, exists: () => false })).toEqual({
      cliPackage: "@realtimex/signals-pp-cli",
      cliVersion: npmRelease.pinnedVersion || packageMetadata.version,
      cliBinary: null,
    });
  });

  it("reports the host's bundled binary with the app's own version, not the npm pin", () => {
    const seen: string[] = [];
    const exists = (file: string) => {
      seen.push(file);
      return true;
    };
    expect(bundledSignalsPpCli({ root, platform: "darwin", arch: "arm64", exists })).toEqual({
      path: binaryIn("darwin-arm64", "signals-pp-cli"),
      version: packageMetadata.version,
    });
    expect(seen).toEqual([binaryIn("darwin-arm64", "signals-pp-cli")]);
    expect(signalsPpCliHealthFields({ root, platform: "linux", arch: "x64", exists }).cliBinary).toEqual({
      path: binaryIn("linux-x64", "signals-pp-cli"),
      version: packageMetadata.version,
    });
  });

  it("leaves cliBinary null when the caller is not on this computer", () => {
    expect(signalsPpCliHealthFields({ includeBinary: false, root, exists: () => true }).cliBinary).toBeNull();
  });

  it("names the Windows binary with .exe", () => {
    expect(bundledSignalsPpCli({ root, platform: "win32", arch: "x64", exists: () => true })?.path).toBe(
      binaryIn("win32-x64", "signals-pp-cli.exe"),
    );
  });

  it("reports null when the install has no binary for the host", () => {
    const present = binaryIn("linux-x64", "signals-pp-cli");
    const exists = (file: string) => file === present;
    expect(bundledSignalsPpCli({ root, platform: "darwin", arch: "arm64", exists })).toBeNull();
  });

  it("looks in SIGNALS_RUNTIME_ROOT when set, else the working directory", () => {
    const previous = process.env.SIGNALS_RUNTIME_ROOT;
    try {
      const seen: string[] = [];
      const exists = (file: string) => {
        seen.push(file);
        return false;
      };
      process.env.SIGNALS_RUNTIME_ROOT = root;
      bundledSignalsPpCli({ platform: "darwin", arch: "arm64", exists });
      delete process.env.SIGNALS_RUNTIME_ROOT;
      bundledSignalsPpCli({ platform: "darwin", arch: "arm64", exists });
      expect(seen).toEqual([
        binaryIn("darwin-arm64", "signals-pp-cli"),
        path.join(process.cwd(), "tools", "signals-pp-cli", "bin", "darwin-arm64", "signals-pp-cli"),
      ]);
    } finally {
      if (previous === undefined) delete process.env.SIGNALS_RUNTIME_ROOT;
      else process.env.SIGNALS_RUNTIME_ROOT = previous;
    }
  });
});
