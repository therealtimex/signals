import { existsSync, rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { unavatarCooldownPath, withUnavatarCooldown } from "@/lib/avatars/unavatar-cooldown";

afterEach(() => rmSync(unavatarCooldownPath(), { force: true }));

const image = () => new Response("image", { headers: { "content-type": "image/png" } });

it("doesn't start the install cooldown when the resolver request rejects", async () => {
  const offline = vi.fn(async () => { throw new TypeError("fetch failed"); });
  await expect(withUnavatarCooldown(offline)("https://unavatar.io/x/first")).rejects.toThrow("fetch failed");

  const next = vi.fn(async () => image());
  expect((await withUnavatarCooldown(next)("https://unavatar.io/x/second")).status).toBe(200);
  expect(next).toHaveBeenCalledOnce();
});

it("does not start the cooldown for a deadline spent before the resolver request", async () => {
  const signal = AbortSignal.abort();
  const aborted = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => { throw init?.signal?.reason; });
  await expect(withUnavatarCooldown(aborted)("https://unavatar.io/x/late", { signal })).rejects.toBeDefined();
  expect(existsSync(unavatarCooldownPath())).toBe(false);
});

it("keeps one resolver request at a time across separately loaded module copies", async () => {
  vi.resetModules();
  const first = await import("@/lib/avatars/unavatar-cooldown");
  vi.resetModules();
  const second = await import("@/lib/avatars/unavatar-cooldown");
  expect(second.withUnavatarCooldown).not.toBe(first.withUnavatarCooldown);

  let release!: (response: Response) => void;
  const slow = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
  const pending = first.withUnavatarCooldown(slow)("https://unavatar.io/x/first");
  const other = vi.fn(async () => image());
  try {
    expect((await second.withUnavatarCooldown(other)("https://unavatar.io/x/second")).status).toBe(429);
    expect(other).not.toHaveBeenCalled();
  } finally {
    release(image());
    await pending;
  }
});
