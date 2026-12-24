import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
const disk = vi.hoisted(() => ({ onRead: null as ((path: string) => Promise<void>) | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const read = async (...args: Parameters<typeof actual.readFile>) => {
    await disk.onRead?.(String(args[0]));
    return actual.readFile(...args);
  };
  return { ...actual, readFile: read, default: { ...actual, readFile: read } };
});

const dirs: string[] = [];
afterEach(async () => {
  disk.onRead = null;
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
const failure = (code: string) => Object.assign(new Error(`${code}: could not read`), { code });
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
        expect(result, change).toMatchObject({ success: false, error: expect.stringContaining(`Signals could not read HEARTBEAT.md (${code}`) });
        expect(result, change).not.toHaveProperty("errorCode");
        expect(await readFile(ws.file, "utf8"), change).toBe(LIST);
        expect(await exists(ws.settings), change).toBe(false);
      }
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
});
