import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { calendarFetch } from "./calendar-fetch";
import { trustedCalendarOrigin } from "./calendar-origin";

afterEach(() => vi.restoreAllMocks());

it("sends the private request directly and returns redirects without following them", async () => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    expect(req.headers.authorization).toBe("RealtimeX-Local-App fixture");
    res.writeHead(307, { location: "/leak" });
    res.end('{"code":"redirect"}');
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing listener");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Global fetch must not receive a Calendar credential"));
    const response = await calendarFetch(`http://127.0.0.1:${address.port}/connect`, {
      method: "POST", headers: { authorization: "RealtimeX-Local-App fixture" }, body: "{}",
    });
    expect(response.status).toBe(307);
    expect(await response.json()).toEqual({ code: "redirect" });
    expect(requests).toEqual(["/connect"]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

it("refuses a remote destination before transport and preserves the TLS name", async () => {
  await expect(calendarFetch("https://example.invalid/api/calendar-agent-submissions")).rejects.toThrow("Invalid Calendar origin");
  expect(trustedCalendarOrigin("https://localhost:3001")?.hostname).toBe("localhost");
  expect(trustedCalendarOrigin("http://localhost:3001")?.hostname).toBe("127.0.0.1");
});

it("bounds the host response before buffering it", async () => {
  const server = createServer((_req, res) => res.end("x".repeat(100_000)));
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing listener");
    await expect(calendarFetch(`http://127.0.0.1:${address.port}`)).rejects.toThrow("exceeded 64 KiB");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

it("returns an empty response without throwing from the HTTP event handler", async () => {
  const server = createServer((_req, res) => { res.writeHead(204); res.end(); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing listener");
    const response = await calendarFetch(`http://127.0.0.1:${address.port}`);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
