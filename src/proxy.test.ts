import { unstable_doesMiddlewareMatch as doesProxyMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { config, proxy } from "@/proxy";

const URL_LOCAL = "http://localhost:3010/api/media";
const runs = (headers: Record<string, string>, url = URL_LOCAL) =>
  doesProxyMatch({ config, url, headers });

describe("proxy matcher", () => {
  // Next.js buffers and truncates the body of any request the proxy handles.
  it.each<[string, Record<string, string>]>([
    ["a program", { host: "127.0.0.1:3010" }],
    ["a program on localhost", { host: "localhost:3010" }],
    ["a program on IPv6", { host: "[::1]:3010" }],
    [
      "Signals' own page",
      { host: "localhost:3010", origin: "http://localhost:3010", "sec-fetch-site": "same-origin" },
    ],
  ])("skips ordinary requests from %s", (_caller, headers) => {
    expect(runs(headers)).toBe(false);
  });

  it.each<[string, Record<string, string>]>([
    ["an unknown host", { host: "evil.example" }],
    ["a host that starts like loopback", { host: "localhost.evil.example" }],
    ["a host that ends like loopback", { host: "evil-localhost" }],
    ["an address that only looks like loopback", { host: "127x0x0x1:3010" }],
    [
      "a rebound page",
      { host: "evil.example", origin: "http://evil.example", "sec-fetch-site": "same-origin" },
    ],
    ["another site", { host: "localhost:3010", origin: "https://evil.example", "sec-fetch-site": "cross-site" }],
    ["an opaque origin", { host: "localhost:3010", origin: "null" }],
    ["a browser without Sec-Fetch-Site", { host: "localhost:3010", origin: "https://evil.example" }],
    ["another local port", { host: "localhost:3010", "sec-fetch-site": "same-site" }],
  ])("runs for %s", (_caller, headers) => {
    expect(runs(headers)).toBe(true);
  });

  it.each(["/", "/dashboard", "/dashboard/contacts/1", "/api/contacts", "/api/workflows/templates/1/run"])(
    "covers %s",
    (path) => {
      expect(runs({ host: "evil.example" }, `http://localhost:3010${path}`)).toBe(true);
    },
  );
});

describe("proxy", () => {
  it("answers a refused request with 403 and its code", async () => {
    const response = proxy(
      new NextRequest("http://localhost:3010/api/contacts", {
        method: "POST",
        headers: { host: "localhost:3010", origin: "https://evil.example" },
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ success: false, code: "CROSS_SITE_REQUEST" });
  });

  it("passes an allowed request on", () => {
    const response = proxy(
      new NextRequest("http://localhost:3010/dashboard", { headers: { host: "localhost:3010" } }),
    );
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });
});
