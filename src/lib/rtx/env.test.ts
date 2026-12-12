import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  getRtxAppId,
  getPreferredPort,
  isLoopbackRtxApiBase,
  isRtxEmbedded,
  resolveRtxApiBase,
  stripTrailingSlash,
} from "@/lib/rtx/env";

describe("rtx env", () => {
  it("detects embedded mode from RTX_APP_ID", () => {
    expect(isRtxEmbedded({ RTX_APP_ID: "app-123" })).toBe(true);
    expect(isRtxEmbedded({})).toBe(false);
  });

  it("resolves API base from SERVER_URL", () => {
    expect(
      resolveRtxApiBase({ SERVER_URL: "http://127.0.0.1:3001/" })
    ).toBe("http://127.0.0.1:3001");
  });

  it("falls back to localhost server port when embedded without explicit base", () => {
    expect(
      resolveRtxApiBase({ RTX_APP_ID: "app-1", SERVER_PORT: "4242" })
    ).toBe("http://127.0.0.1:4242");
  });

  it("returns null in standalone mode without server env", () => {
    expect(resolveRtxApiBase({})).toBeNull();
  });

  it("prefers RTX_PORT over PORT", () => {
    expect(getPreferredPort(3000, { RTX_PORT: "3456", PORT: "3000" })).toBe(3456);
  });

  it("strips trailing slashes", () => {
    expect(stripTrailingSlash("http://localhost:3001///")).toBe("http://localhost:3001");
  });

  it("reads app id", () => {
    expect(getRtxAppId({ RTX_APP_ID: "  uuid  " })).toBe("uuid");
  });
});

describe("isLoopbackRtxApiBase (#645)", () => {
  it("accepts the base RealTimeX gives a Local App: SERVER_URL is read before the /cli base", () => {
    // The desktop host passes both keys to every Local App it starts: SERVER_URL as the bare origin
    // and REALTIMEX_BASE_URL as that origin plus /cli. Signals reads SERVER_URL first.
    const hostEnv = {
      RTX_APP_ID: "app",
      SERVER_URL: "http://127.0.0.1:3001",
      REALTIMEX_BASE_URL: "http://127.0.0.1:3001/cli",
    };
    expect(resolveRtxApiBase(hostEnv)).toBe("http://127.0.0.1:3001");
    expect(isLoopbackRtxApiBase(hostEnv)).toBe(true);
    expect(isLoopbackRtxApiBase({ ...hostEnv, SERVER_URL: "https://localhost:3001/" })).toBe(true);
  });

  it("refuses an off-host base and a base with a path", () => {
    expect(isLoopbackRtxApiBase({ RTX_APP_ID: "app", SERVER_URL: "http://10.20.30.40:3001" })).toBe(false);
    // Every RealTimeX call appends /cli/... to the base, so a /cli base would reach /cli/cli/... and
    // no browser call could work through it either.
    expect(isLoopbackRtxApiBase({ RTX_APP_ID: "app", REALTIMEX_BASE_URL: "http://127.0.0.1:3001/cli" })).toBe(false);
  });
});
