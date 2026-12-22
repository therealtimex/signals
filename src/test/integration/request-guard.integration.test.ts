import { request } from "node:http";
import { describe, expect, it } from "vitest";
import { smokeBaseUrl } from "./http-client";

type Reply = { status: number; text: string };

/** `fetch` refuses to send Host, Origin and Sec-Fetch-Site as given, so use the raw client. */
function send(
  path: string,
  { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<Reply> {
  const url = new URL(path, smokeBaseUrl());
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method,
        headers: { ...(body ? { "content-length": String(Buffer.byteLength(body)) } : {}), ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString() }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const OTHER_SITE = { origin: "https://evil.example", "sec-fetch-site": "cross-site" };
// What a page can send to another site without a CORS preflight.
const SIMPLE_POST = { ...OTHER_SITE, "content-type": "text/plain" };

async function contactsNamed(name: string): Promise<number> {
  const { text } = await send(`/api/contacts?search=${encodeURIComponent(name)}`);
  return (JSON.parse(text) as { data: { name: string }[] }).data.filter((row) => row.name === name).length;
}

async function deleteContactsNamed(name: string): Promise<void> {
  const { text } = await send(`/api/contacts?search=${encodeURIComponent(name)}`);
  for (const row of (JSON.parse(text) as { data: { id: string; name: string }[] }).data) {
    if (row.name === name) await send(`/api/contacts/${row.id}`, { method: "DELETE" });
  }
}

describe("request guard on the running server", () => {
  it("refuses writes from another site and stores nothing", async () => {
    const name = "Cross Site Probe";
    const body = JSON.stringify({ name });
    const direct = await send("/api/contacts", { method: "POST", headers: SIMPLE_POST, body });
    expect(direct.status).toBe(403);
    expect(JSON.parse(direct.text)).toMatchObject({ code: "CROSS_SITE_REQUEST" });

    const tool = await send("/api/agent-tools/invoke", {
      method: "POST",
      headers: SIMPLE_POST,
      body: JSON.stringify({ tool: "create_contact", input: { name } }),
    });
    expect(tool.status).toBe(403);
    expect(await contactsNamed(name)).toBe(0);
  });

  it.each(["/api/contacts", "/api/workflows/templates", "/dashboard"])(
    "refuses to serve %s under an unknown host",
    async (path) => {
      const reply = await send(path, { headers: { host: "evil.example" } });
      expect(reply.status).toBe(403);
      expect(JSON.parse(reply.text)).toMatchObject({ code: "HOST_NOT_ALLOWED" });
    },
  );

  it("keeps the agent-tools answer for other hosts", async () => {
    const reply = await send("/api/agent-tools", { headers: { host: "signals.example.com" } });
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.text)).toMatchObject({ code: "FORBIDDEN" });
  });

  it("still serves Signals' own pages and programs", async () => {
    const { host, origin } = new URL(smokeBaseUrl());
    const own = { host, origin, "sec-fetch-site": "same-origin", "content-type": "application/json" };
    const name = "Own Page Probe";
    try {
      const created = await send("/api/contacts", { method: "POST", headers: own, body: JSON.stringify({ name }) });
      expect(created.status).toBe(201);
      const tool = await send("/api/agent-tools/invoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "query_contacts", input: { name } }),
      });
      expect(tool.status).toBe(200);
      expect(tool.text).toContain((JSON.parse(created.text) as { id: string }).id);
    } finally {
      // The smoke tests that follow expect an empty CRM.
      await deleteContactsNamed(name);
    }
    expect(await contactsNamed(name)).toBe(0);
  });

  it("lets an OAuth provider send the user back", async () => {
    const reply = await send("/api/platforms/x/callback?error=access_denied", {
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
    });
    expect(reply.status).toBe(307);
  });

  // Next.js cuts the body of any request a proxy handles at 10 MB unless configured otherwise.
  it.each([
    ["a program", {}],
    ["Signals' own page", { "sec-fetch-site": "same-origin" }],
    ["a page in a browser without Sec-Fetch-Site", {}],
  ])("stores an 11 MB upload from %s whole", async (caller, extra: Record<string, string>) => {
    const size = 11 * 1024 * 1024;
    const boundary = "signals-request-guard";
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="context"\r\n\r\nattachment\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="probe.mp4"\r\n` +
          "Content-Type: video/mp4\r\n\r\n",
      ),
      Buffer.alloc(size, 1),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const reply = await send("/api/media", {
      method: "POST",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
        ...(caller === "a program" ? {} : { origin: new URL(smokeBaseUrl()).origin }),
        ...extra,
      },
      body,
    });
    expect(reply.status).toBe(201);
    const asset = JSON.parse(reply.text) as { id: string; fileSize: number };
    const removed = await send(`/api/media/${asset.id}`, { method: "DELETE" });
    expect(asset.fileSize).toBe(size);
    expect(removed.status).toBe(200);
  });
});
