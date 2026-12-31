/**
 * The two headers that let only Signals show its pages in a frame (`headers()` in next.config.mjs).
 *
 * Read from the server the package wraps (`.next/standalone/server.js`), started here on a free port
 * and a throwaway data dir. That server has no static files before packaging puts them next to it,
 * so those are read from the shared `next start` server.
 */
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pickFreePort, readHealth } from "../../../scripts/integration-global-setup.mjs";
import { killGroupOnExit, spawnInGroup, stopGroup } from "../../../scripts/lib/server-process-group.mjs";
import { clearHostEnv } from "../test-isolation";
import { smokeBaseUrl } from "./http-client";
import { spawnSync } from "../../../scripts/lib/child-with-limit.mjs";

const ROOT = process.cwd();
const PDF = Buffer.from("%PDF-1.4\n%%EOF\n");

type Reply = { status: number; headers: IncomingHttpHeaders; text: string };
type Sent = { method?: string; headers?: Record<string, string>; body?: Buffer };

/** The raw client: `fetch` sets Host itself, and a header sent twice arrives here joined by a comma. */
function send(baseUrl: string, path: string, { method = "GET", headers = {}, body }: Sent = {}): Promise<Reply> {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const length = body ? { "content-length": String(body.length) } : {};
    const req = request({ hostname, port, path, method, headers: { ...length, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString() }),
      );
    });
    req.on("error", reject);
    req.end(body);
  });
}

function expectFrameHeaders({ headers }: Reply) {
  expect(headers["content-security-policy"]).toBe("frame-ancestors 'self'");
  expect(headers["x-frame-options"]).toBe("SAMEORIGIN");
}

describe("frame headers of the standalone server", () => {
  let server: ChildProcess | null = null;
  let forgetExitHook: (() => void) | undefined;
  let serverLog = "";
  let baseUrl = "";
  let dataDir = "";

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "signals-frame-headers-it-"));
    const port = await pickFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = { ...process.env };
    clearHostEnv(env);
    Object.assign(env, {
      NODE_ENV: "production",
      SIGNALS_SCHEDULER_ENABLED: "0",
      SIGNALS_DATA_DIR: dataDir,
      HOSTNAME: "127.0.0.1",
      PORT: port,
    });

    const migrate = spawnSync("npm", ["run", "db:migrate"], { cwd: ROOT, env, encoding: "utf8" });
    if (migrate.status !== 0) throw new Error(`db:migrate failed:\n${migrate.stdout}\n${migrate.stderr}`);

    // Empty for an ordinary install; a linked node_modules nests the app inside the standalone folder.
    const { relativeAppDir = "" } = JSON.parse(
      readFileSync(join(ROOT, ".next", "required-server-files.json"), "utf8"),
    ) as { relativeAppDir?: string };
    const appDir = join(ROOT, ".next", "standalone", relativeAppDir);
    server = spawnInGroup(process.execPath, ["server.js"], { cwd: appDir, env, stdio: "pipe" });
    forgetExitHook = killGroupOnExit(server);
    server.stdout?.on("data", (chunk) => (serverLog += String(chunk)));
    server.stderr?.on("data", (chunk) => (serverLog += String(chunk)));

    const deadline = Date.now() + 90_000;
    while (!(await readHealth(baseUrl))) {
      if (server.exitCode !== null || server.signalCode !== null || Date.now() > deadline) {
        throw new Error(`The standalone server is not healthy at ${baseUrl}:\n${serverLog}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  });

  afterAll(async () => {
    if (server) await stopGroup(server);
    forgetExitHook?.();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  it.each([
    ["a page", "/dashboard", 200],
    ["a route", "/api/contacts", 200],
    ["a redirect of a page", "/", 307],
    ["a redirect of a route", "/api/platforms/x/callback?error=access_denied", 307],
    ["a page that doesn't exist", "/no-such-page", 404],
    ["a route's own 404", "/api/media/no-such-file", 404],
    ["an address that can't be read", "/%E0%A4%A", 404],
  ])("sends them with %s", async (_what, path, status) => {
    const reply = await send(baseUrl, path);
    expect(reply.status).toBe(status);
    expectFrameHeaders(reply);
  });

  // Next.js leaves configured headers out when it tidies up an address.
  it.each(["/dashboard/", "//dashboard"])("answers %s with the right address and nothing to show", async (path) => {
    const reply = await send(baseUrl, path);
    expect(reply.status).toBe(308);
    expect(reply.headers.location).toBe("/dashboard");
    expect(reply.headers["content-type"]).toBeUndefined();
    expect(reply.text).toBe("/dashboard");
  });

  it.each([
    ["an unknown host", "/dashboard", { headers: { host: "signals.example" } }, "HOST_NOT_ALLOWED"],
    [
      "a change from another website",
      "/api/contacts",
      { method: "POST", headers: { origin: "https://other.example" }, body: Buffer.from("{}") },
      "CROSS_SITE_REQUEST",
    ],
  ])("sends them with the refusal of %s", async (_what, path, sent: Sent, code) => {
    const reply = await send(baseUrl, path, sent);
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.text)).toMatchObject({ code });
    expectFrameHeaders(reply);
  });

  it("adds them to a media file, which keeps its own headers", async () => {
    const boundary = "signals-frame-headers";
    const uploaded = await send(baseUrl, "/api/media", {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="context"\r\n\r\nattachment\r\n` +
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="offer.pdf"\r\n` +
            "Content-Type: application/pdf\r\n\r\n",
        ),
        PDF,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
    expect(uploaded.status).toBe(201);
    const { id } = JSON.parse(uploaded.text) as { id: string };

    const reply = await send(baseUrl, `/api/media/${id}`);
    expect(reply.status).toBe(200);
    expect(reply.text).toBe(PDF.toString());
    expect(reply.headers).toMatchObject({
      "content-type": "application/pdf",
      "x-content-type-options": "nosniff",
      "cache-control": "public, max-age=31536000, immutable",
    });
    expect(reply.headers["content-disposition"]).toContain("inline");
    expectFrameHeaders(reply);
  });
});

it("sends the frame headers with static files", async () => {
  const page = await send(smokeBaseUrl(), "/dashboard");
  const script = page.text.match(/\/_next\/static\/[^"\\]+\.js/)?.[0];
  expect(script).toBeDefined();
  for (const path of [script!, "/site.webmanifest"]) {
    const reply = await send(smokeBaseUrl(), path);
    expect(reply.status).toBe(200);
    expectFrameHeaders(reply);
  }
});
