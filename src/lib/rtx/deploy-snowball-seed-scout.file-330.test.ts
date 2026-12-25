import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PUT } from "@/app/api/snowball-seed-scout/settings/route";
import {
  deploySnowballSeedScout,
  readSnowballSeedScoutDeployment,
  saveSnowballSeedScoutSettings,
  undeploySnowballSeedScout,
} from "@/lib/rtx/deploy-snowball-seed-scout";
import {
  buildSnowballSeedScoutDeployConfig,
  buildSnowballSeedScoutTemplateConfig,
  readSnowballSeedScoutConfig,
  scoutConfigRelativePath,
} from "@/lib/workflows/snowball-seed-scout";

vi.mock("@/lib/rtx/cli-provisioning", () => ({
  getSignalsRtxWorkspaceSlug: () => "signals",
  resolveSignalsRtxWorkspaceSlug: vi.fn(async () => "signals"),
  ensureRtxWorkspace: vi.fn(async () => "signals"),
}));

/** Called before each read of a file by Signals; an error it throws is the error of the read. */
const disk = vi.hoisted(() => ({
  onRead: null as ((path: string) => Promise<void>) | null,
  /** The same for a write, with the text it would write. */
  onWrite: null as ((path: string, data: unknown) => Promise<void>) | null,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const read = async (...args: Parameters<typeof actual.readFile>) => {
    await disk.onRead?.(String(args[0]));
    return actual.readFile(...args);
  };
  const write = async (...args: Parameters<typeof actual.writeFile>) => {
    await disk.onWrite?.(String(args[0]), args[1]);
    return actual.writeFile(...args);
  };
  return { ...actual, readFile: read, writeFile: write, default: { ...actual, readFile: read, writeFile: write } };
});

const dirs: string[] = [];
afterEach(async () => {
  disk.onRead = null;
  disk.onWrite = null;
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const template = buildSnowballSeedScoutTemplateConfig();
const TASK = "- name: morning-brief\n  prompt: keep me\n  interval: 24h\n";
const LIST = `tasks:\n${TASK}`;

async function workspace(heartbeat: string | Buffer | null) {
  const storage = await mkdtemp(join(tmpdir(), "signals-scout-file-"));
  dirs.push(storage);
  const dir = join(storage, "working-data", "signals");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "HEARTBEAT.md");
  if (heartbeat !== null) await writeFile(file, heartbeat);
  const env = { STORAGE_DIR: storage, SIGNALS_RTX_WORKSPACE_SLUG: "signals" };
  const deploy = (enabled: boolean) => {
    const config = readSnowballSeedScoutConfig({ ...template, enabled });
    return deploySnowballSeedScout({ templateId: "tpl-1", config: buildSnowballSeedScoutDeployConfig(config) }, env);
  };
  return {
    env,
    file,
    settings: join(dir, scoutConfigRelativePath()),
    page: () => readSnowballSeedScoutDeployment(env),
    save: (config: object) => saveSnowballSeedScoutSettings({ templateId: "tpl-1", config: { ...template, ...config } }, env),
    changes: {
      deploy: () => deploy(true),
      pause: () => deploy(false),
      remove: () => undeploySnowballSeedScout({ config: template }, env),
    },
  };
}

const exists = (path: string) => stat(path).then(() => true, () => false);
const failure = (code: string, what = "could not read") => Object.assign(new Error(`${code}: ${what}`), { code });
const CHANGES = ["deploy", "pause", "remove"] as const;

describe("HEARTBEAT.md as a file on the disk (#330)", () => {
  const text = `# Résumé\n\n${LIST}`;
  const utf16 = Buffer.from(text, "utf16le");
  it.each([
    ["Windows-1252", Buffer.from(text, "latin1")],
    ["UTF-16 with its mark", Buffer.concat([Buffer.from([0xff, 0xfe]), utf16])],
    ["UTF-16 without a mark", Buffer.from(LIST, "utf16le")],
  ])("leaves every byte of a file in %s", async (_name, bytes) => {
    for (const change of CHANGES) {
      const ws = await workspace(bytes);
      expect(await ws.changes[change](), change).toMatchObject({
        success: false,
        errorCode: "unsupported_heartbeat",
        error: expect.stringContaining("because the file isn't saved as UTF-8 text"),
      });
      expect((await readFile(ws.file)).equals(bytes), change).toBe(true);
      expect(await exists(ws.settings), change).toBe(false);
    }
  });

  it("writes a file in UTF-8, with its mark or without", async () => {
    for (const mark of ["", "\uFEFF"]) {
      const ws = await workspace(`${mark}${text}`);
      expect(await ws.changes.deploy()).toMatchObject({ success: true });
      const after = await readFile(ws.file, "utf8");
      expect(after.startsWith(`${mark}# Résumé\n`)).toBe(true);
      expect(after).toContain(TASK);
    }
  });

  it("writes nothing when the file is there and can't be read", async () => {
    for (const code of ["EIO", "EMFILE", "EACCES"]) {
      for (const change of CHANGES) {
        const ws = await workspace(LIST);
        disk.onRead = async (path) => {
          if (path === ws.file) throw failure(code);
        };
        const result = await ws.changes[change]();
        disk.onRead = null;
        expect(result, change).toMatchObject({
          success: false,
          errorCode: "unsupported_heartbeat",
          error: expect.stringContaining(`Signals could not read HEARTBEAT.md (${code}`),
        });
        expect(await readFile(ws.file, "utf8"), change).toBe(LIST);
        expect(await exists(ws.settings), change).toBe(false);
      }
    }
  });

  it("answers 422 when the settings are saved and the file can't be read", async () => {
    for (const code of ["EACCES", "EISDIR"]) {
      const ws = await workspace(LIST);
      await ws.changes.deploy();
      const before = await readFile(ws.settings, "utf8");
      if (code === "EISDIR") {
        await rm(ws.file);
        await mkdir(ws.file);
      } else {
        disk.onRead = async (path) => {
          if (path === ws.file) throw failure(code);
        };
      }
      for (const [name, value] of Object.entries(ws.env)) vi.stubEnv(name, value);
      const response = await PUT(
        new Request("http://127.0.0.1/api/snowball-seed-scout/settings", {
          method: "PUT",
          body: JSON.stringify({ templateId: "tpl-1", config: { ...template, max_new_urls: 7 } }),
        }) as Parameters<typeof PUT>[0],
      );
      disk.onRead = null;
      expect(response.status, code).toBe(422);
      expect(await response.json(), code).toEqual({
        errorCode: "unsupported_heartbeat",
        error: expect.stringMatching(new RegExp(`^The settings were not saved\\. Signals could not read HEARTBEAT\\.md \\(${code}`)),
      });
      expect(await readFile(ws.settings, "utf8"), code).toBe(before);
    }
  });

  it("makes a new file when there is none", async () => {
    const ws = await workspace(null);
    expect(await ws.changes.deploy()).toMatchObject({ success: true });
    expect(await readFile(ws.file, "utf8")).toContain("- name: snowball-seed-scout\n");
  });

  it("says on the page that the file can't be read", async () => {
    const ws = await workspace(LIST);
    await ws.changes.deploy();
    disk.onRead = async (path) => {
      if (path === ws.file) throw failure("EIO");
    };
    expect(await ws.page()).toMatchObject({
      success: true,
      deployment: expect.anything(),
      heartbeat: { state: "unreadable", notes: [expect.stringContaining("Signals could not read HEARTBEAT.md (EIO"), expect.anything()] },
    });
    disk.onRead = async (path) => {
      if (path === ws.settings) throw failure("EIO");
    };
    // Not the same as a scout that was never deployed.
    expect(await ws.page()).toEqual({ success: false, error: "EIO: could not read" });
  });

  describe("when somebody saves the file while Signals works", () => {
    const LATER = "- name: evening-brief\n  prompt: written just now\n  interval: 24h\n";
    /** Changes the file before the nth read of it. */
    const saveBefore = (file: string, texts: Record<number, string>) => {
      let reads = 0;
      disk.onRead = async (path) => {
        if (path !== file) return;
        reads += 1;
        if (texts[reads] !== undefined) await writeFile(file, texts[reads]);
      };
    };

    it("starts over from the new text", async () => {
      for (const change of ["deploy", "pause"] as const) {
        const ws = await workspace(LIST);
        saveBefore(ws.file, { 3: `${LIST}${LATER}` });
        expect(await ws.changes[change](), change).toMatchObject({ success: true });
        disk.onRead = null;
        const after = await readFile(ws.file, "utf8");
        expect(after, change).toContain(`${TASK}${LATER}`);
        expect(after, change).toContain("- name: snowball-seed-scout\n");
      }
    });

    it("does so for a file that wasn't there", async () => {
      const ws = await workspace(null);
      saveBefore(ws.file, { 3: LIST });
      expect(await ws.changes.deploy()).toMatchObject({ success: true });
      disk.onRead = null;
      expect(await readFile(ws.file, "utf8")).toContain(TASK);
    });

    it("writes nothing when the new text can't be edited, or changes again", async () => {
      const wrong = `${LIST}- name: b\n  prompt: Check this: the inbox\n`;
      for (const [texts, last, says] of [
        // Saving the settings reads the file once more, for the state on the page.
        [{ 4: wrong }, wrong, "because RealTimeX rejects the file"],
        [{ 4: `${LIST}${LATER}`, 5: LIST }, LIST, "because something else keeps changing the file"],
      ] as const) {
        const ws = await workspace(LIST);
        await ws.changes.deploy();
        const before = await readFile(ws.settings, "utf8");
        saveBefore(ws.file, texts);
        expect(await ws.save({ max_new_urls: 7 })).toMatchObject({
          success: false,
          errorCode: "unsupported_heartbeat",
          error: expect.stringMatching(new RegExp(`^The settings were not saved\\. .*${says}`)),
        });
        disk.onRead = null;
        expect(await readFile(ws.file, "utf8")).toBe(last);
        expect(await readFile(ws.settings, "utf8")).toBe(before);
      }
    });
  });

  describe("when a write fails", () => {
    const LATER = "# written by somebody else\n";
    const NO_SPACE = "ENOSPC: no space left";
    type Workspace = Awaited<ReturnType<typeof workspace>>;
    /** Each change on a file it really changes: all but the first deploy need a scout that is there. */
    const CASES: [string, boolean, (ws: Workspace) => Promise<unknown>][] = [
      ["a first deploy", false, (ws) => ws.changes.deploy()],
      ["a save", true, (ws) => ws.save({ enabled: true, heartbeatIntervalHours: 9 })],
      ["a pause", true, (ws) => ws.changes.pause()],
      ["a pause in the settings", true, (ws) => ws.save({ enabled: false })],
      ["a removal", true, (ws) => ws.changes.remove()],
    ];
    const start = async (isDeployed: boolean, heartbeat: string | null = LIST) => {
      const ws = await workspace(heartbeat);
      if (isDeployed) await ws.changes.deploy();
      const read = async () => {
        const [file, settings] = await Promise.all([ws.file, ws.settings].map((path) => readFile(path, "utf8").catch(() => null)));
        return { file, settings };
      };
      return { ws, read, before: await read() };
    };
    /** The first write of the file fails, after `meanwhile` and after a part of the text was written. */
    const failWrite = (path: string, { part = 0, meanwhile = async () => {} }: { part?: number; meanwhile?: () => Promise<unknown> } = {}) => {
      disk.onWrite = async (one, data) => {
        if (one !== path) return;
        disk.onWrite = null;
        if (part > 0) await writeFile(path, String(data).slice(0, part));
        await meanwhile();
        throw failure("ENOSPC", "no space left");
      };
    };

    it.each(CASES)("puts HEARTBEAT.md back when the settings of %s can't be written", async (_name, isDeployed, change) => {
      for (const part of [0, 20]) {
        const { ws, read, before } = await start(isDeployed);
        let changed: string | null = null;
        failWrite(ws.settings, { part, meanwhile: async () => { changed = await readFile(ws.file, "utf8"); } });
        expect(await change(ws)).toEqual({
          success: false,
          error: `Signals could not save the scout's settings (${NO_SPACE}). HEARTBEAT.md is as it was before.`,
        });
        expect(changed).not.toBe(before.file);
        expect(await read()).toEqual(before);
      }
    });

    it.each(CASES)("leaves a file that somebody changed in between, and says so: %s", async (_name, isDeployed, change) => {
      const { ws, read, before } = await start(isDeployed);
      let changed = "";
      failWrite(ws.settings, {
        meanwhile: async () => {
          changed = `${await readFile(ws.file, "utf8")}${LATER}`;
          await writeFile(ws.file, changed);
        },
      });
      expect(await change(ws)).toEqual({
        success: false,
        error: `Signals could not save the scout's settings (${NO_SPACE}). HEARTBEAT.md was already changed. Check it, then try again.`,
      });
      expect(await read()).toEqual({ file: changed, settings: before.settings });
    });

    it("takes the file away again that it made, unless somebody changed it", async () => {
      for (const isChanged of [false, true]) {
        const { ws, read } = await start(false, null);
        failWrite(ws.settings, { meanwhile: async () => isChanged && writeFile(ws.file, LATER) });
        expect(await ws.changes.deploy()).toMatchObject({
          success: false,
          error: expect.stringContaining(isChanged ? "HEARTBEAT.md was already changed. Check it, then try again." : "HEARTBEAT.md is as it was before."),
        });
        expect(await read()).toEqual({ file: isChanged ? LATER : null, settings: null });
      }
    });

    it("says that HEARTBEAT.md was changed when it can't be put back", async () => {
      const { ws, read, before } = await start(true);
      disk.onWrite = async (path) => {
        // The settings fail, and then the old text of HEARTBEAT.md.
        if (path === ws.settings || (path === ws.file && (await readFile(path, "utf8")) !== before.file)) throw failure("ENOSPC", "no space left");
      };
      expect(await ws.changes.pause()).toMatchObject({ success: false, error: expect.stringContaining("HEARTBEAT.md was already changed. Check it, then try again.") });
      expect(await read()).toEqual({ file: expect.stringContaining("interval: disabled"), settings: before.settings });
    });

    it.each(CASES)("puts back a HEARTBEAT.md that was only written in part: %s", async (_name, isDeployed, change) => {
      for (const part of [0, 20]) {
        const { ws, read, before } = await start(isDeployed);
        failWrite(ws.file, { part });
        expect(await change(ws)).toMatchObject({
          success: false,
          error: expect.stringContaining(`Signals could not write HEARTBEAT.md (${NO_SPACE}). The file is as it was before.`),
        });
        expect(await read()).toEqual(before);
      }
    });

    it("leaves what somebody else wrote when HEARTBEAT.md can't be written", async () => {
      const { ws, read, before } = await start(true);
      failWrite(ws.file, { meanwhile: () => writeFile(ws.file, LATER) });
      expect(await ws.save({ enabled: false })).toEqual({
        success: false,
        error: `The settings were not saved. Signals could not write HEARTBEAT.md (${NO_SPACE}). The file was changed and may be incomplete. Check it, then try again.`,
      });
      expect(await read()).toEqual({ file: LATER, settings: before.settings });
    });
  });

  it("says that the scout is still there when only the scheduler reads it, in a second list", async () => {
    const text = `tasks: []\n\n## Mine\n\ntasks:\n- name: snowball-seed-scout\n  executor: shell\n  command: x\n  interval: 4h\n${TASK}`;
    for (const change of ["pause", "remove"] as const) {
      const ws = await workspace(text);
      expect(await ws.changes[change](), change).toMatchObject({
        success: false,
        errorCode: "unsupported_heartbeat",
        error: expect.stringMatching(/^The scout is still in the file\. Signals did not change HEARTBEAT\.md, because /),
      });
      expect(await readFile(ws.file, "utf8"), change).toBe(text);
    }
  });
});
