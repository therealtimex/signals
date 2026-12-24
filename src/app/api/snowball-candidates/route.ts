import { NextResponse } from "next/server";
import { z } from "zod";
import {
  promoteSnowballCandidates,
  reviewSnowballCandidates,
} from "@/lib/workflows/snowball-candidate-bulk";
import { readCandidateFilterParams } from "@/lib/workflows/snowball-candidate-filter";
import { listSelectableSnowballCandidates } from "@/lib/workflows/snowball-candidates";

const targetSchema = z.object({ id: z.string().min(1), version: z.string().min(1) });

const bulkSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.enum(["dismiss", "reopen"]),
    candidates: z.array(targetSchema).min(1).max(1_000),
  }),
  z.object({
    action: z.literal("promote"),
    confirmed: z.literal(true),
    candidates: z.array(targetSchema).min(1).max(100),
  }),
]);

/** The rows behind "select all that match", for the filter in the page's address. */
export async function GET(request: Request) {
  const params = Object.fromEntries(new URL(request.url).searchParams);
  return NextResponse.json({
    candidates: listSelectableSnowballCandidates(readCandidateFilterParams(params)),
  });
}

export async function PATCH(request: Request) {
  const parsed = bulkSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid bulk action", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;
  const results = body.action === "promote"
    ? promoteSnowballCandidates(body.candidates)
    : reviewSnowballCandidates(body.action, body.candidates);
  return NextResponse.json({ results });
}
