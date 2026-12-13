import { NextRequest, NextResponse } from "next/server";
import { listMediaAssets } from "@/lib/db/queries/media";
import { storeMediaUpload } from "@/lib/media/store-upload";
import { isPublishPlatformTarget } from "@/lib/publish/payload";

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const platformTarget = formData.get("platformTarget") as string | null;
    const context = (formData.get("context") as string | null) ?? "compose";

    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    if (context !== "compose" && context !== "attachment") {
      return NextResponse.json({ error: "Invalid upload context" }, { status: 400 });
    }

    const platform = platformTarget || "x";
    if (!isPublishPlatformTarget(platform)) {
      return NextResponse.json({ error: "Invalid platformTarget" }, { status: 400 });
    }

    const result = await storeMediaUpload(file, context, platform);
    if (result.error !== undefined) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    return NextResponse.json(result.asset, { status: 201 });
  } catch {
    return NextResponse.json({ error: "Upload failed" }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const contentItemId = searchParams.get("contentItemId") ?? undefined;
  const page = parseInt(searchParams.get("page") ?? "1", 10) || 1;
  const pageSize = parseInt(searchParams.get("pageSize") ?? "50", 10) || 50;

  const result = listMediaAssets({ contentItemId, page, pageSize });
  return NextResponse.json({ assets: result.data, total: result.total });
}
