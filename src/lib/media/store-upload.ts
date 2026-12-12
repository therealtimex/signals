import { mkdir, unlink, writeFile } from "node:fs/promises";
import type { ReadableStream } from "node:stream/web";
import { extname, join } from "path";
import { nanoid } from "nanoid";
import imageSize from "image-size";
import { createMediaAsset, MEDIA_DIR } from "@/lib/db/queries/media";
import { isImageType, validateMediaFile } from "@/lib/media/constraints";
import type { PublishPlatformTarget } from "@/lib/publish/types";
import { extensionMatchesMime, validateAttachmentFile } from "@/lib/media/attachment-constraints";

/** Share compose validation and persistence between multipart and agent-tool uploads. */
export async function storeMediaUpload(
  file: File,
  context: "compose" | "attachment",
  platform: PublishPlatformTarget,
) {
  const error = context === "attachment"
    ? validateAttachmentFile(file)
    : validateMediaFile(file, platform);
  if (error) return { error } as const;
  if (context === "compose" && !extensionMatchesMime(file.name, file.type)) {
    return { error: "File extension does not match MIME type " + file.type } as const;
  }

  // Generate storage path
  const ext = extname(file.name).toLowerCase() || ".bin";
  const storagePath = `${nanoid()}${ext}`;

  // Only images need a full buffer for dimension extraction. Stream larger videos.
  const buffer = isImageType(file.type) ? Buffer.from(await file.arrayBuffer()) : undefined;
  let width: number | undefined;
  let height: number | undefined;
  if (buffer) {
    try {
      const dimensions = imageSize(buffer);
      width = dimensions.width;
      height = dimensions.height;
    } catch {
      // Non-fatal — dimensions will be null
    }
  }

  await mkdir(MEDIA_DIR, { recursive: true });
  const path = join(MEDIA_DIR, storagePath);
  try {
    // Node's File stream implements AsyncIterable, omitted by the DOM typings.
    const data = buffer ?? (file.stream() as ReadableStream<Uint8Array>);
    await writeFile(path, data, { flag: "wx" });
    const asset = createMediaAsset({
      filename: file.name,
      storagePath,
      mimeType: file.type,
      fileSize: file.size,
      width: width ?? null,
      height: height ?? null,
      origin: "upload",
      scope: context === "attachment" ? "local_only" : "shared",
    });
    return { asset } as const;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") {
      await unlink(path).catch(() => {});
    }
    throw cause;
  }
}
