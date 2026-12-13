import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as media from "@/lib/db/queries/media";
import { storeMediaUpload } from "@/lib/media/store-upload";

afterEach(() => { vi.restoreAllMocks(); });

it("streams video bytes into shared compose storage", async () => {
  const file = new File(["video bytes"], "clip.mp4", { type: "video/mp4" });
  const result = await storeMediaUpload(file, "compose", "x");
  expect(result.asset?.scope).toBe("shared");
  expect(await readFile(join(media.MEDIA_DIR, result.asset!.storagePath), "utf8")).toBe("video bytes");
});

it("removes the new file when saving the asset fails", async () => {
  const before = await readdir(media.MEDIA_DIR).catch(() => []);
  vi.spyOn(media, "createMediaAsset").mockImplementationOnce(() => {
    throw new Error("Insert failed");
  });
  const file = new File(["video bytes"], "clip.mp4", { type: "video/mp4" });
  await expect(storeMediaUpload(file, "compose", "x")).rejects.toThrow("Insert failed");
  expect(await readdir(media.MEDIA_DIR)).toEqual(before);
});
