import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { runDedupeMerge } from "@/lib/contacts/dedupe/run-merge";

const mergeSchema = z.object({
  groups: z
    .array(
      z.object({
        primaryContactId: z.string().min(1),
        secondaryContactIds: z.array(z.string().min(1)).min(1),
        /** As the scan gave it. A group whose contacts can be other people by now is then left alone. */
        state: z.string().optional(),
        /** Whether the scan was sure about it. It is then compared once more. With false a person decided about it. Any other value counts as not sent. */
        isClear: z.boolean().optional().catch(undefined),
      })
    )
    .min(1)
    .max(100),
  /** The tiers of the scan that found the groups. Any other value counts as not sent. */
  tiers: z.array(z.union([z.literal(1), z.literal(2), z.literal(3)])).min(1).max(3).optional().catch(undefined),
  dryRun: z.boolean().optional(),
  /** Attaches the run and its thread message to the dedupe template. */
  templateId: z.string().min(1).optional(),
});

/**
 * POST /api/contacts/dedupe/merge
 *
 * Merge reviewed groups in one batch. Idempotent — a group already merged reports
 * `already_merged` rather than failing, so a double-click costs nothing.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const { groups, tiers, dryRun, templateId } = mergeSchema.parse(body);

    const result = await runDedupeMerge({ groups, foundWith: { tiers }, dryRun, templateId });

    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: "Invalid merge request", errorCode: "validation_error", details: error.flatten() },
        { status: 400 },
      );
    }
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Merge failed",
        errorCode: "merge_failed",
      },
      { status: 500 },
    );
  }
}
