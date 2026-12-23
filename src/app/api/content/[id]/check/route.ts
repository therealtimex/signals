import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { checkPublishedPost, PostCheckError } from "@/lib/publish/check-published-post";

const bodySchema = z.object({ platformPostId: z.string().min(1).optional() });

/** POST /api/content/[id]/check: read the item's published X post once and compare it. */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = bodySchema.safeParse(await req.json().catch(() => ({})));
  if (!body.success) {
    return NextResponse.json({ error: "platformPostId must be a post ID" }, { status: 400 });
  }
  try {
    const check = await checkPublishedPost({ contentItemId: id, ...body.data }, "manual");
    return NextResponse.json({ check });
  } catch (error) {
    if (error instanceof PostCheckError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.code === "NOT_FOUND" ? 404 : 400 }
      );
    }
    console.error("Post check failed:", error);
    return NextResponse.json({ error: "The check failed. Nothing was changed on X." }, { status: 500 });
  }
}
