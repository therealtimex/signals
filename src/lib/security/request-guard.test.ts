import { describe, expect, it } from "vitest";
import { checkRequest, isLoopbackHost, type RequestGuardEnv } from "@/lib/security/request-guard";

function check(
  headers: Record<string, string>,
  { method = "POST", pathname = "/api/contacts", env = {} as RequestGuardEnv } = {},
) {
  return checkRequest({ method, pathname, headers: new Headers(headers) }, env)?.code ?? null;
}

const LOCAL = { host: "localhost:3010" };

describe("checkRequest: host", () => {
  it.each([
    "localhost",
    "localhost:3010",
    "LOCALHOST:3010",
    "127.0.0.1:3010",
    "[::1]:3010",
    "signals.localhost:3010",
  ])("serves %s", (host) => {
    expect(check({ host }, { method: "GET" })).toBeNull();
    expect(check({ host })).toBeNull();
  });

  it.each([
    "evil.example",
    "evil.example:3010",
    "localhost.evil.example",
    "127.0.0.1.evil.example",
    "notlocalhost",
    "0.0.0.0:3010",
    "192.168.1.20:3010",
    "evil.example@localhost",
    "localhost/evil.example",
    "localhost, evil.example",
    "",
  ])("refuses reads and writes for %j", (host) => {
    expect(check({ host }, { method: "GET" })).toBe("HOST_NOT_ALLOWED");
    expect(check({ host })).toBe("HOST_NOT_ALLOWED");
  });

  it("refuses a rebound page, which the browser reports as same-origin", () => {
    const headers = {
      host: "evil.example:3010",
      origin: "http://evil.example:3010",
      "sec-fetch-site": "same-origin",
    };
    expect(check(headers)).toBe("HOST_NOT_ALLOWED");
  });

  it("serves hosts listed in SIGNALS_ALLOWED_HOSTS, exactly", () => {
    const env = { SIGNALS_ALLOWED_HOSTS: " Signals.Example.com , 192.168.1.20:3010 ,, " };
    const get = (host: string) => check({ host }, { method: "GET", env });
    expect(get("signals.example.com")).toBeNull();
    expect(get("192.168.1.20:4000")).toBeNull();
    expect(get("other.example.com")).toBe("HOST_NOT_ALLOWED");
    expect(get("a.signals.example.com")).toBe("HOST_NOT_ALLOWED");
  });

  it("does not let X-Forwarded-Host stand in for an unknown host", () => {
    expect(check({ host: "evil.example", "x-forwarded-host": "localhost" })).toBe("HOST_NOT_ALLOWED");
  });

  it("leaves other hosts to the routes that check a secret themselves", () => {
    const host = { host: "signals.example.com" };
    expect(check(host, { pathname: "/api/agent-tools" })).toBeNull();
    expect(check(host, { pathname: "/api/agent-tools/invoke" })).toBeNull();
    expect(check(host, { pathname: "/api/agent-toolsx" })).toBe("HOST_NOT_ALLOWED");

    const pathname = "/api/webhooks/trigger";
    expect(check(host, { pathname })).toBe("HOST_NOT_ALLOWED");
    expect(check(host, { pathname, env: { SIGNALS_WEBHOOK_SECRET: "s" } })).toBeNull();
    expect(check(host, { pathname, env: { REALTIMEX_WEBHOOK_SECRET: "s" } })).toBeNull();
    expect(
      check(host, {
        pathname: "/api/webhooks/workflow-completed",
        env: { SIGNALS_WEBHOOK_SECRET: "s" },
      }),
    ).toBe("HOST_NOT_ALLOWED");
  });
});

describe("checkRequest: cross-site writes", () => {
  it("serves callers that aren't browsers", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(check(LOCAL, { method })).toBeNull();
  });

  it("serves Signals' own pages", () => {
    expect(check({ ...LOCAL, origin: "http://localhost:3010" })).toBeNull();
    expect(check({ ...LOCAL, origin: "http://localhost:3010", "sec-fetch-site": "same-origin" })).toBeNull();
    expect(check({ host: "[::1]:3010", origin: "http://[::1]:3010" })).toBeNull();
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "post"])("refuses %s from another site", (method) => {
    expect(check({ ...LOCAL, origin: "https://evil.example" }, { method })).toBe("CROSS_SITE_REQUEST");
  });

  it.each([
    "null",
    "",
    "not a url",
    "http://localhost:4000",
    "http://127.0.0.1:3010",
    "https://localhost:3010.evil.example",
  ])("refuses the origin %j", (origin) => {
    expect(check({ ...LOCAL, origin })).toBe("CROSS_SITE_REQUEST");
  });

  it("refuses a browser write that only Sec-Fetch-Site gives away", () => {
    expect(check({ ...LOCAL, "sec-fetch-site": "cross-site" })).toBe("CROSS_SITE_REQUEST");
    expect(check({ ...LOCAL, "sec-fetch-site": "same-site" })).toBe("CROSS_SITE_REQUEST");
    expect(check({ ...LOCAL, "sec-fetch-site": "same-origin" })).toBeNull();
    expect(check({ ...LOCAL, "sec-fetch-site": "none" })).toBeNull();
  });

  it("refuses an http page on the hostname of an https Signals", () => {
    const env = { SIGNALS_ALLOWED_HOSTS: "signals.example.com" };
    const headers = { host: "signals.example.com", origin: "http://signals.example.com" };
    expect(check({ ...headers, "sec-fetch-site": "cross-site" }, { env })).toBe("CROSS_SITE_REQUEST");
    expect(check({ ...headers, "sec-fetch-site": "same-origin" }, { env })).toBeNull();
  });

  it("covers the agent-tools routes, which trust a localhost Host on their own", () => {
    expect(
      check({ ...LOCAL, origin: "https://evil.example" }, { pathname: "/api/agent-tools/invoke" }),
    ).toBe("CROSS_SITE_REQUEST");
  });

  it("serves reads, so an OAuth provider can send the user back", () => {
    const headers = { ...LOCAL, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
    expect(check(headers, { method: "GET", pathname: "/api/platforms/x/callback" })).toBeNull();
  });

  it("accepts the browser's host from a reverse proxy that rewrites Host", () => {
    const forwarded = { ...LOCAL, "x-forwarded-host": "signals.example.com" };
    expect(check({ ...forwarded, origin: "https://signals.example.com" })).toBeNull();
    expect(check({ ...forwarded, origin: "https://evil.example" })).toBe("CROSS_SITE_REQUEST");
  });
});

describe("isLoopbackHost", () => {
  it("accepts only names for this computer, with or without a port", () => {
    for (const host of ["localhost", "127.0.0.1:3010", "[::1]:3010", "LOCALHOST:1", "signals.localhost", "localhost."]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of ["", "signals.lan", "192.168.1.20:3010", "localhost.example", "127.0.0.2", "evil.com/localhost", "a@localhost"]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});
