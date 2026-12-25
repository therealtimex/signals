import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { notFoundResponse, toErrorResponse } from "@/lib/api/errors";
import { getContactById } from "@/lib/db/queries/contacts";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";
import { readContactRunbook } from "@/lib/runbook/research-job";

const goalSchema = z.object({ goal: z.enum(RELATIONSHIP_GOAL_ENUM) });

/** The runbook for `?goal=`, its freshness and the latest research job. A private one is content-free unless asked for. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!getContactById(id)) return notFoundResponse("Contact not found");
  try {
    const query = req.nextUrl.searchParams;
    const { goal } = goalSchema.parse({ goal: query.get("goal") ?? undefined });
    return NextResponse.json(
      readContactRunbook(id, goal, { includeLocalOnly: query.get("includeLocalOnly") === "true" }),
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
