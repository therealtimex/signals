import { writeFileSync, mkdirSync } from "fs";
import { extname, join } from "path";
import { nanoid } from "nanoid";
import imageSize from "image-size";
import { createMediaAsset, MEDIA_DIR } from "@/lib/db/queries/media";
import { isImageType, validateMediaFile } from "@/lib/media/constraints";
import type { PublishPlatformTarget } from "@/lib/publish/types";
import { validateAttachmentFile } from "@/lib/media/attachment-constraints";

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

  // Generate storage path
  const ext = extname(file.name).toLowerCase() || ".bin";
  const storagePath = `${nanoid()}${ext}`;

  // Ensure media directory exists
  mkdirSync(MEDIA_DIR, { recursive: true });

  // Write file to disk
  const buffer = Buffer.from(await file.arrayBuffer());
  writeFileSync(join(MEDIA_DIR, storagePath), buffer);

  // Extract dimensions for images
  let width: number | undefined;
  let height: number | undefined;
  if (isImageType(file.type)) {
    try {
      const dimensions = imageSize(buffer);
      width = dimensions.width;
      height = dimensions.height;
    } catch {
      // Non-fatal — dimensions will be null
    }
  }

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
}
