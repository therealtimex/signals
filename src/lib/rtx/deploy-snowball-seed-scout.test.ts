import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import scoutScriptFiles from "@/lib/rtx/scout-script-files.json";
import {
  deploySnowballSeedScout,
  readSnowballSeedScoutDeployment,
  saveSnowballSeedScoutSettings,
} from "@/lib/rtx/deploy-snowball-seed-scout";
import {
  buildSnowballSeedScoutDeployConfig,
  buildSnowballSeedScoutTemplateConfig,
  readSnowballSeedScoutConfig,
  scoutConfigRelativePath,
  toDeploymentState,
  SNOWBALL_SEED_SCOUT_WORKSPACE_REL_DIR,
} from "@/lib/workflows/snowball-seed-scout";

vi.mock("@/lib/rtx/cli-provisioning", () => ({
  getSignalsRtxWorkspaceSlug: () => "signals",
  resolveSignalsRtxWorkspaceSlug: vi.fn(async () => "signals"),
  ensureRtxWorkspace: vi.fn(async () => "signals"),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

/** Writes a scout.json into a throwaway RTX storage dir and returns the env pointing at it. */
async function seedWorkspace(enabled: boolean, deployedAt: string | null = "2026-08-25T10:00:00.000Z") {
  const storageDir = await mkdtemp(join(tmpdir(), "signals-scout-"));
  const workspaceDir = join(storageDir, "working-data", "signals");
  const configPath = join(workspaceDir, scoutConfigRelativePath());
  await mkdir(join(configPath, ".."), { recursive: true });

  const config = readSnowballSeedScoutConfig({
    ...buildSnowballSeedScoutTemplateConfig(),
    enabled,
  });
  const deployment = toDeploymentState(config, {
    deployedAt,
    templateId: "tpl-1",
  });
  await writeFile(configPath, `${JSON.stringify(deployment, null, 2)}\n`, "utf8");

  return { STORAGE_DIR: storageDir, SIGNALS_RTX_WORKSPACE_SLUG: "signals" };
}

describe("readSnowballSeedScoutDeployment", () => {
  it("reports an enabled scout as deployed", async () => {
    const env = await seedWorkspace(true);
    const result = await readSnowballSeedScoutDeployment(env);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.deployment?.deployedAt).toBe("2026-08-25T10:00:00.000Z");
    expect(result.deployment?.enabled).toBe(true);
  });

  it("keeps a paused scout deployed", async () => {
    // The UI offers `enabled: false` as "pause without removing deploy files",
    // so pausing must not make the deployment look gone.
    const env = await seedWorkspace(false);
    const result = await readSnowballSeedScoutDeployment(env);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.deployment?.enabled).toBe(false);
    expect(result.deployment?.deployedAt).toBe("2026-08-25T10:00:00.000Z");
    expect(result.deployment?.platforms).toEqual(["x", "linkedin"]);
  });

  it("reports an undeployed scout as not deployed", async () => {
    // Undeploy persists deployedAt: null while leaving settings on disk.
    const env = await seedWorkspace(false, null);
    const result = await readSnowballSeedScoutDeployment(env);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.deployment?.deployedAt).toBeNull();
    expect(result.deployment?.platforms).toEqual(["x", "linkedin"]);
  });
});

describe("deploySnowballSeedScout heartbeat guard", () => {
  it("writes nothing when HEARTBEAT.md uses a populated inline task array", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "signals-scout-guard-"));
    const workspaceDir = join(storageDir, "working-data", "signals");
    await mkdir(workspaceDir, { recursive: true });

    const heartbeat = `# Heartbeat

tasks: [{ name: morning-brief, agent: claude, prompt: keep-me, interval: 24h }]
`;
    await writeFile(join(workspaceDir, "HEARTBEAT.md"), heartbeat, "utf8");

    const scoutConfig = readSnowballSeedScoutConfig(
      buildSnowballSeedScoutTemplateConfig(),
    );
    const result = await deploySnowballSeedScout(
      { templateId: "tpl-1", config: buildSnowballSeedScoutDeployConfig(scoutConfig) },
      { STORAGE_DIR: storageDir, SIGNALS_RTX_WORKSPACE_SLUG: "signals" },
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.errorCode).toBe("unsupported_heartbeat");
    expect(result.error).toContain("inline list");

    // The rejection must precede every write: no scripts, no scout.json, and the
    // user's heartbeat byte-for-byte untouched.
    expect(await readFile(join(workspaceDir, "HEARTBEAT.md"), "utf8")).toBe(heartbeat);
    expect(await readdir(workspaceDir)).toEqual(["HEARTBEAT.md"]);
  });
});

describe("deploySnowballSeedScout Local App id", () => {
  it("preserves rejection JSON and partial results in bundled and supported deployed helpers", async () => {
    const env = await seedWorkspace(true);
    const config = readSnowballSeedScoutConfig(buildSnowballSeedScoutTemplateConfig());
    const bundled = join(process.cwd(), "scripts", "snowball-seed-scout");
    const deployed = join(env.STORAGE_DIR, "working-data", "signals", SNOWBALL_SEED_SCOUT_WORKSPACE_REL_DIR);
    const partial = { queued: 1, failed: 1, items: [{ url: "https://x.com/acme/status/1", eventUuid: "accepted-event", admissionState: "pending" }], failures: [{ url: "https://x.com/acme/status/2", code: "producer_quota_exceeded", error: "source submission quota reached" }] };
    let responseBody = JSON.stringify(partial);
    const server = createServer((_req, res) => { res.writeHead(502, { "content-type": "application/json" }); res.end(responseBody); });
    try {
      expect((await deploySnowballSeedScout({ templateId: "tpl-1", config: buildSnowballSeedScoutDeployConfig(config) }, env)).success).toBe(true);
      // The deployed helper is byte-identical to the bundled one in every file it can load, so the
      // subprocess cases below run once against the deployed copy: running them on both copies doubled
      // the bash and python3 starts and took this test close to the unit timeout on slow hosts (#649).
      const digest = async (root: string, file: string) => createHash("sha256").update(await readFile(join(root, file))).digest("hex");
      expect(scoutScriptFiles).toContain("lib/enqueue.sh");
      for (const file of scoutScriptFiles) expect(await digest(deployed, file), file).toBe(await digest(bundled, file));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing fixture listener");
      { const root = deployed;
        const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
          execFile("bash", ["-c", 'source "$1"; ROOT_DIR="$2"; scout_enqueue_urls "{}" "$3" x run-fixture "$4"', "scout-fixture", join(root, "lib/enqueue.sh"), root, "https://x.com/acme/status/1\nhttps://x.com/acme/status/2", `http://127.0.0.1:${address.port}`], (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr }));
        });
        expect(result.code).toBe(1);
        expect(result.stderr).toBe("");
        expect(JSON.parse(result.stdout)).toMatchObject({ ...partial, httpStatus: 502 });
      }
      // A complete JSON prefix can parse even when the HTTP body was truncated.
      // Preserve its partial receipts while keeping the overall outcome unknown.
      responseBody = JSON.stringify(partial) + " ".repeat(100_000);
      { const root = deployed;
        const result = await new Promise<string>((resolve, reject) => {
          execFile("bash", ["-c", 'source "$1"; ROOT_DIR="$2"; scout_enqueue_urls "{}" "$3" x run-fixture "$4"', "scout-fixture", join(root, "lib/enqueue.sh"), root, "https://x.com/acme/status/1\nhttps://x.com/acme/status/2", `http://127.0.0.1:${address.port}`], (error, stdout) => error?.code === 1 ? resolve(stdout) : reject(error || new Error("Expected helper failure")));
        });
        expect(JSON.parse(result)).toMatchObject({ ...partial, httpStatus: 502, outcome: "unknown", responseBodyTruncated: true, attemptedUrls: ["https://x.com/acme/status/1", "https://x.com/acme/status/2"] });
      }
      for (const body of ["upstream unavailable", "[]", "x".repeat(100_000)]) {
        responseBody = body;
        { const root = deployed;
          const result = await new Promise<string>((resolve, reject) => {
            execFile("bash", ["-c", 'source "$1"; ROOT_DIR="$2"; scout_enqueue_urls "{}" "$3" x run-fixture "$4"', "scout-fixture", join(root, "lib/enqueue.sh"), root, "https://x.com/acme/status/1\nhttps://x.com/acme", `http://127.0.0.1:${address.port}`], (error, stdout) => error?.code === 1 ? resolve(stdout) : reject(error || new Error("Expected helper failure")));
          });
          expect(JSON.parse(result)).toMatchObject({ httpStatus: 502, outcome: "unknown", skipped: 1, attemptedUrls: ["https://x.com/acme/status/1"] });
          expect(JSON.parse(result).responseBody.length).toBeLessThanOrEqual(65_536);
          if (body.length > 65_536) expect(JSON.parse(result).responseBodyTruncated).toBe(true);
        }
      }
    } finally {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(env.STORAGE_DIR, { recursive: true, force: true });
    }
  });

  async function deployWith(env: Record<string, string>) {
    const scoutConfig = readSnowballSeedScoutConfig(
      buildSnowballSeedScoutTemplateConfig(),
    );
    const result = await deploySnowballSeedScout(
      { templateId: "tpl-1", config: buildSnowballSeedScoutDeployConfig(scoutConfig) },
      env,
    );
    expect(result.success).toBe(true);
    const written = JSON.parse(
      await readFile(
        join(env.STORAGE_DIR, "working-data", "signals", scoutConfigRelativePath()),
        "utf8",
      ),
    ) as Record<string, unknown>;
    return written;
  }

  it("records the Local App id the scout needs to start Signals", async () => {
    const env = await seedWorkspace(true);

    const written = await deployWith({ ...env, RTX_APP_ID: "47e45f71-local-app" });

    expect(written.signalsLocalAppId).toBe("47e45f71-local-app");
    const readBack = await readSnowballSeedScoutDeployment(env);
    expect(readBack.success && readBack.deployment?.signalsLocalAppId).toBe(
      "47e45f71-local-app",
    );
  });

  it("records no Local App id outside RealTimeX", async () => {
    const env = await seedWorkspace(true);

    const written = await deployWith(env);

    expect(written.signalsLocalAppId).toBeNull();
  });
});

describe("saveSnowballSeedScoutSettings", () => {
  it("saves settings for a paused-but-deployed scout", async () => {
    const env = await seedWorkspace(false);
    const scoutConfig = readSnowballSeedScoutConfig(
      buildSnowballSeedScoutTemplateConfig(),
    );

    // Toggling the pause switch must not lock the user out of the settings path
    // that would turn it back on.
    const result = await saveSnowballSeedScoutSettings(
      {
        templateId: "tpl-1",
        config: buildSnowballSeedScoutDeployConfig(scoutConfig),
      },
      env,
    );

    expect(result.success).toBe(true);
  });

  it("refuses to provision automation when nothing is deployed", async () => {
    const env = await seedWorkspace(false, null);
    const scoutConfig = readSnowballSeedScoutConfig(
      buildSnowballSeedScoutTemplateConfig(),
    );

    const result = await saveSnowballSeedScoutSettings(
      {
        templateId: "tpl-1",
        config: buildSnowballSeedScoutDeployConfig(scoutConfig),
      },
      env,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toContain("is not deployed");
  });
});
